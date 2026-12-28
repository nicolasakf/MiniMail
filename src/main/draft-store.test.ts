import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_SAVED_DRAFTS, type SavedDraft } from "@shared/types";

import { defaultUiPrefs } from "@shared/prefs";

import type { Cipher } from "./category-store";
import { DraftStore } from "./draft-store";
import { savedSection, sectionAt, seedSection } from "./test-settings";
import { UiPrefsStore } from "./ui-prefs";

function fakeCipher(available = true): Cipher {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`sealed:${plain}`, "utf8").reverse(),
    decryptString(data) {
      const text = Buffer.from(data).reverse().toString("utf8");
      if (!text.startsWith("sealed:")) throw new Error("bad key");
      return text.slice("sealed:".length);
    },
  };
}

const draft = (id: string, savedAt = "2026-11-01T10:00:00.000Z", body = "Hello there"): SavedDraft => ({
  id,
  savedAt,
  mode: "new",
  accountId: "acc1",
  to: [{ name: "Ann", email: "ann@example.com" }],
  cc: [],
  bcc: [],
  pendingText: { to: "", cc: "", bcc: "" },
  subject: "Plans",
  body,
});

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-drafts-"));
  file = join(dir, "drafts.json");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("DraftStore", () => {
  it("is on disk the moment save returns, and a new instance (a relaunch) reads it back", () => {
    new DraftStore(file, fakeCipher()).save(draft("a"));
    expect(new DraftStore(file, fakeCipher()).list().map((d) => d.id)).toEqual(["a"]);
  });

  it("opens a forward saved before the original's HTML was kept, with the original still in its body", () => {
    const old = { ...draft("f", undefined, "FYI\n\n---------- Forwarded message ----------\nHi"), mode: "forward" as const };
    const data = fakeCipher().encryptString(JSON.stringify([old])).toString("base64");
    writeFileSync(file, JSON.stringify({ version: 1, data }));
    expect(new DraftStore(file, fakeCipher()).list()).toEqual([old]);
  });

  it("keeps version 1 attachments without inventing their origin, and keeps new origin records on disk", () => {
    const fileAttachment = { filename: "plans.txt", contentType: "text/plain", contentBase64: "YQ==" };
    const old = { ...draft("old"), attachments: [fileAttachment] };
    const data = fakeCipher().encryptString(JSON.stringify([old])).toString("base64");
    writeFileSync(file, JSON.stringify({ version: 1, data }));
    const store = new DraftStore(file, fakeCipher());
    expect(store.list()).toEqual([old]);
    store.save({ ...draft("new"), attachments: [{ ...fileAttachment, addedViaCli: true }] });
    expect(JSON.parse(readFileSync(file, "utf8")).version).toBe(2);
    expect(new DraftStore(file, fakeCipher()).list().find(({ id }) => id === "new")?.attachments?.[0]?.addedViaCli).toBe(true);
  });

  it("refuses a stale update or deletion of an existing draft", () => {
    const store = new DraftStore(file, fakeCipher());
    const previous = draft("a");
    const current = draft("a", "2026-11-02T10:00:00.000Z", "Newer text");
    store.save(previous);
    store.save(current, previous.savedAt);
    expect(() => store.save(previous, previous.savedAt)).toThrow("changed");
    expect(() => store.remove("a", previous.savedAt)).toThrow("changed");
    expect(store.list()).toEqual([current]);
  });

  it("keeps a draft and its server copy from being sent at the same time", async () => {
    const store = new DraftStore(file, fakeCipher());
    let finish!: () => void;
    const first = store.duringDelivery("draft-1", "a|drafts|9", () => new Promise<void>((resolve) => { finish = resolve; }));
    await expect(store.duringDelivery("draft-2", "a|drafts|9", async () => undefined)).rejects.toThrow("already being sent");
    finish();
    await first;
    await expect(store.duringDelivery("draft-2", "a|drafts|9", async () => undefined)).resolves.toBeUndefined();
  });

  it("keeps a forwarded original across a relaunch", () => {
    const forwarded = { header: "Forwarded", html: "<table></table>", text: "orig", from: { name: "", email: "sam@x.com" } };
    new DraftStore(file, fakeCipher()).save({ ...draft("g"), mode: "forward", forwarded });
    expect(new DraftStore(file, fakeCipher()).list()[0]?.forwarded).toEqual(forwarded);
  });

  it("keeps the text encrypted at rest", () => {
    new DraftStore(file, fakeCipher()).save(draft("a", undefined, "secret plans"));
    expect(readFileSync(file, "utf8")).not.toContain("secret plans");
  });

  it("restores formatted bodies and attachments when the app reopens", () => {
    const rich = {
      ...draft("rich"),
      bodyHtml: "<p><strong>Hello there</strong></p>",
      attachments: [{ filename: "hello.txt", contentType: "text/plain", contentBase64: "aGVsbG8=" }],
    };
    new DraftStore(file, fakeCipher()).save(rich);
    expect(new DraftStore(file, fakeCipher()).list()).toEqual([rich]);
  });

  it("replaces a draft with the same id and lists the newest first", () => {
    const store = new DraftStore(file, fakeCipher());
    store.save(draft("a", "2026-11-01T10:00:00.000Z"));
    store.save(draft("b", "2026-11-02T10:00:00.000Z"));
    const list = store.save(draft("a", "2026-11-03T10:00:00.000Z", "edited"));
    expect(list.map((d) => d.id)).toEqual(["a", "b"]);
    expect(list[0].body).toBe("edited");
  });

  it("removes a draft and persists the removal", () => {
    const store = new DraftStore(file, fakeCipher());
    store.save(draft("a"));
    store.remove("a");
    expect(new DraftStore(file, fakeCipher()).list()).toEqual([]);
  });

  it("keeps only the newest drafts past the limit", () => {
    const store = new DraftStore(file, fakeCipher());
    for (let i = 0; i < MAX_SAVED_DRAFTS + 3; i += 1) {
      store.save(draft(`d${i}`, new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString()));
    }
    const list = store.list();
    expect(list).toHaveLength(MAX_SAVED_DRAFTS);
    expect(list[0].id).toBe(`d${MAX_SAVED_DRAFTS + 2}`);
  });

  it("fails loudly, and writes nothing, when encryption is unavailable", () => {
    const store = new DraftStore(file, fakeCipher(false));
    expect(() => store.save(draft("a"))).toThrow(/cannot be saved/);
    expect(store.list()).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  it("does not touch an existing file while encryption is unavailable", () => {
    new DraftStore(file, fakeCipher()).save(draft("a"));
    const before = readFileSync(file, "utf8");
    const locked = new DraftStore(file, fakeCipher(false));
    expect(locked.list()).toEqual([]);
    expect(() => locked.save(draft("b"))).toThrow();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("copies an unreadable file aside instead of losing it", () => {
    writeFileSync(file, "not json at all");
    expect(new DraftStore(file, fakeCipher()).list()).toEqual([]);
    expect(readFileSync(`${file}.unreadable`, "utf8")).toBe("not json at all");
  });

  it("drops one damaged draft but keeps the others", () => {
    const cipher = fakeCipher();
    const data = cipher.encryptString(JSON.stringify([draft("good"), { id: "bad" }])).toString("base64");
    writeFileSync(file, JSON.stringify({ version: 1, data }));
    expect(new DraftStore(file, cipher).list().map((d) => d.id)).toEqual(["good"]);
  });
});

describe("UiPrefsStore", () => {
  const path = () => join(dir, "settings.json");

  it("starts with Smart, no unread filter and only the inbox shown", () => {
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get()).toEqual(defaultUiPrefs());
  });

  it("remembers the view tab and the filters across launches, each change on its own", () => {
    const store = new UiPrefsStore(sectionAt(path(), "ui"));
    store.set({ view: "sender" });
    store.set({ unreadOnly: true });
    store.set({ shownFolders: ["inbox", "trash", "spam"] });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get()).toEqual({
      ...defaultUiPrefs(),
      view: "sender",
      unreadOnly: true,
      shownFolders: ["inbox", "trash", "spam"],
    });
  });

  it("remembers which drafts are pinned, and ignores a damaged list", () => {
    const store = new UiPrefsStore(sectionAt(path(), "ui"));
    store.set({ pinnedDrafts: ["acc|drafts|7", "local-draft:d1"] });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get().pinnedDrafts).toEqual(["acc|drafts|7", "local-draft:d1"]);
    seedSection(path(), "ui", { version: 1, view: "list", pinnedDrafts: "nope" });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get()).toMatchObject({ view: "list", pinnedDrafts: [] });
  });

  it("falls back to defaults for a broken file, and for a single bad value only", () => {
    seedSection(path(), "ui", "{broken");
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get().view).toBe("category");
    seedSection(path(), "ui", { version: 1, view: "nope", unreadOnly: true, shownFolders: ["spam"] });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get()).toEqual({ ...defaultUiPrefs(), unreadOnly: true, shownFolders: ["spam"], onboarded: true });
  });

  it("upgrades a version 1 file: the person used the app before, so the setup guide stays closed", () => {
    seedSection(path(), "ui", { version: 1, view: "sender", unreadOnly: true, shownFolders: ["inbox", "spam"], pinnedDrafts: ["local-draft:d1"] });
    const store = new UiPrefsStore(sectionAt(path(), "ui"));
    expect(store.get()).toEqual({
      ...defaultUiPrefs(),
      view: "sender",
      unreadOnly: true,
      shownFolders: ["inbox", "spam"],
      pinnedDrafts: ["local-draft:d1"],
      onboarded: true,
    });
    // The next write is in the new format and keeps the upgraded answer.
    store.set({ view: "list" });
    expect(savedSection(path(), "ui")).toMatchObject({ version: 3, view: "list", onboarded: true });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get().onboarded).toBe(true);
  });

  it("remembers whether the setup guide was started or finished", () => {
    const store = new UiPrefsStore(sectionAt(path(), "ui"));
    expect(store.get().onboarded).toBeNull();
    store.set({ onboarded: false });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get().onboarded).toBe(false);
    store.set({ onboarded: true });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get().onboarded).toBe(true);
    seedSection(path(), "ui", { version: 2, onboarded: "yes" });
    expect(new UiPrefsStore(sectionAt(path(), "ui")).get().onboarded).toBeNull();
  });
});

describe("earlier versions", () => {
  const later = (minute: number) => `2026-11-01T10:${String(minute).padStart(2, "0")}:00.000Z`;
  const files = [{ filename: "plan.pdf", contentType: "application/pdf", contentBase64: Buffer.from("the plan").toString("base64") }];
  const open = () => new DraftStore(file, fakeCipher());
  const bodies = (store: DraftStore) => store.versionsOf("a").map((version) => [version.id, version.reason, version.draft.body]);

  it("keeps the draft as it was before each CLI edit, files included, across a relaunch", () => {
    const store = open();
    store.save({ ...draft("a", later(0), "mine"), attachments: files });
    store.save({ ...draft("a", later(1), "agent one"), attachments: files }, later(0), "cli");
    store.save({ ...draft("a", later(2), "agent two"), attachments: files }, later(1), "cli");
    const reopened = open();
    expect(bodies(reopened)).toEqual([["v2", "before-cli", "agent one"], ["v1", "before-cli", "mine"]]);
    expect(reopened.versionsOf("a")[1]!.draft.attachments).toEqual(files);
    // The file is encrypted.
    expect(readFileSync(join(dir, "draft-versions.json"), "utf8")).not.toContain("agent one");
  });

  it("lists the state before the latest CLI edit first, even when it was kept before", () => {
    const store = open();
    store.save(draft("a", later(0), "mine"));
    store.save(draft("a", later(1), "agent"), later(0), "cli");
    store.restore("a", "v1");
    store.save(draft("a", new Date(Date.parse(store.list()[0]!.savedAt) + 1).toISOString(), "agent two"), undefined, "cli");
    expect(bodies(store)).toEqual([["v1", "before-cli", "mine"], ["v2", "before-restore", "agent"]]);
  });

  it("keeps none for what the person saves, until they save over what the CLI wrote", () => {
    const store = open();
    store.save(draft("a", later(0), "mine"));
    store.save(draft("a", later(1), "mine again"));
    expect(store.versionsOf("a")).toEqual([]);
    store.save(draft("a", later(2), "agent"), later(1), "cli");
    // A composer opened before the edit saves its own text over it.
    store.save(draft("a", later(3), "mine, typed"));
    expect(bodies(store)).toEqual([["v2", "cli", "agent"], ["v1", "before-cli", "mine again"]]);
  });

  it("restores a version, keeping what was there, and back again without adding copies", () => {
    const store = open();
    store.save(draft("a", later(0), "mine"));
    store.save(draft("a", later(1), "agent"), later(0), "cli");
    const restored = store.restore("a", "v1");
    expect(restored.draft.body).toBe("mine");
    expect(restored.previous.body).toBe("agent");
    expect(bodies(store)).toEqual([["v2", "before-restore", "agent"]]);
    store.restore("a", "v2");
    expect(store.list()[0]!.body).toBe("agent");
    expect(bodies(store)).toEqual([["v1", "before-restore", "mine"]]);
    expect(() => store.restore("a", "v9")).toThrow("gone");
    expect(() => store.restore("a", "v1", later(0))).toThrow("changed meanwhile");
  });

  it("does not make a CLI edit when the draft as it was cannot be kept", () => {
    const store = open();
    store.save(draft("a", later(0), "mine"));
    writeFileSync(join(dir, "draft-versions.json"), JSON.stringify({ version: 99, data: "x" }));
    const newer = open();
    expect(() => newer.save(draft("a", later(1), "agent"), later(0), "cli")).toThrow();
    expect(newer.list()[0]!.body).toBe("mine");
    newer.save(draft("a", later(2), "typed"));
    expect(newer.list()[0]!.body).toBe("typed");
  });

  it("drops the versions of a draft that is gone at the next start, not before", () => {
    const store = open();
    for (const id of ["a", "b", "c"]) {
      store.save(draft(id, later(0), "mine"));
      store.save(draft(id, later(1), "agent"), later(0), "cli");
    }
    const [kept] = store.list().filter((item) => item.id === "a");
    store.remove("a");
    store.remove("b");
    // An Undo of the deletion finds them again.
    store.save(kept!);
    expect(store.versionsOf("a")).toHaveLength(1);
    // Not knowing what is scheduled, nothing is dropped.
    open().pruneVersions(null);
    open().pruneVersions(["b"]);
    const after = open();
    after.save(draft("b", later(1), "agent"));
    expect(after.versionsOf("b")).toHaveLength(1);
    after.remove("c");
    open().pruneVersions([]);
    const last = open();
    last.save(draft("c", later(1), "agent"));
    expect(last.versionsOf("c")).toEqual([]);
  });
});
