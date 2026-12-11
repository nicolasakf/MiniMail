import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LEGACY_DEFAULT_IDS, defaultCategories } from "@shared/categories";
import type { AiProvider } from "@shared/ai-providers";
import type { MessageSummary } from "@shared/types";

import { rangeStart, type SortJob } from "@shared/sort-range";

import { Categorizer, type StoredMail } from "./categorizer";
import type { EventJournal } from "./event-journal";
import { installJournal } from "./events";
import type { EventReport } from "@shared/events";
import { categoryListSchema, reclassifySchema } from "@shared/schemas";
import { BodyStore } from "./body-store";
import { AiKeyStore, CategoryStore, type Cipher } from "./category-store";
import { ClassificationTable } from "./classification-table";
import { makeSnippet } from "./providers/types";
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

describe("a text cut through an emoji", () => {
  const halves = /\p{Surrogate}/u;

  it("keeps no half of it in a list preview", () => {
    expect(makeSnippet("abc \u{1F642} more", 6)).toBe("abc …");
    expect(makeSnippet("abc \u{1F642}", 500)).toBe("abc \u{1F642}");
  });

  it("sends none to the sorting model, also from a preview saved with one", () => {
    const { state } = buildClassificationRequest(
      {
        from: { name: "PyData \ud83d", email: "info@meetup.com" },
        subject: "Join us \ude42",
        preview: "Love for you to join us! \ud83d…",
        signal: "newsletter",
      },
      defaultCategories(),
    );
    expect(state.email).toEqual({
      from: { name: "PyData ", address: "info@meetup.com" },
      subject: "Join us ",
      preview: "Love for you to join us! …",
    });

    const cut = buildClassificationRequest(
      { from: { name: "Sam", email: "sam@example.com" }, subject: "Hello", preview: `${"a".repeat(999)}\u{1F642}`, signal: "person" },
      defaultCategories(),
    );
    expect(cut.state.email.preview).not.toMatch(halves);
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
    const database = new BodyStore(join(dir, "mail.sqlite"), fakeCipher);
    const table = () => new ClassificationTable(database.database(), fakeCipher);
    const first = new CategoryStore(path, table());
    expect(first.categories().map((c) => c.name)).toContain("Verification codes");

    first.setCategories([{ id: "x", name: " Receipts ", criteria: " Purchase receipts. ", hue: 40 }]);
    first.setClassification("a1:t1", { categoryId: "x", probability: 0.9, at: 1 });

    const second = new CategoryStore(path, table());
    expect(second.categories()).toEqual([{ id: "x", name: "Receipts", criteria: "Purchase receipts.", hue: 40 }]);
    expect(second.classification("a1:t1")).toEqual({ categoryId: "x", probability: 0.9, at: 1 });
    database.close();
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

  it("sorts nothing while the first sort is held, and sorts once it is started", async () => {
    let held = true;
    categorizer = new Categorizer({ store, keys, classify, sortingHeld: () => held, onUpdated: updated });
    const [waiting] = categorizer.apply([msg({ id: "1", signal: "newsletter" })], "inbox");
    await settle();
    expect(waiting.categoryId).toBe("newsletters"); // the header-based guess, as without a key
    expect(waiting.sorting).toBeUndefined();
    expect(categorizer.state().ai.held).toBe(true);
    expect(classify).not.toHaveBeenCalled();

    held = false;
    updated.mockClear();
    expect(categorizer.sortingHeldChanged().ai.held).toBe(false);
    await settle();
    expect(updated).toHaveBeenCalled(); // the page lists again, which queues the mail
    categorizer.apply([msg({ id: "1", signal: "newsletter" })], "inbox");
    await settle();
    expect(classify).toHaveBeenCalledTimes(1);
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

  it("accepts an IPC snapshot of the defaults and refuses to overwrite a subsequent edit", () => {
    const expected = categoryListSchema.parse(store.categories());
    const edited = [{ ...expected[0]!, name: "Meetings" }, ...expected.slice(1)];
    categorizer.saveCategories(edited, { expected });
    expect(() => categorizer.saveCategories(expected, { expected })).toThrow("changed meanwhile");
    expect(store.categories()[0]?.name).toBe("Meetings");
    expect(classify).not.toHaveBeenCalled();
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

  describe("merging conversations", () => {
    it("copies a hand-picked category to the main conversation when it has none of its own, and puts back what it replaced", () => {
      categorizer.assign(["a1:t2"], "notifications");
      store.setClassification("a1:t1", { categoryId: "ads", probability: 0.8, at: 5 });

      const adopted = categorizer.adoptHandPicked("a1:t1", ["a1:t2"]);

      expect(adopted).toEqual({ key: "a1:t1", categoryId: "notifications", previous: { categoryId: "ads", probability: 0.8, at: 5 } });
      expect(store.classification("a1:t1")).toMatchObject({ categoryId: "notifications", manual: true });
      // The conversation that joined keeps its own answer, so splitting gives it back.
      expect(store.classification("a1:t2")).toMatchObject({ categoryId: "notifications", manual: true });

      categorizer.releaseAdopted(adopted!);
      expect(store.classification("a1:t1")).toEqual({ categoryId: "ads", probability: 0.8, at: 5 });
    });

    it("forgets the copied answer again when the main conversation had none", () => {
      categorizer.assign(["a1:t2"], null);
      const adopted = categorizer.adoptHandPicked("a1:t1", ["a1:t2"]);
      expect(store.classification("a1:t1")).toMatchObject({ categoryId: null, manual: true });

      categorizer.releaseAdopted(adopted!);
      expect(store.classification("a1:t1")).toBeUndefined();
    });

    it("leaves a main conversation filed by hand alone, and copies nothing the classifier chose", () => {
      categorizer.assign(["a1:t1"], "ads");
      categorizer.assign(["a1:t2"], "notifications");
      expect(categorizer.adoptHandPicked("a1:t1", ["a1:t2"])).toBeNull();
      expect(store.classification("a1:t1")).toMatchObject({ categoryId: "ads" });

      store.setClassification("a1:t3", { categoryId: "ads", probability: 0.9, at: 1 });
      expect(categorizer.adoptHandPicked("a1:t4", ["a1:t3"])).toBeNull();
      expect(store.classification("a1:t4")).toBeUndefined();
    });

    it("takes nothing back once the person filed the merged conversation somewhere else", () => {
      categorizer.assign(["a1:t2"], "notifications");
      const adopted = categorizer.adoptHandPicked("a1:t1", ["a1:t2"]);
      categorizer.assign(["a1:t1"], "ads");

      categorizer.releaseAdopted(adopted!);
      expect(store.classification("a1:t1")).toMatchObject({ categoryId: "ads", manual: true });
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

  describe("manual categories", () => {
    it("beats an answer that was still in flight", async () => {
      let release: (value: { categoryId: string; probability: number }) => void = () => undefined;
      classify.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
      categorizer.apply([msg({ id: "1" })], "inbox");
      categorizer.assign(["a1:1"], null);
      release({ categoryId: "newsletters", probability: 1 });
      await settle();
      expect(store.classification("a1:1")).toMatchObject({ categoryId: null, manual: true });
    });

    it("does not send hand-filed conversations in a sort", () => {
      categorizer.assign(["a1:1"], null);
      expect(categorizer.needsSorting("a1:1", Number.MAX_SAFE_INTEGER)).toBe(false);
      expect(categorizer.needsSorting("a1:2", Number.MAX_SAFE_INTEGER)).toBe(true);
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

describe("sorting stored mail", () => {
  let dir: string;
  let store: CategoryStore;
  let classify: ReturnType<typeof vi.fn<Classifier>>;
  let recorded: EventReport[];
  let rows: MessageSummary[];
  let complete: boolean;
  let online: boolean;
  let saved: SortJob | null;
  let refreshed: number;

  const keys = {
    get: () => "vck_test",
    set: () => undefined,
    clear: () => undefined,
    saved: () => ({ vercel: true, openrouter: false, typesafe: false }),
  };
  const mail: StoredMail = {
    refresh: async () => void (refreshed += 1),
    rows: async (accountId, folder, range) => {
      const found = rows
        .filter((row) => row.accountId === accountId && row.folder === folder)
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
      if (range.kind === "recent") return found.slice(0, range.count);
      return found.filter((row) => Date.parse(row.date) >= rangeStart(range));
    },
    withPreviews: async (ids) => rows.filter((row) => ids.includes(row.id)),
    complete: () => complete,
  };
  const make = (over: Partial<ConstructorParameters<typeof Categorizer>[0]> = {}) =>
    new Categorizer({
      store,
      keys,
      classify,
      mail,
      job: { get: () => saved, set: (job) => void (saved = job) },
      online: () => online,
      onUpdated: () => undefined,
      ...over,
    });
  const job = (over: Partial<SortJob> = {}): SortJob => ({
    range: { kind: "all" },
    folders: ["inbox"],
    accounts: ["a1"],
    redoBefore: null,
    ...over,
  });
  const day = (month: number, date: number) => new Date(2026, month, date, 12).toISOString();
  const sent = () => classify.mock.calls.map(([input]) => input.subject);
  const pass = (ms = 1_000) => vi.advanceTimersByTimeAsync(ms);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 9, 15));
    dir = mkdtempSync(join(tmpdir(), "minimail-"));
    store = new CategoryStore(join(dir, "categories.json"));
    classify = vi.fn<Classifier>(async () => ({ categoryId: "newsletters", probability: 0.95 }));
    rows = [
      msg({ id: "1", subject: "oldest", date: day(0, 1) }),
      msg({ id: "2", subject: "middle", date: day(5, 1) }),
      msg({ id: "3", subject: "newest", date: day(10, 1) }),
    ];
    complete = true;
    online = true;
    saved = null;
    refreshed = 0;
    recorded = [];
    installJournal({ record: (report: EventReport) => void recorded.push(report) } as unknown as EventJournal);
  });

  afterEach(() => {
    installJournal(null);
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it("sends every conversation without an answer, newest first, then ends", async () => {
    store.setClassification("a1:2", { categoryId: null, probability: 1, at: 1 });
    const categorizer = make();
    categorizer.startSort(job());
    expect(categorizer.state().ai.job).toEqual({ kind: "all" });
    await pass();
    expect(sent()).toEqual(["newest", "oldest"]);
    expect(refreshed).toBe(1);
    expect(saved).toBeNull();
    expect(categorizer.state().ai.job).toBeNull();
    expect(categorizer.state().ai.sorting).toMatchObject({ done: 2, total: 2, finished: true, error: null });
    // One line for the whole sort, not one per conversation.
    expect(recorded.filter((report) => report.area === "sorting").map((report) => report.title)).toEqual(["Sorted 2 stored conversations"]);
  });

  it("asks for only unsorted mail by keeping every answer, 'no category' included", async () => {
    expect(reclassifySchema.parse({ unsortedOnly: true })).toEqual({ unsortedOnly: true });
    store.setClassification("a1:1", { categoryId: "notifications", probability: 1, at: 1 });
    store.setClassification("a1:3", { categoryId: null, probability: 1, at: 1 });
    const categorizer = make();
    categorizer.startSort(job());
    await pass();
    expect(sent()).toEqual(["middle"]);
    expect(store.classification("a1:1")?.categoryId).toBe("notifications");
    expect(store.classification("a1:3")?.categoryId).toBeNull();
  });

  it("takes only the last messages asked for, or those since a date", async () => {
    const categorizer = make();
    categorizer.startSort(job({ range: { kind: "recent", count: 2 } }));
    await pass();
    expect(sent()).toEqual(["newest", "middle"]);
    classify.mockClear();
    categorizer.startSort(job({ range: { kind: "since", since: day(9, 1) }, redoBefore: Date.now() + 1 }));
    await pass();
    expect(sent()).toEqual(["newest"]);
  });

  it("keeps every old answer until a new one replaces it, and never redoes one chosen by hand", async () => {
    for (const id of ["1", "2", "3"]) store.setClassification(`a1:${id}`, { categoryId: "notifications", probability: 1, at: 1 });
    store.setClassification("a1:2", { categoryId: null, probability: 1, at: 1, manual: true });
    const categorizer = make();
    categorizer.startSort(job({ range: { kind: "recent", count: 1 }, redoBefore: Date.now() }));
    // Nothing is forgotten when the sort starts, in the range or out of it.
    expect(store.classification("a1:1")?.categoryId).toBe("notifications");
    expect(store.classification("a1:3")?.categoryId).toBe("notifications");
    await pass();
    expect(sent()).toEqual(["newest"]);
    expect(store.classification("a1:3")?.categoryId).toBe("newsletters");
    expect(store.classification("a1:1")?.categoryId).toBe("notifications");
    expect(store.classification("a1:2")).toMatchObject({ categoryId: null, manual: true });
  });

  it("waits for older mail still downloading", async () => {
    complete = false;
    const categorizer = make();
    categorizer.startSort(job());
    await pass();
    expect(saved).not.toBeNull();
    rows.push(msg({ id: "0", subject: "ancient", date: day(0, 1) }));
    complete = true;
    categorizer.resume(true);
    await pass();
    expect(sent()).toEqual(["newest", "middle", "oldest", "ancient"]);
    expect(saved).toBeNull();
    expect(categorizer.state().ai.sorting).toMatchObject({ done: 4, total: 4, finished: true });
  });

  it("carries on after a restart without sending anything twice", async () => {
    complete = false;
    const first = make();
    first.startSort(job({ redoBefore: Date.now() }));
    await pass();
    expect(classify).toHaveBeenCalledTimes(3);
    classify.mockClear();
    complete = true;
    make().resume();
    await pass();
    expect(classify).not.toHaveBeenCalled();
    expect(saved).toBeNull();
  });

  it("sends nothing more once stopped", async () => {
    let release: () => void = () => undefined;
    classify.mockImplementation(() => new Promise((resolve) => (release = () => resolve({ categoryId: "ads", probability: 1 }))));
    rows = Array.from({ length: 12 }, (_, index) => msg({ id: `${index}`, date: day(0, index + 1) }));
    const categorizer = make();
    categorizer.startSort(job());
    await pass();
    expect(categorizer.stopSort()).toBe(true);
    release();
    await pass(120_000);
    expect(classify).toHaveBeenCalledTimes(4);
    expect(saved).toBeNull();
    expect(categorizer.stopSort()).toBe(false);
  });

  it("waits while there is no network or the computer sleeps", async () => {
    online = false;
    const categorizer = make();
    categorizer.startSort(job());
    await pass();
    expect(classify).not.toHaveBeenCalled();
    online = true;
    await pass(61_000);
    expect(classify).toHaveBeenCalledTimes(3);
  });

  it("never sends mail without its preview, and sorts it once the preview comes", async () => {
    rows = [msg({ id: "1", subject: "no preview", snippet: "", partial: true, date: day(0, 1) }), msg({ id: "2", subject: "ready", date: day(1, 1) })];
    const categorizer = make();
    categorizer.startSort(job());
    await pass();
    expect(sent()).toEqual(["ready"]);
    expect(saved).not.toBeNull();

    rows[0] = msg({ id: "1", subject: "no preview", date: day(0, 1) });
    categorizer.resume(true);
    await pass();
    expect(sent()).toEqual(["ready", "no preview"]);
    expect(saved).toBeNull();
  });

  it("ends the sort without a message whose preview was given up on", async () => {
    rows = [msg({ id: "1", subject: "no preview", snippet: "", partial: true, date: day(0, 1) }), msg({ id: "2", subject: "ready", date: day(1, 1) })];
    const retryPreviews = vi.fn();
    const categorizer = make({ mail: { ...mail, givenUp: (id) => id === rows[0]?.id, retryPreviews } });
    categorizer.startSort(job());
    await pass();
    expect(retryPreviews).toHaveBeenCalledTimes(1);
    expect(sent()).toEqual(["ready"]);
    expect(saved).toBeNull();
  });

  it("does not queue newly listed mail that has no preview yet", async () => {
    make().apply([msg({ id: "1", subject: "no preview", snippet: "", partial: true }), msg({ id: "2", subject: "ready" })], "inbox");
    await pass();
    expect(sent()).toEqual(["ready"]);
  });

  it("does not let one conversation that keeps failing hold up the others", async () => {
    classify.mockImplementation(async (input) => {
      if (input.subject === "newest") throw new Error("the model rejects this text");
      return { categoryId: "ads", probability: 1 };
    });
    rows = Array.from({ length: 9 }, (_, index) => msg({ id: `${index}`, subject: index === 8 ? "newest" : `mail ${index}`, date: day(0, index + 1) }));
    const categorizer = make();
    categorizer.startSort(job());
    for (let round = 0; round < 20; round += 1) await pass(11 * 60_000);
    expect(rows.slice(0, 8).every((row) => store.classification(`a1:${row.id}`)?.categoryId === "ads")).toBe(true);
    expect(store.classification("a1:8")).toBeUndefined();
  });

  it("sorts newly listed mail only as far back as the setup guide's choice", async () => {
    const listed = [
      msg({ id: "1", subject: "a1 old", date: day(0, 1) }),
      msg({ id: "2", subject: "a1 new", date: day(10, 1) }),
      msg({ id: "3", subject: "a2 old", accountId: "a2", date: day(1, 1) }),
    ];
    make({ sortBound: () => ({ kind: "recent", count: 1 }) }).apply(listed, "inbox");
    await pass();
    // The newest of each account.
    expect(sent()).toEqual(["a1 new", "a2 old"]);
    classify.mockClear();
    store.clearClassifications();
    make({ sortBound: () => ({ kind: "since", since: day(9, 1) }) }).apply(listed, "inbox");
    await pass();
    expect(sent()).toEqual(["a1 new"]);
  });
});
