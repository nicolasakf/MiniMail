import { afterEach, describe, expect, it, vi } from "vitest";

import { defaultCategories } from "@shared/categories";
import type { EventReport } from "@shared/events";
import { formatDollars, narrowedEstimate, rangeLabel, sortEstimateHeadline, tokensForRequest } from "@shared/sort-estimate";
import { DEFAULT_RANGE } from "@shared/sort-range";

import type { EventJournal } from "./event-journal";
import { installJournal } from "./events";
import { longestRequestChars, sortEstimate } from "./sort-estimate";
import { SortPrices } from "./sort-price";

const full = { inbox: 500, archive: 500, trash: 500, spam: 500 };
const input = {
  count: { accounts: 1, byFolder: full },
  range: DEFAULT_RANGE,
  folders: ["inbox", "archive", "trash", "spam"] as const,
  categories: defaultCategories(),
  provider: "vercel" as const,
  model: "typesafe-ai/jev",
  pricePerMillion: 0.042,
};

describe("sortEstimate", () => {
  it("adds up the conversations of the folders asked about", () => {
    const byFolder = { inbox: 1500, archive: 1500, trash: 1500, spam: 1500 };
    const estimate = sortEstimate({ ...input, count: { accounts: 3, byFolder } });
    expect(estimate.conversations).toBe(3 * 4 * 500);
    expect(estimate.tokens).toBe(estimate.conversations * estimate.tokensPerConversation);
    expect(estimate.cost).toBeCloseTo((estimate.tokens * 0.042) / 1_000_000);
    expect(sortEstimateHeadline(estimate)).toBe("Estimated cost of sorting your mail: up to $0.28");
  });

  it("never reads lower than what Jev billed for the default categories with a full preview", () => {
    expect(sortEstimate(input).tokensPerConversation).toBeGreaterThanOrEqual(978);
    // The measured requests, in characters and billed input tokens.
    for (const [chars, billed] of [[1504, 631], [2611, 884], [3111, 978], [4866, 1328]]) {
      expect(tokensForRequest(chars)).toBeGreaterThanOrEqual(billed);
    }
  });

  it("works out the same estimate for only some of the folders", () => {
    const inbox = narrowedEstimate(sortEstimate(input), ["inbox"]);
    expect(inbox.conversations).toBe(500);
    expect(inbox.cost).toBeCloseTo((500 * inbox.tokensPerConversation * 0.042) / 1_000_000);
  });

  it("names how far back it goes", () => {
    expect(rangeLabel(DEFAULT_RANGE)).toBe("newest 500 of each folder");
    expect(rangeLabel({ kind: "recent", count: 2_000 })).toBe("newest 2,000 of each folder");
    expect(rangeLabel({ kind: "all" })).toBe("all mail");
    expect(rangeLabel({ kind: "since", since: new Date(2026, 0, 1).toISOString() })).toBe("mail since 1 Jan 2026");
  });

  it("grows with the categories", () => {
    expect(longestRequestChars(defaultCategories())).toBeGreaterThan(longestRequestChars(defaultCategories().slice(0, 2)));
  });

  it("says how many tokens when the price is not known", () => {
    const estimate = sortEstimate({ ...input, pricePerMillion: null });
    expect(estimate.cost).toBeNull();
    expect(sortEstimateHeadline(estimate)).toMatch(/^Sorting your mail is estimated to use up to [\d,]+ input tokens$/);
  });

  it("rounds an amount up to the cent", () => {
    expect(formatDollars(0.0911)).toBe("$0.10");
    expect(formatDollars(0.09)).toBe("$0.09");
    expect(formatDollars(0.004)).toBe("less than $0.01");
  });
});

describe("SortPrices", () => {
  afterEach(() => installJournal(null));

  const answering = (data: unknown) => vi.fn(async () => new Response(JSON.stringify({ data }))) as unknown as typeof fetch;

  it("reads the price per million from the Vercel list, and asks only once", async () => {
    const fetcher = answering([{ id: "typesafe-ai/jev", pricing: { input: "0.000000042", output: "0" } }]);
    const prices = new SortPrices(fetcher);
    expect(await prices.perMillion("vercel", "typesafe-ai/jev")).toBe(0.042);
    expect(await prices.perMillion("vercel", "typesafe-ai/jev")).toBe(0.042);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reads OpenRouter's names for the same price", async () => {
    const prices = new SortPrices(answering([{ id: "typesafe/jev-1.13", pricing: { prompt: "0.000000042", completion: "0" } }]));
    expect(await prices.perMillion("openrouter", "typesafe/jev-1.13")).toBe(0.042);
  });

  it("knows TypeSafe's listed price for Jev without asking anyone", async () => {
    const fetcher = vi.fn() as unknown as typeof fetch;
    const prices = new SortPrices(fetcher);
    expect(await prices.perMillion("typesafe", "jev-latest")).toBe(0.042);
    expect(await prices.perMillion("typesafe", "other-model")).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("gives no price for a model the list lacks or one that charges for output", async () => {
    const prices = new SortPrices(answering([{ id: "some/chat", pricing: { input: "0.000001", output: "0.000002" } }]));
    expect(await prices.perMillion("vercel", "some/chat")).toBeNull();
    expect(await prices.perMillion("vercel", "not/listed")).toBeNull();
  });

  it("records a list that could not be read", async () => {
    const recorded: EventReport[] = [];
    installJournal({ record: (report: EventReport) => void recorded.push(report) } as unknown as EventJournal);
    const prices = new SortPrices(vi.fn(async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
    expect(await prices.perMillion("vercel", "typesafe-ai/jev")).toBeNull();
    expect(recorded).toMatchObject([{ level: "warning", area: "sorting" }]);
  });
});
