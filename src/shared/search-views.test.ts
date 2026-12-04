import { describe, expect, it } from "vitest";

import { matchesSearch, parseSearch, splitSearch, filterText } from "./search-query";
import { DEFAULT_VIEW_TITLE, SearchViews, viewTitle } from "./search-views";
import type { MessageSummary } from "./types";

const message = (threadId: string): MessageSummary =>
  ({ id: `a|inbox|${threadId}`, accountId: "a", folder: "inbox", threadId, from: { name: "", email: "x@y.z" }, to: [], subject: "s", snippet: "", date: "2026-01-01T00:00:00.000Z", unread: false, pinned: false, answered: false, hasAttachments: false, signal: "person", categoryId: null }) as MessageSummary;

describe("SearchViews", () => {
  it("holds conversations under a name that is matched in any case", () => {
    const views = new SearchViews();
    const name = views.add("To check", ["a:t1", "a:t2"]);
    expect(name).toBe("To check");
    expect(views.has("to check", "a:t1")).toBe(true);
    expect(views.has("TO CHECK", "a:t2")).toBe(true);
    expect(views.has("to check", "a:t3")).toBe(false);
    expect(views.has("other", "a:t1")).toBe(false);
  });

  it("gives a taken title a number, so a list on screen never changes under the person", () => {
    const views = new SearchViews();
    expect(views.add("To check", ["a:t1"])).toBe("To check");
    expect(views.add("to CHECK", ["a:t2"])).toBe("to CHECK 2");
    expect(views.add("To check", ["a:t3"])).toBe("To check 3");
    expect(views.has("to check", "a:t1")).toBe(true);
    expect(views.has("to check 2", "a:t2")).toBe(true);
  });

  it("is told its name by the page", () => {
    const views = new SearchViews();
    views.set("To check 2", ["a:t9"]);
    expect(views.has("to check 2", "a:t9")).toBe(true);
  });

  it("writes a title that fits a search value", () => {
    expect(viewTitle('  My   "list"  ')).toBe("My 'list'");
    expect(viewTitle("")).toBe(DEFAULT_VIEW_TITLE);
    expect(viewTitle(undefined)).toBe(DEFAULT_VIEW_TITLE);
  });
});

describe("the view: filter", () => {
  const views = new SearchViews();
  views.add("Subscriptions, to check", ["a:t1"]);
  const lookups = { inView: (name: string, m: MessageSummary) => views.has(name, `${m.accountId}:${m.threadId}`) };

  it("matches only the conversations of that view, whatever the title holds", () => {
    const query = parseSearch(filterText("view", "Subscriptions, to check", true));
    expect(matchesSearch(message("t1"), query, lookups)).toBe(true);
    expect(matchesSearch(message("t2"), query, lookups)).toBe(false);
  });

  it("matches nothing when no view is known, and combines with other filters", () => {
    expect(matchesSearch(message("t1"), parseSearch('view:"nope"'), lookups)).toBe(false);
    expect(matchesSearch(message("t1"), parseSearch('view:"Subscriptions, to check"'))).toBe(false);
    expect(matchesSearch(message("t1"), parseSearch('view:"Subscriptions, to check" is:unread'), lookups)).toBe(false);
  });

  it("shows as one chip in the search box", () => {
    const { chips, draft } = splitSearch(`${filterText("view", "To check", true)} `);
    expect(chips).toHaveLength(1);
    expect(chips[0]).toMatchObject({ field: "view", value: "To check" });
    expect(draft).toBe("");
  });
});
