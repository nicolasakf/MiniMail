import { describe, expect, it } from "vitest";

import type { MessageSummary } from "@shared/types";

import { MAX_RESULTS, MailSearch } from "./mail-search";
import type { RowStore } from "./row-store";

const START = Date.UTC(2020, 0, 1);

function message(n: number, subject: string): MessageSummary {
  return {
    id: `a|inbox|${n}`,
    accountId: "a",
    folder: "inbox",
    threadId: `t${n}`,
    from: { name: "Alice", email: "alice@example.com" },
    to: [],
    subject,
    snippet: "",
    date: new Date(START + n * 60_000).toISOString(),
    unread: false,
    pinned: false,
    answered: false,
    hasAttachments: false,
    signal: "person",
    categoryId: null,
  };
}

const searcher = (rows: MessageSummary[]) => new MailSearch({ all: async () => rows } as unknown as RowStore);
const scope = { query: "invoice", folders: ["inbox" as const], accounts: [{ id: "a", name: "a@example.com" }] };

describe("MailSearch capped", () => {
  it("is false when every match fits", async () => {
    const found = await searcher([message(1, "Invoice"), message(2, "Holiday")]).search(scope);
    expect(found.messages.map((row) => row.id)).toEqual(["a|inbox|1"]);
    expect(found.capped).toBe(false);
  });

  it("is false for exactly as many matches as the search answers with", async () => {
    const rows = Array.from({ length: MAX_RESULTS }, (_, n) => message(n, "Invoice"));
    expect((await searcher(rows).search(scope)).capped).toBe(false);
  });

  it("is true when more messages matched than the search answers with", async () => {
    const rows = Array.from({ length: MAX_RESULTS + 1 }, (_, n) => message(n, "Invoice"));
    const found = await searcher(rows).search(scope);
    expect(found.capped).toBe(true);
    expect(found.messages.length).toBeGreaterThanOrEqual(MAX_RESULTS);
  });

  it("skips the related mail scan only when no conversation matched", async () => {
    const match = message(1, "Invoice");
    const reply = { ...message(2, "Thanks"), threadId: match.threadId };
    let scans = 0;
    const search = new MailSearch({
      all: async () => { scans += 1; return [match, reply]; },
    } as unknown as RowStore);
    expect(await search.search({ ...scope, query: "missing" })).toEqual({ messages: [], related: [], capped: false });
    expect(scans).toBe(1);
    expect(await search.search(scope)).toEqual({ messages: [match], related: [reply], capped: false });
  });

  it("is false for an empty search", async () => {
    expect((await searcher([message(1, "Invoice")]).search({ ...scope, query: "  " })).capped).toBe(false);
  });
});
