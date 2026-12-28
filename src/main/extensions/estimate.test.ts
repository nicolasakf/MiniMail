import { describe, expect, it, vi } from "vitest";

import type { AiRoute, AiTask, ExtensionManifest } from "@shared/extensions";
import { TabEstimator } from "./estimate";
import { starter } from "./starter";

function makeManifest(ai: AiTask[]): ExtensionManifest {
  return { ...starter, readBody: true, readAttachments: true, ai };
}

function mockFetcher(handlers: Record<string, () => Response | Promise<Response>>) {
  return vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    const handler = handlers[url];
    if (!handler) return new Response("not found", { status: 404 });
    return handler();
  });
}

const VERCEL_URL = "https://ai-gateway.vercel.sh/v1/models";
const OPENROUTER_URL = "https://openrouter.ai/api/v1/models?output_modalities=all";

describe("TabEstimator", () => {
  it("fetches and caches input+output pricing for Vercel and OpenRouter and uses TypeSafe Jev pricing", async () => {
    const fetcher = mockFetcher({
      [VERCEL_URL]: () => Response.json({
        data: [
          { id: "typesafe-ai/jev", pricing: { input: "0.000000042", output: "0" } },
          { id: "openai/gpt-4.1-nano", pricing: { input: "0.0000001", output: "0.0000004" } },
        ],
      }),
      [OPENROUTER_URL]: () => Response.json({
        data: [
          { id: "openai/gpt-4.1-mini", pricing: { prompt: "0.0000004", completion: "0.0000016" } },
          { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
          { id: "broken/empty", pricing: { prompt: "", completion: "0" } },
        ],
      }),
    });

    const estimator = new TabEstimator(fetcher);

    // Concurrent Vercel calls coalesce into one HTTP request
    const [jev, nano] = await Promise.all([
      estimator.pricing("vercel", "typesafe-ai/jev"),
      estimator.pricing("vercel", "openai/gpt-4.1-nano"),
    ]);
    expect(jev).toEqual({ inputPerMillion: 0.042, outputPerMillion: 0 });
    expect(nano).toEqual({ inputPerMillion: 0.1, outputPerMillion: 0.4 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // Subsequent lookup hits in-memory cache
    expect(await estimator.pricing("vercel", "openai/gpt-4.1-nano")).toEqual({ inputPerMillion: 0.1, outputPerMillion: 0.4 });
    expect(fetcher).toHaveBeenCalledTimes(1);

    // OpenRouter prompt/completion pricing + rejects negative and blank rates
    expect(await estimator.pricing("openrouter", "openai/gpt-4.1-mini")).toEqual({ inputPerMillion: 0.4, outputPerMillion: 1.6 });
    expect(await estimator.pricing("openrouter", "openrouter/auto")).toBeNull();
    expect(await estimator.pricing("openrouter", "broken/empty")).toBeNull();

    // TypeSafe direct API never calls fetch
    const callsBefore = fetcher.mock.calls.length;
    expect(await estimator.pricing("typesafe", "jev-latest")).toEqual({ inputPerMillion: 0.042, outputPerMillion: 0 });
    expect(await estimator.pricing("typesafe", "jev")).toEqual({ inputPerMillion: 0.042, outputPerMillion: 0 });
    expect(await estimator.pricing("typesafe", "other-model")).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(callsBefore);
  });

  it("computes conservative upper-bound USD estimates across choice, extract, text, avgBodyChars, attachments, and gatedBy", async () => {
    const fetcher = mockFetcher({
      [VERCEL_URL]: () => Response.json({
        data: [
          { id: "typesafe-ai/jev", pricing: { input: "0.000000042", output: "0" } },
          { id: "openai/gpt-4.1-nano", pricing: { input: "0.0000001", output: "0.0000004" } },
        ],
      }),
    });

    const manifest = makeManifest([
      {
        id: "triage",
        kind: "choice",
        input: "snippet",
        instructions: "Is this a receipt?",
        criteria: { yes: "Receipt", no: "Other" },
      },
      {
        id: "bill",
        kind: "extract",
        input: "body",
        when: { task: "triage", choice: ["yes"] },
        instructions: "Extract total",
        fields: { amount: "number", currency: "string" },
      },
      {
        id: "summary",
        kind: "text",
        input: "body+attachments",
        instructions: "Summarize invoice",
      },
    ]);
    const routes: AiRoute[] = [
      { id: "triage", provider: "vercel", model: "typesafe-ai/jev", available: true },
      { id: "bill", provider: "vercel", model: "openai/gpt-4.1-nano", available: true },
      { id: "summary", provider: "vercel", model: "openai/gpt-4.1-nano", available: true },
    ];

    const estimator = new TabEstimator(fetcher);
    const estimates = await estimator.estimate(manifest, routes, { matched: 1_000, missingBody: 120 });

    expect(estimates).toHaveLength(3);
    // triage: 1000 * (300 * 0.042) / 1e6 = 0.0126, snippet has missingText = 0, ungated
    expect(estimates[0]).toEqual({
      taskId: "triage",
      matched: 1_000,
      missingText: 0,
      estimatedMaxUsd: expect.closeTo(0.0126, 6),
    });
    expect(estimates[0]).not.toHaveProperty("gatedBy");

    // bill: its answer's format adds 116 tokens, so 1000 * (2616 * 0.1 + 300 * 0.4) / 1e6 = 0.3816, gatedBy = "triage"
    expect(estimates[1]).toEqual({
      taskId: "bill",
      matched: 1_000,
      missingText: 120,
      gatedBy: "triage",
      estimatedMaxUsd: expect.closeTo(0.3816, 6),
    });

    // summary: 1000 * (4500 * 0.1 + 500 * 0.4) / 1e6 = 0.65
    expect(estimates[2]).toEqual({
      taskId: "summary",
      matched: 1_000,
      missingText: 120,
      estimatedMaxUsd: expect.closeTo(0.65, 6),
    });

    // With avgBodyChars = 900 -> body input = ceil(900/3) + 400 = 700 tokens
    const withAvg = await estimator.estimate(manifest, routes, { matched: 1_000, missingBody: 10, avgBodyChars: 900 });
    // bill: 1000 * (816 * 0.1 + 300 * 0.4) / 1e6 = 0.2016
    expect(withAvg[1]!.estimatedMaxUsd).toBeCloseTo(0.2016, 6);
    // summary (body+attachments): 1000 * (2700 * 0.1 + 500 * 0.4) / 1e6 = 0.47
    expect(withAvg[2]!.estimatedMaxUsd).toBeCloseTo(0.47, 6);
  });

  it("returns null estimatedMaxUsd when pricing is unavailable or fetch fails, without guessing", async () => {
    let fail = true;
    const fetcher = mockFetcher({
      [VERCEL_URL]: () => {
        if (fail) return new Response("service unavailable", { status: 503 });
        return Response.json({
          data: [{ id: "openai/gpt-4.1-nano", pricing: { input: "0.0000001", output: "0.0000004" } }],
        });
      },
    });
    const manifest = makeManifest([
      { id: "a", kind: "text", input: "snippet", instructions: "Summarize" },
      { id: "b", kind: "text", input: "snippet", instructions: "Summarize" },
    ]);
    const routes: AiRoute[] = [
      { id: "a", provider: "vercel", model: "openai/gpt-4.1-nano", available: true },
      { id: "b", provider: "vercel", model: "unlisted/model", available: true },
    ];

    const estimator = new TabEstimator(fetcher);

    // Fetch error -> null (even when matched === 0)
    const failed = await estimator.estimate(manifest, routes, { matched: 0, missingBody: 0 });
    expect(failed.map((e) => e.estimatedMaxUsd)).toEqual([null, null]);

    // Failure was not cached; once network recovers, known model succeeds while unlisted stays null
    fail = false;
    const recovered = await estimator.estimate(manifest, routes, { matched: 0, missingBody: 0 });
    expect(recovered[0]!.estimatedMaxUsd).toBe(0);
    expect(recovered[1]!.estimatedMaxUsd).toBeNull();
  });
});
