import type { JSONValue, LanguageModel } from "ai";
import { z } from "zod";

import { SYSTEM_ONE_URLS, type AiProvider, type ChatProvider } from "@shared/ai-providers";
import type { AiRequestFields } from "@shared/ai-request";

/**
 * The two ways MiniMail reaches a model, whichever provider the person chose.
 *
 *  - A chat model (the AI-enabled features) goes through the AI SDK: the Vercel AI Gateway or OpenRouter.
 *  - A decision model (sorting, Jev) is asked a typed question. The Vercel AI Gateway has an AI SDK
 *    adapter for it; OpenRouter and TypeSafe's own API share one HTTP shape (`POST /v1/systemone`),
 *    which `callSystemOne` speaks directly.
 */

type ProviderOptions = Record<string, Record<string, JSONValue>>;

/** What the person wrote for a provider's options; it came from JSON, so it is JSON. */
const written = (fields: AiRequestFields): ProviderOptions => (fields.providerOptions ?? {}) as ProviderOptions;

/**
 * Shared by all Gateway calls, including decision models, with the person's own options. Zero data retention is
 * set last, so nothing they write can turn it off. Never forward gateway options to OpenRouter.
 */
export function providerOptions(provider: AiProvider, fields: AiRequestFields = {}): ProviderOptions | undefined {
  if (provider === "vercel") {
    const { openrouter: _openrouter, typesafe: _typesafe, gateway, ...others } = written(fields);
    return { ...others, gateway: { ...gateway, zeroDataRetention: true } };
  }
  if (provider === "openrouter") {
    // Its SDK leaves `reasoning` out of the request, so it is said among OpenRouter's own options.
    const effort: Record<string, JSONValue> =
      fields.reasoning && fields.reasoning !== "provider-default" ? { reasoning: { effort: fields.reasoning } } : {};
    const openrouter = { ...effort, ...written(fields).openrouter };
    return Object.keys(openrouter).length > 0 ? { openrouter } : undefined;
  }
  return undefined;
}

/** The person's fields as the AI SDK takes them. Spread after a call's own settings, so theirs win. */
export function callSettings(provider: ChatProvider, fields: AiRequestFields = {}) {
  const { providerOptions: _options, ...settings } = fields;
  return { ...settings, providerOptions: providerOptions(provider, fields) };
}

/** A failed HTTP call, carrying the status the way the AI SDK's own errors do (`statusCode`). */
export class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "ProviderHttpError";
  }
}

/** A chat model of `provider`. The SDK is loaded on demand: it is large and most launches never call a model. */
export async function chatModel(provider: ChatProvider, apiKey: string, modelId: string): Promise<LanguageModel> {
  if (provider === "openrouter") {
    const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
    return createOpenRouter({ apiKey }).chat(modelId);
  }
  const { createGateway } = await import("ai");
  return createGateway({ apiKey })(modelId);
}

export interface SystemOneRequest {
  model: string;
  state: unknown;
  questions: Record<string, unknown>;
}

const answerSchema = z.object({
  type: z.string(),
  choice: z.string().optional(),
  probabilities: z.record(z.string(), z.number()).optional(),
});

const responseSchema = z.object({ answers: z.record(z.string(), answerSchema) });

export type SystemOneAnswers = z.infer<typeof responseSchema>["answers"];

/** What a failed System One call says, from the error shapes OpenRouter and TypeSafe use. */
function failureText(body: unknown, status: number): string {
  const read = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "message" in value && typeof value.message === "string") return value.message;
    return null;
  };
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    return read(record.error) ?? read(record.detail) ?? read(record.message) ?? `The request failed (${status}).`;
  }
  return `The request failed (${status}).`;
}

/** Asks a System One model the typed questions, through OpenRouter or TypeSafe's own API. */
export async function callSystemOne(
  provider: Exclude<AiProvider, "vercel">,
  apiKey: string,
  request: SystemOneRequest,
  signal: AbortSignal,
  fields: AiRequestFields = {},
): Promise<SystemOneAnswers> {
  const url = SYSTEM_ONE_URLS[provider];
  if (!url) throw new Error(`No decision endpoint is known for ${provider}.`);
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    // Called directly, so their options for this provider are fields of the body; the request's own come last.
    body: JSON.stringify({ ...written(fields)[provider], ...request }),
    signal,
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // expected: an error page or an empty body is not JSON; the status below says what went wrong.
  }
  if (!response.ok) throw new ProviderHttpError(failureText(body, response.status), response.status);
  return responseSchema.parse(body).answers;
}
