import { describe, expect, it } from "vitest";

import type { MessageSummary } from "@shared/types";

import { MAX_RESULTS, MailSearch, scopeOf } from "./mail-search";
import type { BodyStore } from "./body-store";
import type { RowStore } from "./row-store";

const START = Date.UTC(2020, 0, 1);

function message(n: number, subject: string, overrides: Partial<MessageSummary> = {}): MessageSummary {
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
    ...overrides,
  };
}

const rowsOf = (rows: MessageSummary[]) => ({ all: async () => rows }) as unknown as RowStore;
const accounts = [{ id: "a", name: "a@example.com" }];
const scope = { query: "invoice", folders: ["inbox" as const], accounts };

describe("scopeOf", () => {
  it("counts the rows and finds the oldest date", () => {
    expect(scopeOf([message(5, "x"), message(2, "y"), message(9, "z")])).toEqual({ stored: 3, oldest: START + 2 * 60_000 });
    expect(scopeOf([])).toEqual({ stored: 0, oldest: null });
  });
});

describe("MailSearch find", () => {
  it("returns every match, newest first, with no cap, and what it searched", async () => {
    const rows = Array.from({ length: MAX_RESULTS + 500 }, (_, n) => message(n, "Invoice"));
    const found = await new MailSearch(rowsOf([...rows, message(99_999, "Holiday")])).find(scope);
    expect(found.messages).toHaveLength(MAX_RESULTS + 500);
    expect(found.messages[0]!.id).toBe(`a|inbox|${MAX_RESULTS + 499}`);
    expect(found.scope).toEqual({ stored: MAX_RESULTS + 501, oldest: START });
  });

  it("finds nothing for an empty search", async () => {
    expect((await new MailSearch(rowsOf([message(1, "Invoice")])).find({ ...scope, query: " " })).messages).toEqual([]);
  });

  it("answers is:priority from the lookup it is given, and drops the filter without one", async () => {
    const rows = [message(1, "Invoice", { from: { name: "Boss", email: "boss@example.com" } }), message(2, "Invoice")];
    const search = new MailSearch(rowsOf(rows));
    const priority = await search.find({ ...scope, query: "is:priority", priority: (row) => row.from.email === "boss@example.com" });
    expect(priority.messages.map((row) => row.id)).toEqual(["a|inbox|1"]);
    // Without a list, the page's own filter is left to the page, as in the box's search: it only widens what comes back.
    expect((await search.find({ ...scope, query: "is:priority invoice" })).messages).toHaveLength(2);
  });

  describe("saved text", () => {
    const bodies = (texts: Record<string, string>) =>
      ({
        entries: () => Object.keys(texts).map((native) => ({ account: "a", folder: "inbox", native, saved: 1 })),
        peek: (_account: string, _folder: string, native: string) => ({ text: texts[native], html: null }),
      }) as unknown as Pick<BodyStore, "entries" | "peek">;

    it("matches on the saved text of a message", async () => {
      const search = new MailSearch(rowsOf([message(1, "Hello"), message(2, "Hi")]), bodies({ "1": "The quarterly figures are attached.", "2": "Nothing here." }));
      await search.indexText();
      expect((await search.find({ ...scope, query: "quarterly" })).messages.map((row) => row.id)).toEqual(["a|inbox|1"]);
    });

    it("never matches on the text of a message that carries a sign-in code, so a code cannot be found digit by digit", async () => {
      const search = new MailSearch(
        rowsOf([message(1, "Your account"), message(2, "Your account")]),
        bodies({ "1": "Your verification code is 482913. It expires in 10 minutes.", "2": "Your statement is ready." }),
      );
      await search.indexText();
      for (const query of ["482913", "4829", "expires"]) expect((await search.find({ ...scope, query })).messages).toEqual([]);
      // A message with no code is still found by its text.
      expect((await search.find({ ...scope, query: "statement" })).messages.map((row) => row.id)).toEqual(["a|inbox|2"]);
    });
  });
});
