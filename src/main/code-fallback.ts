import { z } from "zod";

import type { ChatProvider } from "@shared/ai-providers";
import type { AiRequestFields } from "@shared/ai-request";
import { textForModel, type CodeSource } from "@shared/verification-code";
import { wellFormed } from "@shared/well-formed";
import type { Contact } from "@shared/types";

import { callSettings, chatModel } from "./ai-provider";
import { DescribedError, describeAiError } from "./jev";

/** Reads a code out of an email the rules could not make sense of; null when there is none. */
export type CodeFallback = (input: CodeSource & { from: Contact }) => Promise<string | null>;

const SYSTEM =
  "You read one email and return its one-time verification code (an OTP, 2FA or sign-in code, or the PIN " +
  "to confirm an email address), exactly as written in the email. Return null when the email has no such " +
  "code: a link-only message has none. Never guess and never return an order number, phone number, " +
  "amount, date or tracking number. Links are masked on purpose.";

const answerSchema = z.object({ code: z.string().nullable() });

/** The prompt for one email: sender, subject and the start of the body, links masked. */
export function buildCodePrompt(input: CodeSource & { from: Contact }): string {
  return wellFormed(
    [`From: ${input.from.name} <${input.from.email}>`, `Subject: ${input.subject}`, "", textForModel(input.text)].join("\n"),
  );
}

/** One small call to `modelId` that rejects when it cannot be used; the answer itself does not matter. */
export async function checkCodeModel(provider: ChatProvider, apiKey: string, modelId: string, fields?: AiRequestFields): Promise<void> {
  const { generateText } = await import("ai");
  await generateText({
    model: await chatModel(provider, apiKey, modelId),
    prompt: "Reply with the single word: ok",
    temperature: 0,
    maxOutputTokens: 16,
    maxRetries: 0,
    abortSignal: AbortSignal.timeout(20_000),
    ...callSettings(provider, fields),
  });
}

/**
 * The fallback: one small chat model call through the chosen provider (the Vercel AI Gateway or
 * OpenRouter), with that provider's key. The caller checks the answer against the email, so a wrong
 * answer here is harmless.
 */
export function createCodeFallback(provider: ChatProvider, apiKey: string, modelId: string, fields?: AiRequestFields): CodeFallback {
  return async (input) => {
    try {
      // Loaded on demand: the SDK is large and most launches never need it.
      const { generateText, Output } = await import("ai");
      const result = await generateText({
        model: await chatModel(provider, apiKey, modelId),
        output: Output.object({ schema: answerSchema }),
        system: SYSTEM,
        prompt: buildCodePrompt(input),
        temperature: 0,
        maxRetries: 1,
        abortSignal: AbortSignal.timeout(20_000),
        ...callSettings(provider, fields),
      });
      return result.output.code;
    } catch (error) {
      // Said with the provider's name here, because the caller no longer knows which one it was.
      throw new DescribedError(describeAiError(error, provider));
    }
  };
}
