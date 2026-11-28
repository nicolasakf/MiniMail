import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LEGACY_DEFAULT_IDS, defaultCategories } from "@shared/categories";
import type { AiProvider } from "@shared/ai-providers";
import type { MessageSummary } from "@shared/types";

import { Categorizer } from "./categorizer";
import type { EventJournal } from "./event-journal";
import { installJournal } from "./events";
import type { EventReport } from "@shared/events";
import { AiKeyStore, CategoryStore, type Cipher } from "./category-store";
import { TrustedSenders } from "./trusted-senders";
import {
  buildClassificationRequest,
  describeAiError,
  MIN_PROBABILITY,
  readClassification,
  redactForClassification,
  type ClassificationInput,
  type Classifier,
} from "./jev";

function msg(overrides: Partial<MessageSummary> & { id: string }): MessageSummary {
  return {
    accountId: "a1",
    folder: "inbox",
    threadId: overrides.id,
    from: { name: "Sam", email: "sam@example.com" },
    to: [],
    subject: "Hello",
    snippet: "Hi there",
    date: new Date(2026, 10, 9, 12).toISOString(),
    unread: true,
    pinned: false,
    answered: false,
    hasAttachments: false,
    signal: "person",
    categoryId: null,
    ...overrides,
  };
}

describe("redactForClassification", () => {
  it("masks codes and link tokens but keeps the shape and the link's host", () => {
    const out = redactForClassification(
      "Your code is 482910. Or sign in: https://login.acme.com/magic/abc123XYZ789?token=s3cr3tvalue1234567890 now",
    );
    expect(out).toBe("Your code is [digits]. Or sign in: [link login.acme.com] now");
    expect(out).not.toMatch(/482910|s3cr3t|abc123/);
  });

  it("masks long mixed tokens and trims to a bounded preview", () => {
    expect(redactForClassification("key a1b2c3d4e5f6g7h8i9j0 done")).toBe("key [token] done");
    expect(redactForClassification("word ".repeat(1000)).length).toBeLessThanOrEqual(1000);
  });

  it("leaves ordinary words and short numbers alone", () => {
    expect(redactForClassification("Lunch at 12:30 on the 3rd?")).toBe("Lunch at 12:30 on the 3rd?");
  });
});

describe("Jev request", () => {
  const categories = defaultCategories();
  const input: ClassificationInput = {
    from: { name: "Acme", email: "no-reply@acme.example" },
    subject: "Your code",
    preview: "Code 123456",
    signal: "notification",
  };

  it("offers each category by name with its criteria, plus a none option", () => {
    const { questions, optionToId } = buildClassificationRequest(input, categories);
    const options = Object.keys(questions.category.criteria);
    expect(options).toEqual(["Invitations", "Notifications", "Verification codes", "Receipts", "Newsletters", "Ads", "None of these"]);
    expect(questions.category.criteria["Verification codes"]).toBe(categories[2].criteria);
    expect(optionToId.get("Newsletters")).toBe("newsletters");
    expect(optionToId.has("None of these")).toBe(false);
  });

  it("sends the redacted preview and header facts as state", () => {
    const { state } = buildClassificationRequest(input, categories);
    expect(state.email).toEqual({
      from: { name: "Acme", address: "no-reply@acme.example" },
      subject: "Your code",
      preview: "Code [digits]",
    });
    expect(state.headerFacts).toMatch(/automated sender/i);
  });

  it("maps the answer back to a category id", () => {
    const { optionToId } = buildClassificationRequest(input, categories);
    expect(
      readClassification({ choice: "Verification codes", probabilities: { "Verification codes": 0.93 } }, optionToId),
    ).toEqual({ categoryId: "verification-codes", probability: 0.93 });
  });

  it("treats 'none of these' and unsure answers as no category", () => {
    const { optionToId } = buildClassificationRequest(input, categories);
    expect(readClassification({ choice: "None of these", probabilities: { "None of these": 0.9 } }, optionToId).categoryId).toBeNull();
    const unsure = readClassification(
      { choice: "Newsletters", probabilities: { Newsletters: MIN_PROBABILITY - 0.01 } },
      optionToId,
    );
    expect(unsure.categoryId).toBeNull();
  });
});

describe("describeAiError", () => {
  it("explains the failures people can fix", () => {
    expect(describeAiError(Object.assign(new Error("Invalid API key or token."), { statusCode: 401 }))).toMatch(
      /rejected the API key/,
    );
    expect(describeAiError(Object.assign(new Error("x"), { statusCode: 402 }))).toMatch(/no credit/);
    expect(describeAiError(new Error("fetch failed"))).toMatch(/Could not reach/);
    expect(describeAiError(new Error("something else"))).toBe("something else");
  });

  it("names the provider that failed", () => {
    const denied = Object.assign(new Error("denied"), { statusCode: 401 });
    expect(describeAiError(denied)).toBe("The Vercel AI Gateway rejected the API key. Check it and save it again.");
    expect(describeAiError(denied, "openrouter")).toBe("OpenRouter rejected the API key. Check it and save it again.");
    expect(describeAiError(denied, "typesafe")).toBe("The TypeSafe API rejected the API key. Check it and save it again.");
    expect(describeAiError(new Error("fetch failed"), "openrouter")).toBe("Could not reach OpenRouter. Check your connection.");
    expect(describeAiError(new Error("fetch failed"), "typesafe")).toBe("Could not reach the TypeSafe API. Check your connection.");
  });
});

const fakeCipher: Cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plain) => Buffer.from(`enc:${plain}`),
  decryptString: (buffer) => buffer.toString().replace(/^enc:/, ""),
};

describe("stores", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "minimail-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("starts with the default categories and persists edits and classifications", () => {
    const path = join(dir, "categories.json");
    const first = new CategoryStore(path);
    expect(first.categories().map((c) => c.name)).toContain("Verification codes");

    first.setCategories([{ id: "x", name: " Receipts ", criteria: " Purchase receipts. ", hue: 40 }]);
    first.setClassification("a1:t1", { categoryId: "x", probability: 0.9, at: 1 });
    first.flush();

    const second = new CategoryStore(path);
    expect(second.categories()).toEqual([{ id: "x", name: "Receipts", criteria: "Purchase receipts.", hue: 40 }]);
    expect(second.classification("a1:t1")).toEqual({ categoryId: "x", probability: 0.9, at: 1 });
  });

  it("falls back to the defaults when the file is corrupt", () => {
    const path = join(dir, "categories.json");
    writeFileSync(path, "{ not json");
    expect(new CategoryStore(path).categories()).toHaveLength(6);
  });

  it("keeps a category's chosen icon, and gives older saved built-ins theirs", () => {
    const path = join(dir, "categories.json");
    const legacy = [
      { id: "notifications", name: "Notifications", criteria: "Automated messages from apps.", hue: 150 },
      { id: "mine", name: "Mine", criteria: "Things that are mine.", hue: 40 },
    ];
    writeFileSync(path, JSON.stringify({ version: 1, categories: legacy, offered: defaultCategories().map((c) => c.id), classifications: {} }));
    const store = new CategoryStore(path);
    expect(store.categories().map((c) => c.icon)).toEqual(["Bell", undefined]);

    store.setCategories(store.categories().map((c) => (c.id === "mine" ? { ...c, icon: "Receipt" } : c)));
    expect(new CategoryStore(path).categories().find((c) => c.id === "mine")?.icon).toBe("Receipt");
  });

  it("adds Ads once to a file saved before it existed, and keeps it deleted afterwards", () => {
    const path = join(dir, "categories.json");
    const legacy = defaultCategories().filter((c) => c.id !== "ads");
    writeFileSync(path, JSON.stringify({ version: 1, categories: legacy, classifications: {} }));

    const upgraded = new CategoryStore(path);
    expect(upgraded.categories().map((c) => c.id)).toEqual([...legacy.map((c) => c.id), "ads"]);

    upgraded.setCategories(upgraded.categories().filter((c) => c.id !== "ads"));
    expect(new CategoryStore(path).categories().some((c) => c.id === "ads")).toBe(false);
  });

  it("adds only the new built-in to a customized file, leaving the user's own list alone", () => {
    const path = join(dir, "categories.json");
    const custom = [{ id: "x", name: "Receipts", criteria: "Purchase receipts.", hue: 40 }];
    writeFileSync(path, JSON.stringify({ version: 1, categories: custom, classifications: {} }));
    // The user's own "Receipts" stays the only one: a second with that name would be an error.
    expect(new CategoryStore(path).categories().map((c) => c.id)).toEqual(["x", "ads"]);
  });

  it("adds Receipts once to a file saved before it existed, and keeps it deleted afterwards", () => {
    const path = join(dir, "categories.json");
    const legacy = defaultCategories().filter((c) => c.id !== "receipts");
    writeFileSync(
      path,
      JSON.stringify({ version: 1, categories: legacy, offered: legacy.map((c) => c.id), classifications: {} }),
    );

    const upgraded = new CategoryStore(path);
    expect(upgraded.categories().map((c) => c.id)).toEqual([...legacy.map((c) => c.id), "receipts"]);

    upgraded.setCategories(upgraded.categories().filter((c) => c.id !== "receipts"));
    expect(new CategoryStore(path).categories().some((c) => c.id === "receipts")).toBe(false);
  });

  it("does not add Receipts next to the user's own category of that name (different id)", () => {
    const path = join(dir, "categories.json");
    const mine = [{ id: "mine", name: "receipts", criteria: "Purchase receipts.", hue: 40 }];
    writeFileSync(path, JSON.stringify({ version: 1, categories: mine, offered: [...LEGACY_DEFAULT_IDS], classifications: {} }));
    expect(new CategoryStore(path).categories().map((c) => c.id)).toEqual(["mine", "ads"]);
  });

  it("remembers trusted senders encrypted, one entry per address, and forgets them on request", () => {
    const path = join(dir, "trusted.json");
    const trusted = new TrustedSenders(path, fakeCipher);
    trusted.add("News@Brand.com");
    trusted.add("news@brand.com");
    expect(trusted.list()).toEqual(["news@brand.com"]);
    expect(readFileSync(path, "utf8")).not.toContain("brand.com");

    expect(new TrustedSenders(path, fakeCipher).list()).toEqual(["news@brand.com"]);
    expect(new TrustedSenders(path, fakeCipher).remove("NEWS@brand.com")).toEqual([]);
    expect(new TrustedSenders(path, fakeCipher).list()).toEqual([]);
  });

  it("refuses to trust a sender without encryption, and ignores a corrupt file", () => {
    const locked = new TrustedSenders(join(dir, "a.json"), { ...fakeCipher, isEncryptionAvailable: () => false });
    expect(() => locked.add("a@b.com")).toThrow(/Secure storage is unavailable/);
    expect(locked.list()).toEqual([]);

    writeFileSync(join(dir, "b.json"), "{ nope");
    expect(new TrustedSenders(join(dir, "b.json"), fakeCipher).list()).toEqual([]);
  });

  it("stores each provider's key encrypted and refuses to store one without encryption", () => {
    const path = join(dir, "ai.json");
    const keys = new AiKeyStore(path, fakeCipher);
    keys.set("vercel", "vck_secret_value");
    keys.set("openrouter", "sk-or-secret");
    expect(readFileSync(path, "utf8")).not.toMatch(/vck_secret_value|sk-or-secret/);
    const reopened = new AiKeyStore(path, fakeCipher);
    expect(reopened.get("vercel")).toBe("vck_secret_value");
    expect(reopened.get("openrouter")).toBe("sk-or-secret");
    expect(reopened.saved()).toEqual({ vercel: true, openrouter: true, typesafe: false });

    keys.clear("vercel");
    const afterClear = new AiKeyStore(path, fakeCipher);
    expect(afterClear.get("vercel")).toBeUndefined();
    expect(afterClear.get("openrouter")).toBe("sk-or-secret");

    const locked = new AiKeyStore(join(dir, "other.json"), { ...fakeCipher, isEncryptionAvailable: () => false });
    expect(() => locked.set("vercel", "vck_secret_value")).toThrow(/Secure storage is unavailable/);
  });

  it("reads a key file from before providers existed as the Vercel key, and keeps it when another key is added", () => {
    const path = join(dir, "old-ai.json");
    writeFileSync(path, JSON.stringify({ version: 1, key: fakeCipher.encryptString("vck_old_key").toString("base64") }));
    const keys = new AiKeyStore(path, fakeCipher);
    expect(keys.get("vercel")).toBe("vck_old_key");
    expect(keys.any()).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(1); // reading does not rewrite the file

    keys.set("typesafe", "ts_new_key");
    expect(JSON.parse(readFileSync(path, "utf8")).version).toBe(2);
    const reopened = new AiKeyStore(path, fakeCipher);
    expect(reopened.get("vercel")).toBe("vck_old_key");
    expect(reopened.get("typesafe")).toBe("ts_new_key");
  });

  it("reads a version 1 file with no key as no key at all", () => {
    const path = join(dir, "empty-ai.json");
    writeFileSync(path, JSON.stringify({ version: 1, key: "" }));
    expect(new AiKeyStore(path, fakeCipher).any()).toBe(false);
  });
});

describe("Categorizer", () => {
  let dir: string;
  let store: CategoryStore;
  let key: string | undefined;
  let classify: ReturnType<typeof vi.fn<Classifier>>;
  let updated: ReturnType<typeof vi.fn>;
  let categorizer: Categorizer;
  /** Everything the categorizer told the event journal. */
  let recorded: EventReport[];

  const keys = {
    get: (_provider: AiProvider) => key,
    set: (_provider: AiProvider, value: string) => {
      key = value;
    },
    clear: (_provider: AiProvider) => {
      key = undefined;
    },
    saved: () => ({ vercel: Boolean(key), openrouter: false, typesafe: false }),
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 9, 15));
    dir = mkdtempSync(join(tmpdir(), "minimail-"));
    store = new CategoryStore(join(dir, "categories.json"));
    key = "vck_test";
    classify = vi.fn<Classifier>(async () => ({ categoryId: "newsletters", probability: 0.95 }));
    updated = vi.fn();
    categorizer = new Categorizer({ store, keys, classify, onUpdated: updated });
    recorded = [];
    installJournal({ record: (report: EventReport) => void recorded.push(report) } as unknown as EventJournal);
  });

  afterEach(() => {
    installJournal(null);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Lets queued classifications finish and the debounced "updated" notice fire. */
  const settle = () => vi.advanceTimersByTimeAsync(1000);

  it("uses the header-based guess and makes no model call without a key", async () => {
    key = undefined;
    const [result] = categorizer.apply([msg({ id: "1", signal: "newsletter" })], "inbox");
    await settle();
    expect(result.categoryId).toBe("newsletters");
    expect(classify).not.toHaveBeenCalled();
    expect(categorizer.state().ai.configured).toBe(false);
  });

  it("classifies a new conversation once and serves the answer from the cache afterwards", async () => {
    const first = categorizer.apply([msg({ id: "1", signal: "person" })], "inbox");
    expect(first[0].categoryId).toBeNull(); // fallback until Jev answers
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0][0]).toMatchObject({ subject: "Hello", preview: "Hi there", signal: "person" });
    expect(updated).toHaveBeenCalledTimes(1);

    const again = categorizer.apply([msg({ id: "1" })], "inbox");
    expect(again[0].categoryId).toBe("newsletters");
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("does not classify replies: a new message in a known conversation inherits its category", async () => {
    categorizer.apply([msg({ id: "1", threadId: "t" })], "inbox");
    await settle();

    const result = categorizer.apply(
      [
        msg({ id: "1", threadId: "t", date: new Date(2026, 10, 9, 9).toISOString() }),
        msg({ id: "2", threadId: "t", subject: "Re: Hello", date: new Date(2026, 10, 9, 14).toISOString() }),
      ],
      "inbox",
    );
    await settle();
    expect(result.map((m) => m.categoryId)).toEqual(["newsletters", "newsletters"]);
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("classifies the oldest message of an unclassified conversation, once", async () => {
    categorizer.apply(
      [
        msg({ id: "late", threadId: "t", subject: "Re: Plans", date: new Date(2026, 10, 9, 14).toISOString() }),
        msg({ id: "early", threadId: "t", subject: "Plans", date: new Date(2026, 10, 9, 9).toISOString() }),
      ],
      "inbox",
    );
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0][0].subject).toBe("Plans");
  });

  it("only classifies the Inbox", async () => {
    categorizer.apply([msg({ id: "1", folder: "archive" })], "archive");
    categorizer.apply([msg({ id: "2", folder: "spam" })], "spam");
    categorizer.apply([msg({ id: "3", folder: "sent" })], "sent");
    await settle();
    expect(classify).not.toHaveBeenCalled();
  });

  it("classifies new mail in the folders the user chose, and never Sent or Drafts", async () => {
    categorizer = new Categorizer({
      store,
      keys,
      classify,
      sortFolders: () => ["archive", "spam"],
      onUpdated: updated,
    });
    expect(categorizer.state().ai.sortFolders).toEqual(["archive", "spam"]);
    categorizer.apply([msg({ id: "1" })], "inbox");
    categorizer.apply([msg({ id: "2", folder: "trash" })], "trash");
    categorizer.apply([msg({ id: "3", folder: "sent" })], "sent");
    await settle();
    expect(classify).not.toHaveBeenCalled();
    categorizer.apply([msg({ id: "4", folder: "archive" })], "archive");
    categorizer.apply([msg({ id: "5", folder: "spam" })], "spam");
    await settle();
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("makes no model call for new mail when no folder is chosen", async () => {
    categorizer = new Categorizer({ store, keys, classify, sortFolders: () => [], onUpdated: updated });
    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    expect(classify).not.toHaveBeenCalled();
  });

  it("sorts only the Inbox by default", () => {
    expect(categorizer.state().ai.sortFolders).toEqual(["inbox"]);
  });

  it("stores 'no category' answers so the conversation is not asked about again", async () => {
    classify.mockResolvedValue({ categoryId: null, probability: 0.8 });
    categorizer.apply([msg({ id: "1", signal: "newsletter" })], "inbox");
    await settle();
    const [result] = categorizer.apply([msg({ id: "1", signal: "newsletter" })], "inbox");
    await settle();
    expect(result.categoryId).toBeNull();
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("re-classifies conversations whose category was deleted", async () => {
    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    categorizer.saveCategories(store.categories().filter((c) => c.id !== "newsletters"));

    classify.mockResolvedValue({ categoryId: "notifications", probability: 0.9 });
    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    expect(classify).toHaveBeenCalledTimes(2);
    expect(categorizer.apply([msg({ id: "1" })], "inbox")[0].categoryId).toBe("notifications");
  });

  describe("saving with orphans: none", () => {
    it("files a deleted category's mail under no category and does not ask the model", async () => {
      categorizer.apply([msg({ id: "1" })], "inbox");
      await settle();
      expect(store.classification("a1:1")?.categoryId).toBe("newsletters");
      const remaining = store.categories().filter((c) => c.id !== "newsletters");
      expect(categorizer.countDeleted(remaining)).toBe(1);

      categorizer.saveCategories(remaining, { orphans: "none" });
      expect(store.classification("a1:1")?.categoryId).toBeNull();
      expect(categorizer.apply([msg({ id: "1" })], "inbox")[0].categoryId).toBeNull();
      await settle();
      expect(classify).toHaveBeenCalledTimes(1);
    });

    it("moves hand-filed conversations too, and keeps them hand-filed", () => {
      categorizer.assign(["a1:1"], "notifications");
      categorizer.saveCategories(store.categories().filter((c) => c.id !== "notifications"), { orphans: "none" });
      expect(store.classification("a1:1")).toMatchObject({ categoryId: null, manual: true });
    });

    it("leaves mail in categories that still exist alone", async () => {
      categorizer.apply([msg({ id: "1" })], "inbox");
      await settle();
      categorizer.saveCategories(store.categories().filter((c) => c.id !== "ads"), { orphans: "none" });
      expect(store.classification("a1:1")?.categoryId).toBe("newsletters");
    });
  });

  it("reports progress of a sort-again run and finishes when nothing is left waiting", async () => {
    expect(categorizer.state().ai.sorting).toBeNull();
    categorizer.reclassify();
    expect(categorizer.state().ai.sorting).toEqual({ done: 0, total: 0, accounts: [], finished: false, error: null });

    categorizer.apply([msg({ id: "1" }), msg({ id: "2" }), msg({ id: "3" })], "inbox");
    expect(categorizer.state().ai.sorting).toMatchObject({ total: 3, finished: false });
    await settle();
    expect(categorizer.state().ai.sorting).toMatchObject({ done: 3, total: 3, finished: false, error: null });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(categorizer.state().ai.sorting).toMatchObject({ done: 3, total: 3, finished: true, error: null });
  });

  it("sorts Archive, Spam and Trash only when a run asks for them, and only while it lasts", async () => {
    const archived = (id: string) => msg({ id, folder: "archive" });
    categorizer.apply([archived("1")], "archive");
    await settle();
    expect(classify).not.toHaveBeenCalled();

    categorizer.reclassify(null, ["archive"]);
    categorizer.apply([archived("2")], "archive");
    categorizer.apply([msg({ id: "3", folder: "spam" })], "spam");
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    categorizer.apply([archived("4")], "archive");
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("leaves the Inbox's answers alone when a run covers only other folders", async () => {
    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);

    categorizer.reclassify(null, ["archive"]);
    expect(store.classification("a1:1")).toBeDefined();
    categorizer.apply([msg({ id: "1" })], "inbox");
    categorizer.apply([msg({ id: "9", folder: "archive" })], "archive");
    await settle();
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("counts the conversations a sort would send, once per conversation and since a date", () => {
    const rows = [
      msg({ id: "1", threadId: "t", date: new Date(2026, 9, 1).toISOString() }),
      msg({ id: "2", threadId: "t", date: new Date(2026, 10, 9).toISOString() }),
      msg({ id: "3", date: new Date(2026, 9, 2).toISOString() }),
    ];
    expect(categorizer.countToSort(rows, null)).toBe(2);
    expect(categorizer.countToSort(rows, new Date(2026, 10, 1).getTime())).toBe(1);
  });

  it("keeps a run open while a later account's conversations are still arriving", async () => {
    categorizer.reclassify();
    categorizer.apply([msg({ id: "1", accountId: "a1" })], "inbox");
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    categorizer.apply([msg({ id: "2", accountId: "a2" })], "inbox");
    await settle();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(categorizer.state().ai.sorting?.finished).toBe(false);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(categorizer.state().ai.sorting).toEqual({
      done: 2,
      total: 2,
      accounts: [
        { accountId: "a1", done: 1, total: 1 },
        { accountId: "a2", done: 1, total: 1 },
      ],
      finished: true,
      error: null,
    });
  });

  it("records a failed sort as an error naming the email, never leaving it unexplained", async () => {
    classify.mockRejectedValueOnce(Object.assign(new Error("rate limit exceeded"), { statusCode: 429 }));
    categorizer.apply([msg({ id: "1", subject: "Tech Networking Event", from: { name: "Startup Valley", email: "events@sv.example" } })], "inbox");
    await settle();
    const errors = recorded.filter((report) => report.level === "error");
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      area: "sorting",
      title: "Could not sort an email",
      detail: expect.stringMatching(/rate limiting/),
      context: "Tech Networking Event — Startup Valley",
      accountId: "a1",
    });
    // The wait before the next attempt is recorded too.
    expect(recorded.some((report) => report.title === "Sorting paused after a failure")).toBe(true);
  });

  it("records a sort the model did not answer in time as a warning", async () => {
    classify.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    expect(recorded.filter((report) => report.level === "error")).toEqual([]);
    expect(recorded.filter((report) => report.level === "warning").map((report) => report.title)).toEqual(["Could not sort an email"]);
  });

  it("records each verdict, so 'no category' can be told apart from a failure", async () => {
    classify.mockResolvedValueOnce({ categoryId: null, probability: 0.3 });
    categorizer.apply([msg({ id: "1", subject: "Tech Networking Event" })], "inbox");
    await settle();
    expect(recorded.filter((report) => report.level === "error")).toEqual([]);
    expect(recorded).toContainEqual(
      expect.objectContaining({ level: "info", area: "sorting", title: "Sorted as no category", detail: "Jev was 30% sure." }),
    );

    categorizer.apply([msg({ id: "2" })], "inbox");
    await settle();
    expect(recorded).toContainEqual(expect.objectContaining({ title: "Sorted into Newsletters", detail: "Jev was 95% sure." }));
  });

  it("ends the run with the error when the gateway fails, and says so when nothing was queued", async () => {
    classify.mockRejectedValueOnce(Object.assign(new Error("Invalid API key or token."), { statusCode: 401 }));
    categorizer.reclassify();
    categorizer.apply([msg({ id: "1" }), msg({ id: "2" })], "inbox");
    await settle();
    expect(categorizer.state().ai.sorting).toMatchObject({ finished: true, done: 0, total: 2 });
    expect(categorizer.state().ai.sorting?.error).toMatch(/rejected the API key/);

    categorizer.reclassify();
    await vi.advanceTimersByTimeAsync(16_000);
    expect(categorizer.state().ai.sorting).toEqual({ done: 0, total: 0, accounts: [], finished: true, error: null });
  });

  it("sorts again only conversations with mail since the given date, keeping old answers meanwhile", async () => {
    const old = msg({ id: "old", date: new Date(2026, 9, 1).toISOString() });
    const recent = msg({ id: "recent", accountId: "a2", date: new Date(2026, 10, 9).toISOString() });
    categorizer.apply([old, recent], "inbox");
    await settle();
    expect(classify).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    classify.mockResolvedValue({ categoryId: "notifications", probability: 0.9 });
    categorizer.reclassify(new Date(2026, 10, 1).getTime());
    const shown = categorizer.apply([old, recent], "inbox");
    expect(shown.map((message) => message.categoryId)).toEqual(["newsletters", "newsletters"]);
    await settle();

    expect(classify).toHaveBeenCalledTimes(3);
    expect(categorizer.state().ai.sorting).toMatchObject({
      done: 1,
      total: 1,
      accounts: [{ accountId: "a2", done: 1, total: 1 }],
    });
    const after = categorizer.apply([old, recent], "inbox");
    expect(after.map((message) => message.categoryId)).toEqual(["newsletters", "notifications"]);
    await settle();
    expect(classify).toHaveBeenCalledTimes(3);
  });

  it("rejects invalid category lists before saving anything", () => {
    const before = store.categories();
    expect(() => categorizer.saveCategories([{ id: "x", name: "Receipts", criteria: "", hue: 1 }])).toThrow(
      /describe what belongs/,
    );
    expect(store.categories()).toEqual(before);
  });

  it("stops calling the gateway after a failure, reports it, and retries after the pause", async () => {
    classify.mockRejectedValueOnce(Object.assign(new Error("Invalid API key or token."), { statusCode: 401 }));
    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    expect(categorizer.state().ai.lastError).toMatch(/rejected the API key/);

    categorizer.apply([msg({ id: "2" })], "inbox");
    await settle();
    expect(classify).toHaveBeenCalledTimes(1); // paused

    await vi.advanceTimersByTimeAsync(31_000);
    categorizer.apply([msg({ id: "2" })], "inbox");
    await settle();
    expect(classify).toHaveBeenCalledTimes(2);
    expect(categorizer.state().ai.lastError).toBeNull();
  });

  it("reclassify forgets answers and ignores calls that were already in flight", async () => {
    let release: (value: { categoryId: string; probability: number }) => void = () => undefined;
    classify.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    categorizer.apply([msg({ id: "1" })], "inbox");
    categorizer.reclassify();
    release({ categoryId: "notifications", probability: 1 });
    await settle();
    expect(store.classification("a1:1")).toBeUndefined();

    categorizer.apply([msg({ id: "1" })], "inbox");
    await settle();
    expect(store.classification("a1:1")?.categoryId).toBe("newsletters");
  });

  describe("manual categories", () => {
    it("keeps a category or no category the user chose when mail is sorted again", async () => {
      categorizer.apply([msg({ id: "1" }), msg({ id: "2" }), msg({ id: "3" })], "inbox");
      await settle();
      categorizer.assign(["a1:1"], "notifications");
      categorizer.assign(["a1:2"], null);
      classify.mockClear();

      categorizer.reclassify();
      const result = categorizer.apply([msg({ id: "1" }), msg({ id: "2" }), msg({ id: "3" })], "inbox");
      await settle();

      expect(result.map((m) => m.categoryId)).toEqual(["notifications", null, null]);
      // Only the conversation nobody filed by hand goes back to the model.
      expect(classify).toHaveBeenCalledTimes(1);
      expect(store.classification("a1:1")).toMatchObject({ categoryId: "notifications", manual: true });
      expect(store.classification("a1:2")).toMatchObject({ categoryId: null, manual: true });
      expect(store.classification("a1:3")?.categoryId).toBe("newsletters");
    });

    it("is not redone by a sort since a date either", async () => {
      categorizer.apply([msg({ id: "1" })], "inbox");
      await settle();
      categorizer.assign(["a1:1"], "notifications");
      classify.mockClear();

      vi.advanceTimersByTime(60_000);
      categorizer.reclassify(new Date(2026, 10, 1).getTime());
      categorizer.apply([msg({ id: "1" })], "inbox");
      await settle();

      expect(classify).not.toHaveBeenCalled();
      expect(store.classification("a1:1")).toMatchObject({ categoryId: "notifications", manual: true });
    });

    it("beats an answer that was still in flight", async () => {
      let release: (value: { categoryId: string; probability: number }) => void = () => undefined;
      classify.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      categorizer.apply([msg({ id: "1" })], "inbox");
      categorizer.assign(["a1:1"], null);
      release({ categoryId: "newsletters", probability: 1 });
      await settle();
      expect(store.classification("a1:1")).toMatchObject({ categoryId: null, manual: true });
    });

    it("does not count hand-filed conversations in what a sort would send to the model", () => {
      categorizer.assign(["a1:1"], null);
      expect(categorizer.countToSort([msg({ id: "1" }), msg({ id: "2" })], null)).toBe(1);
    });

    it("rejects a category that does not exist and returns a deleted one's mail to the classifier", async () => {
      expect(() => categorizer.assign(["a1:1"], "nope")).toThrow();
      categorizer.assign(["a1:1"], "notifications");
      categorizer.saveCategories(store.categories().filter((c) => c.id !== "notifications"));
      expect(store.classification("a1:1")).toBeUndefined();
    });
  });

  it("limits concurrent calls", async () => {
    let active = 0;
    let peak = 0;
    classify.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 50));
      active -= 1;
      return { categoryId: null, probability: 1 };
    });
    categorizer.apply(
      Array.from({ length: 12 }, (_, i) => msg({ id: `m${i}` })),
      "inbox",
    );
    await vi.advanceTimersByTimeAsync(2000);
    expect(classify).toHaveBeenCalledTimes(12);
    expect(peak).toBe(4);
  });

  it("testModel('sorting') reports a failing key as a readable error", async () => {
    const saved = categorizer.state().ai.model;
    classify.mockRejectedValueOnce(Object.assign(new Error("Invalid API key or token."), { statusCode: 401 }));
    await expect(categorizer.testModel("sorting", saved)).rejects.toThrow(/rejected the API key/);
    expect(categorizer.state().ai.lastError).toMatch(/rejected the API key/);
    classify.mockResolvedValueOnce({ categoryId: "verification-codes", probability: 0.9 });
    await expect(categorizer.testModel("sorting", saved)).resolves.toBeUndefined();
    expect(categorizer.state().ai.lastError).toBeNull();
  });

  it("testModel tries the model it is given, and a failing unsaved model does not mark sorting as failing", async () => {
    classify.mockRejectedValueOnce(new Error("Model not found"));
    await expect(categorizer.testModel("sorting", "other/model")).rejects.toThrow("Model not found");
    expect(classify.mock.calls.at(-1)?.[2]).toEqual({ model: "other/model" });
    expect(categorizer.state().ai.lastError).toBeNull();
  });

  it("testModel('features') checks the AI-enabled features model with the saved key", async () => {
    const checkCodeModel = vi.fn(async () => {});
    const withCheck = new Categorizer({ store, keys, classify, checkCodeModel, onUpdated: updated });
    await withCheck.testModel("features", "reflection/beam");
    expect(checkCodeModel).toHaveBeenCalledWith("vercel", key, "reflection/beam");

    checkCodeModel.mockRejectedValueOnce(Object.assign(new Error("denied"), { statusCode: 401 }));
    await expect(withCheck.testModel("features", "reflection/beam")).rejects.toThrow(/rejected the API key/);
    await expect(withCheck.testModel("features", "")).rejects.toThrow(/features are off/);
    expect(classify).not.toHaveBeenCalled();
  });

  it("testModel needs a key", async () => {
    key = undefined;
    await expect(categorizer.testModel("sorting", "typesafe-ai/jev")).rejects.toThrow(/No Vercel AI Gateway key/);
  });

  it("setting a key turns AI on and clearing it turns it off", () => {
    key = undefined;
    expect(categorizer.setKey("vercel", "vck_new_key").ai.configured).toBe(true);
    expect(categorizer.clearKey("vercel").ai.configured).toBe(false);
  });

  it("looks for the key of the provider that is chosen, and names it when it is missing", async () => {
    const byProvider: Partial<Record<AiProvider, string>> = { vercel: "vck_key" };
    const perProvider = {
      get: (provider: AiProvider) => byProvider[provider],
      set: (provider: AiProvider, value: string) => void (byProvider[provider] = value),
      clear: (provider: AiProvider) => void delete byProvider[provider],
      saved: () => ({ vercel: "vercel" in byProvider, openrouter: "openrouter" in byProvider, typesafe: "typesafe" in byProvider }),
    };
    let sorting: AiProvider = "openrouter";
    const routed = new Categorizer({ store, keys: perProvider, classify, sortProvider: () => sorting, onUpdated: updated });

    expect(routed.state().ai).toMatchObject({ sortProvider: "openrouter", configured: false, codeConfigured: true });
    await expect(routed.testModel("sorting", "typesafe/jev-1.13")).rejects.toThrow("No OpenRouter key is set.");
    routed.apply([msg({ id: "9" })], "inbox");
    await settle();
    expect(classify).not.toHaveBeenCalled(); // no key for the chosen provider: rules only

    expect(routed.setKey("openrouter", "sk-or-key").ai.configured).toBe(true);
    sorting = "vercel";
    expect(routed.sortProviderChanged().ai).toMatchObject({ sortProvider: "vercel", configured: true });
  });
});
