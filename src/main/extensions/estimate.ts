import { z } from "zod";

import { PROVIDER_LABELS, type AiProvider } from "@shared/ai-providers";
import type { AiEstimate, AiRoute, AiTask, ExtensionManifest } from "@shared/extensions";

import { reportWarning } from "../events";
import { answerShape } from "./inference";

/** Public model pricing catalogs; neither requires an API key or sends user data. */
const MODEL_LISTS: Partial<Record<AiProvider, string>> = {
  vercel: "https://ai-gateway.vercel.sh/v1/models",
  // Without the filter OpenRouter leaves decision models out.
  openrouter: "https://openrouter.ai/api/v1/models?output_modalities=all",
};

/** TypeSafe's own API lists no prices: typesafe.ai/pricing for Jev (2026-11-30). */
const TYPESAFE_JEV_PRICE = 0.042;

const SNIPPET_INPUT_TOKENS = 300;
const DEFAULT_BODY_INPUT_TOKENS = 2_500;
const BODY_OVERHEAD_TOKENS = 400;
const ATTACHMENT_EXTRA_TOKENS = 2_000;
const EXTRACT_OUTPUT_TOKENS = 300;
const TEXT_OUTPUT_TOKENS = 500;

const price = z.union([z.string(), z.number()]).optional();
const listSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      // Vercel uses input/output, OpenRouter uses prompt/completion; both in USD per token.
      pricing: z.object({ input: price, output: price, prompt: price, completion: price }).partial().optional().catch(undefined),
    }),
  ),
});

export interface ModelPricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface EstimateStats {
  matched: number;
  missingBody: number;
  avgBodyChars?: number;
}

function parseRate(value: string | number | undefined): number | null {
  if (value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

function toPerMillion(perToken: number): number {
  return Math.round(perToken * 1e12) / 1e6;
}

function tokensForTask(task: AiTask, avgBodyChars?: number): { input: number; output: number } {
  // An answer's format is in the instructions, and a provider that takes it with the request counts it again.
  const specChars =
    task.instructions.length
    + (task.kind === "choice" ? JSON.stringify(task.criteria).length : task.kind === "extract" ? 2 * answerShape(task.fields).length : 0);
  const extraOverhead = Math.max(0, Math.ceil(specChars / 3) - 100);
  const hasAvg = avgBodyChars !== undefined && Number.isFinite(avgBodyChars) && avgBodyChars >= 0;

  let input: number;
  if (task.input === "snippet") {
    input = SNIPPET_INPUT_TOKENS + extraOverhead;
  } else if (task.input === "body") {
    input = (hasAvg ? Math.ceil(avgBodyChars / 3) + BODY_OVERHEAD_TOKENS : DEFAULT_BODY_INPUT_TOKENS) + extraOverhead;
  } else {
    input = (hasAvg
      ? Math.ceil(avgBodyChars / 3) + BODY_OVERHEAD_TOKENS + ATTACHMENT_EXTRA_TOKENS
      : DEFAULT_BODY_INPUT_TOKENS + ATTACHMENT_EXTRA_TOKENS) + extraOverhead;
  }

  let output: number;
  if (task.kind === "choice") {
    output = 0;
  } else if (task.kind === "extract") {
    output = Math.max(EXTRACT_OUTPUT_TOKENS, Object.keys(task.fields).length * 40);
  } else {
    output = TEXT_OUTPUT_TOKENS;
  }

  return { input, output };
}

/**
 * Computes conservative upper-bound USD estimates for sidebar tab AI tasks using public provider
 * pricing catalogs. Supports both input-only decision models and chat models with output pricing.
 */
export class TabEstimator {
  private readonly found = new Map<string, ModelPricing>();
  private readonly inflight = new Map<AiProvider, Promise<void>>();

  constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}

  async pricing(provider: AiProvider, model: string): Promise<ModelPricing | null> {
    if (!model) return null;
    const url = MODEL_LISTS[provider];
    if (!url) return /^jev(-|$)/.test(model) ? { inputPerMillion: TYPESAFE_JEV_PRICE, outputPerMillion: 0 } : null;
    const key = `${provider}:${model}`;
    const known = this.found.get(key);
    if (known !== undefined) return known;
    await this.loadProvider(provider, url);
    return this.found.get(key) ?? null;
  }

  async estimate(manifest: ExtensionManifest, routes: AiRoute[], stats: EstimateStats): Promise<AiEstimate[]> {
    const matched = Math.max(0, stats.matched);
    const missingBody = Math.max(0, stats.missingBody);
    const routeById = new Map(routes.map((route) => [route.id, route]));

    return Promise.all(
      manifest.ai.map(async (task): Promise<AiEstimate> => {
        const route = routeById.get(task.id);
        const modelPricing = route?.model ? await this.pricing(route.provider, route.model) : null;
        let estimatedMaxUsd: number | null = null;
        if (modelPricing) {
          if (matched === 0) {
            estimatedMaxUsd = 0;
          } else {
            const { input, output } = tokensForTask(task, stats.avgBodyChars);
            estimatedMaxUsd = (matched * (input * modelPricing.inputPerMillion + output * modelPricing.outputPerMillion)) / 1_000_000;
          }
        }
        return {
          taskId: task.id,
          matched,
          missingText: task.input === "snippet" ? 0 : missingBody,
          ...(task.when ? { gatedBy: task.when.task } : {}),
          estimatedMaxUsd,
        };
      }),
    );
  }

  private async loadProvider(provider: AiProvider, url: string): Promise<void> {
    const existing = this.inflight.get(provider);
    if (existing) {
      await existing;
      return;
    }
    const work = (async () => {
      try {
        const response = await this.fetcher(url, { signal: AbortSignal.timeout(8_000) });
        if (!response.ok) throw new Error(`The request failed (${response.status}).`);
        const parsed = listSchema.parse(await response.json());
        for (const entry of parsed.data) {
          const input = parseRate(entry.pricing?.input ?? entry.pricing?.prompt);
          if (input === null) continue;
          const rawOutput = entry.pricing?.output ?? entry.pricing?.completion;
          const output = rawOutput === undefined ? 0 : parseRate(rawOutput);
          if (output === null) continue;
          this.found.set(`${provider}:${entry.id}`, {
            inputPerMillion: toPerMillion(input),
            outputPerMillion: toPerMillion(output),
          });
        }
      } catch (error) {
        reportWarning("extensions", `Could not read model prices from ${PROVIDER_LABELS[provider]}`, error);
      } finally {
        this.inflight.delete(provider);
      }
    })();
    this.inflight.set(provider, work);
    await work;
  }
}
