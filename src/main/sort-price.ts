import { z } from "zod";

import { PROVIDER_LABELS, type AiProvider } from "@shared/ai-providers";

import { reportWarning } from "./events";

/** The public model lists, with prices; neither needs a key, and nothing about the person is sent. */
const MODEL_LISTS: Partial<Record<AiProvider, string>> = {
  vercel: "https://ai-gateway.vercel.sh/v1/models",
  // Without the filter OpenRouter leaves decision models out.
  openrouter: "https://openrouter.ai/api/v1/models?output_modalities=all",
};

/** TypeSafe's own API lists no prices: this is what typesafe.ai/pricing said for Jev on 2026-11-30. */
const TYPESAFE_JEV_PRICE = 0.042;

const price = z.union([z.string(), z.number()]).optional();
const listSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      // Vercel says input / output, OpenRouter prompt / completion; both in dollars per token.
      pricing: z.object({ input: price, output: price, prompt: price, completion: price }).partial().optional().catch(undefined),
    }),
  ),
});

/**
 * US dollars per million input tokens of the sorting model, or null when that is not known: the
 * list could not be read, does not name the model, or the model also charges for output (which
 * the estimate does not count). A price that was found is kept until MiniMail quits.
 */
export class SortPrices {
  private readonly found = new Map<string, number>();

  constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}

  async perMillion(provider: AiProvider, model: string): Promise<number | null> {
    const url = MODEL_LISTS[provider];
    if (!url) return /^jev(-|$)/.test(model) ? TYPESAFE_JEV_PRICE : null;
    const key = `${provider}:${model}`;
    const known = this.found.get(key);
    if (known !== undefined) return known;
    try {
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(8_000) });
      if (!response.ok) throw new Error(`The request failed (${response.status}).`);
      const pricing = listSchema.parse(await response.json()).data.find((entry) => entry.id === model)?.pricing;
      const input = Number(pricing?.input ?? pricing?.prompt ?? Number.NaN);
      const output = Number(pricing?.output ?? pricing?.completion ?? 0);
      if (!Number.isFinite(input) || input < 0 || output !== 0) return null;
      // Dollars per token become dollars per million, without the noise of binary fractions.
      const perMillion = Math.round(input * 1e12) / 1e6;
      this.found.set(key, perMillion);
      return perMillion;
    } catch (error) {
      reportWarning("sorting", `Could not read the price of the sorting model from ${PROVIDER_LABELS[provider]}`, error);
      return null;
    }
  }
}
