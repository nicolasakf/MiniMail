import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { extensionManifest, tabPermissions, type ExtensionGrants } from "@shared/extensions";
import type { MessageSummary } from "@shared/types";
import type { AttachmentFile, StoredBody } from "../providers/types";
import { BodyStore } from "../body-store";
import { TabAI } from "./ai";
import { TabAttachments } from "./attachments";
import { TabEstimator } from "./estimate";
import type { infer } from "./inference";
import { Mention } from "../mention";
import { evaluate } from "./evaluate";
import { checkGrants, ExtensionHost } from "./host";
import { starter, type TabMessage } from "./starter";
import { decodeTab, TabStore } from "./store";

const databases: BodyStore[] = [];
const roots: string[] = [];
const hosts: ExtensionHost[] = [];
afterEach(async () => {
  for (const host of hosts.splice(0)) host.stop();
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const noGrants: ExtensionGrants = {
  ai: [], readBody: false, downloadBody: false, readAttachments: false,
  background: false, schedule: false, notifications: false, actions: [], backgroundActions: [],
};
/** After any tab's install, and the same for every message, so lists keep the order they were made in. */
const RECEIVED = new Date(Date.now() + 60 * 60_000).toISOString();

function message(id: string, patch: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id, accountId: "test", threadId: "t", folder: "inbox", subject: "Personal invoice", snippet: "https://example.com/private",
    date: RECEIVED, from: { name: "Alice", email: "alice@example.com" }, to: [],
    unread: true, pinned: false, answered: false, hasAttachments: false, categoryId: null, signal: "person", ...patch,
  };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "minimail-tabs-"));
  roots.push(root);
  const cipher = {
    isEncryptionAvailable: () => true, encryptString: (s: string) => Buffer.from(s).reverse(), decryptString: (b: Buffer) => Buffer.from(b).reverse().toString(),
  };
  const store = new TabStore(root, cipher);
  const db = new BodyStore(join(root, "mail.sqlite"), cipher);
  databases.push(db);
  const ready = vi.fn(() => true);
  const settings = {
    sortProvider: () => "vercel" as const, sortModel: () => "typesafe-ai/jev",
    codeProvider: () => "openrouter" as const, codeModel: vi.fn(() => "chat"),
  };
  const call = vi.fn<typeof infer>(async () => ({ amount: 23 }));
  const ai = new TabAI({
    db: db.database(), cipher, settings, keys: { get: () => "unit-test-key" }, ready, call,
    accountExists: () => true, refresh: vi.fn(), batchNotifyMs: 0, backoffMs: [0],
  });
  const fetchAttachment = vi.fn(async (_messageId: string, _attachmentId: string): Promise<AttachmentFile> => ({
    filename: "invoice.pdf", contentType: "application/pdf", data: Buffer.from(""),
  }));
  const attachments = new TabAttachments({
    db: db.database(), cipher, fetch: fetchAttachment, ready, onSaved: vi.fn(),
  });
  let currentNow = new Date(2026, 11, 12, 10, 0, 0);
  const messages: MessageSummary[] = [];
  const open = vi.fn(async (_url: string) => {});
  const backend = {
    page: vi.fn(async (_request: unknown) => ({ outcome: "applied" as const, count: 1 })),
    categories: () => [], olderMail: () => ({ enabled: true, downloading: false }), openConversation: vi.fn(), notify: vi.fn(),
  };
  const deps = {
    store, ai, attachments, mention: new Mention({ installed: () => true, open }), backend,
    accounts: () => [{ id: "test", email: "me@example.com", alias: "Personal" }],
    read: vi.fn(async () => ({ messages, scope: { stored: messages.length, oldest: null } })),
    savedBody: vi.fn((_row: MessageSummary): StoredBody | undefined => undefined),
    knownCode: vi.fn((_id: string) => false), fetchText: vi.fn(async (_ids: string[]) => {}),
    run: evaluate, ready, changed: vi.fn(), now: () => currentNow, scheduleIntervalMs: 60_000_000,
  };
  const fresh = () => {
    const instance = new ExtensionHost(deps);
    hosts.push(instance);
    return instance;
  };
  const host = fresh();
  const id = (await host.handle({ kind: "start", app: "codex" })).selected!;
  const folder = join(root, "drafts", id);
  const install = async (grants = noGrants) => {
    const { view } = await host.handle({ kind: "preview", id });
    return host.handle({ kind: "install", id, revision: view!.revision, grants });
  };
  const script = (source: string) => writeFile(join(folder, "tab.js"), source);
  const manifest = (extra: object) => writeFile(join(folder, "manifest.json"), JSON.stringify({ ...starter, ...extra }));
  const setNow = (date: Date) => { currentNow = date; };
  return { host, deps, db, settings, call, fetchAttachment, attachments, backend, open, messages, id, folder, root, install, fresh, script, manifest, setNow };
}

describe("sidebar tab lifecycle", () => {
  it("hands off a draft with examples and previews it without reading mail", async () => {
    const { host, deps, open, id, folder } = await setup();
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.protocol).toBe("codex:");
    expect(url.searchParams.get("prompt")).toContain(folder);
    expect(await readFile(join(folder, "SDK.md"), "utf8")).toContain("onArrival");
    expect((await host.handle({ kind: "preview", id })).view?.html).toContain("Juniper Rail");
    expect((await host.handle({ kind: "preview", id, event: "order" })).view?.html).toContain("Oldest first");
    expect(deps.read).not.toHaveBeenCalled();
    await expect(host.handle({ kind: "render", id })).rejects.toThrow("could not be displayed");
  });

  it("distinguishes a saved draft folder from an unapplied revision across restarts and approval", async () => {
    const { host, install, id, fresh, script, manifest, deps } = await setup();
    await install();
    const installed = (await host.handle({ kind: "render", id })).view!;
    const check = async (app: ExtensionHost) => (await app.handle({ kind: "list", checkDrafts: true })).tabs[0];
    expect((await check(host)).draft).toBe(true);
    expect((await check(host)).draftStatus).toBeUndefined();
    const run = vi.spyOn(deps, "run");
    await script('function render(){return {html:"Updated"}}');
    expect((await check(host)).draftStatus).toBe("changed");
    expect(run).not.toHaveBeenCalled();
    const restarted = fresh();
    const live = await restarted.handle({ kind: "render", id });
    expect(live.tabs[0].draftStatus).toBe("changed");
    expect(live.view!.revision).toBe(installed.revision);
    const preview = await restarted.handle({ kind: "preview", id });
    expect(preview.tabs[0].draftStatus).toBe("changed");
    expect(preview.view!.html).toBe("Updated");
    const applied = await restarted.handle({ kind: "install", id, revision: preview.view!.revision, grants: noGrants });
    expect(applied.tabs[0].draftStatus).toBeUndefined();
    expect((await restarted.handle({ kind: "render", id })).view!.revision).toBe(preview.view!.revision);
    expect((await check(fresh())).draftStatus).toBeUndefined();
    await manifest({ name: "Changed title" });
    expect((await restarted.handle({ kind: "render", id, retry: true })).tabs[0].draftStatus).toBe("changed");
    await manifest({});
    expect((await check(restarted)).draftStatus).toBeUndefined();
  });

  it("keeps a broken draft separate from the approved tab and detects repair", async () => {
    const { host, install, id, folder, manifest } = await setup();
    await install();
    await writeFile(join(folder, "manifest.json"), "{");
    const live = await host.handle({ kind: "render", id });
    expect(live.tabs[0].draftStatus).toBe("unreadable");
    expect(live.view!.html).toContain("Newest first");
    await manifest({ exchangeRates: true });
    expect((await host.handle({ kind: "preview", id })).tabs[0].draftStatus).toBe("changed");
  });

  it("selects only requested and available permissions, and can clear the whole selection", async () => {
    const { host, manifest, id, call, backend } = await setup();
    await manifest({
      readBody: true, readAttachments: true, downloadBody: true, background: true, schedule: "daily",
      notifications: true, actions: ["pin", "archive", "pin"], backgroundActions: ["markRead"],
      ai: [
        { id: "classify", kind: "choice", instructions: "Classify", criteria: { yes: "Relevant" } },
        { id: "read", kind: "text", instructions: "Read", input: "body+attachments" },
      ],
    });
    const view = (await host.handle({ kind: "preview", id })).view!;
    const all = tabPermissions(view, true);
    expect(all).toEqual({
      readBody: true, readAttachments: true, downloadBody: true, background: true, schedule: true,
      notifications: true, actions: ["pin", "archive"], backgroundActions: ["markRead"],
      ai: [
        { id: "classify", provider: "vercel", model: "typesafe-ai/jev", mode: "all" },
        { id: "read", provider: "openrouter", model: "chat", mode: "all" },
      ],
    });
    expect(() => checkGrants(view.manifest, all)).not.toThrow();
    expect(tabPermissions({ ...view, routes: [{ ...view.routes[0], available: false }, view.routes[1]] }, true).ai)
      .toEqual([all.ai[1]]);
    expect(tabPermissions({ manifest: starter, routes: view.routes }, true)).toEqual(noGrants);
    expect(tabPermissions(view, false)).toEqual(noGrants);
    expect(view.grants).toEqual(noGrants);
    expect(call).not.toHaveBeenCalled();
    expect(backend.page).not.toHaveBeenCalled();
    expect((await host.handle({ kind: "list" })).tabs[0].installed).toBe(false);
  });

  it("rejects replaced drafts and symlinks, leaving the approved version live across restarts", async () => {
    const { host, install, script, folder, fresh, id } = await setup();
    await install();
    const preview = (await host.handle({ kind: "preview", id })).view!;
    await script('function render(){return {html:"unapproved"}}');
    await expect(host.handle({ kind: "install", id, revision: preview.revision, grants: noGrants })).rejects.toThrow("changed");
    await unlink(join(folder, "tab.js"));
    await symlink(join(folder, "SDK.md"), join(folder, "tab.js"));
    await expect(host.handle({ kind: "preview", id })).rejects.toThrow();
    expect((await fresh().handle({ kind: "render", id })).view?.html).toContain("Newest first");
  });

  it("keeps private state across an upgrade, disables reads immediately and removes the tab", async () => {
    const { host, install, id, fresh, script } = await setup();
    await install();
    await host.handle({ kind: "render", id, event: "order" });
    await script('function render({state}) {return {html: String(state.oldestFirst)}}');
    await install();
    const restarted = fresh();
    expect((await restarted.handle({ kind: "render", id })).view?.html).toBe("true");
    await restarted.handle({ kind: "disable", id });
    await expect(restarted.handle({ kind: "render", id })).rejects.toThrow("could not be displayed");
    await restarted.handle({ kind: "remove", id });
    expect((await fresh().handle({ kind: "list" })).tabs).toEqual([]);
  });

  it("leaves a newer installed file untouched, even if there is an editable draft beside it", async () => {
    const { root, id, fresh } = await setup();
    const path = join(root, id + ".json");
    const future = JSON.stringify({ version: 2, encrypted: "future" });
    await writeFile(path, future);
    const restarted = fresh();
    expect((await restarted.handle({ kind: "list" })).tabs).toEqual([]);
    await expect(restarted.handle({ kind: "preview", id })).rejects.toThrow("no longer exists");
    expect(await readFile(path, "utf8")).toBe(future);
  });

  it("refuses a newer file format and unknown SDK versions", () => {
    expect(() => decodeTab({ version: 5 })).toThrow("version 5");
    expect(extensionManifest.safeParse({ ...starter, apiVersion: 2 }).success).toBe(false);
    expect(extensionManifest.safeParse({ ...starter, actions: ["deleteForever"] }).success).toBe(false);
    expect(() => checkGrants(starter, { ...noGrants, background: true })).toThrow("permission");
  });
});

describe("tab code and authority", () => {
  it("exposes no browser or Node globals, screens sign-in messages and hides link paths", async () => {
    const { host, install, id, script, messages, backend } = await setup();
    messages.push(message("a"), message("b", { categoryId: "verification-codes" }));
    await script(`function render({messages}) { return {html: [typeof process,typeof require,typeof fetch,typeof window,typeof document,
      messages.length, messages[0].snippet].join(" ")} }`);
    await install();
    expect((await host.handle({ kind: "render", id })).view?.html).toBe("undefined undefined undefined undefined undefined 1 [link example.com]");
    await expect(host.handle({ kind: "open", id, message: "b" })).rejects.toThrow("no longer");
    await expect(host.handle({ kind: "act", id, message: "a", action: "trash" })).rejects.toThrow("cannot perform");
    expect(backend.page).not.toHaveBeenCalled();
    await host.handle({ kind: "open", id, message: "a" });
    expect(backend.openConversation).toHaveBeenCalledWith(expect.objectContaining({ messageId: "a", tab: expect.any(String) }));
  });

  it("checks the current result set again when a mail button is clicked", async () => {
    const { host, manifest, id, messages, install, backend } = await setup();
    await manifest({ actions: ["archive"] });
    await install({ ...noGrants, actions: ["archive"] });
    messages.push(message("m"));
    await host.handle({ kind: "act", action: "archive", id, message: "m" });
    messages.pop();
    await expect(host.handle({ kind: "act", action: "archive", id, message: "m" })).rejects.toThrow("no longer");
    expect(backend.page).toHaveBeenCalledOnce();
  });

  it("dispatches only explicitly granted automatic changes, once, including after a restart", async () => {
    const { host, install, id, manifest, messages, script, backend, fresh, deps } = await setup();
    const grants: ExtensionGrants = { ...noGrants, background: true, notifications: true, backgroundActions: ["pin"] };
    await manifest({ ...grants, backgroundActions: ["pin", "trash"] });
    await script(`function render({messages}) {return {html:"hello",badge:messages.length}}
      function onArrival({messages}) {
        return {notification:"New mail",changes:messages.flatMap(m=>[{id:m.id,action:"pin"},{id:m.id,action:"trash"}])}
      }`);
    messages.push(message("already-here", { date: "2099-01-01T00:00:00Z" }));
    await install(grants);
    messages.push(message("new", { internetId: "<new@example.com>" }), message("old", { date: new Date(0).toISOString() }), message("code", { categoryId: "verification-codes" }));
    deps.ready.mockReturnValue(false);
    await host.background();
    expect(backend.page).not.toHaveBeenCalled();
    deps.ready.mockReturnValue(true);
    await host.background();
    const original = messages[1]!;
    messages[1] = { ...original, id: "back-after-undo" };
    await fresh().background();
    expect(backend.notify).toHaveBeenCalledOnce();
    expect(backend.page).toHaveBeenCalledOnce();
    expect(backend.page).toHaveBeenCalledWith({ kind: "mail", extension: "Reading list", action: "pin", rows: [original] });
    expect((await host.handle({ kind: "list" })).tabs[0].badge).toBe(3);
    await expect(host.handle({ kind: "act", id, action: "pin", message: "back-after-undo" })).rejects.toThrow("cannot perform");
  });
});

function receipt(text: string | null, html: string | null = null): StoredBody {
  return {
    text, html, messageId: null, cc: [], replyTo: null, references: [], invitation: null, inline: [],
    attachments: [{ filename: "private.pdf", id: "file", size: 10, contentType: "application/pdf" }],
  };
}

const textGrants = { ...noGrants, readBody: true, downloadBody: true };
const inspect = 'function render({messages,limits,coverage}) {return {html:JSON.stringify({messages,limits,coverage})}}';

describe("sidebar tab message text", () => {
  it("migrates an encrypted v1 tab without widening its approval or losing state", async () => {
    const { root, id, fresh } = await setup();
    const { readBody, downloadBody, ...oldManifest } = starter;
    const old = {
      version: 1, bundle: { manifest: oldManifest, source: inspect }, state: { currency: "BRL" },
      enabled: true, grants: { actions: ["pin"], background: false, notifications: false, backgroundActions: [] },
      since: 100, handled: ["already"],
    };
    old.bundle.manifest.actions = ["pin"];
    const encrypted = Buffer.from(JSON.stringify(old)).reverse().toString("base64");
    await writeFile(join(root, id + ".json"), JSON.stringify({ version: 1, encrypted }));
    const { view } = await fresh().handle({ kind: "render", id });
    expect(view!.grants).toEqual({ ...old.grants, ai: [], readBody: false, downloadBody: false, readAttachments: false, schedule: false });
    expect(decodeTab(old)).toMatchObject({ version: 4, state: old.state, since: 100, handled: old.handled });
  });

  it("refreshes old generated samples on Edit with… without changing authored files", async () => {
    const { host, id, folder, script } = await setup();
    const path = join(folder, "sample.json");
    const examples = JSON.parse(await readFile(path, "utf8")) as TabMessage[];
    const original = examples.slice(0, 3).map(({ body, ...row }) => row);
    await writeFile(path, JSON.stringify(original, null, 2));
    await script(inspect);
    await host.handle({ kind: "start", id, app: "claude" });
    expect(await readFile(path, "utf8")).toContain("$12.50");
    expect(await readFile(join(folder, "tab.js"), "utf8")).toBe(inspect);
    await writeFile(path, "[]");
    await host.handle({ kind: "start", id, app: "claude" });
    expect(await readFile(path, "utf8")).toBe("[]");
  });

  it("previews synthetic text only and refuses unrequested or dependent grants", async () => {
    const { host, id, deps, manifest, script, install, messages } = await setup();
    expect(extensionManifest.safeParse({ ...starter, downloadBody: true }).success).toBe(false);
    await expect(install(textGrants)).rejects.toThrow("permission");
    await manifest(textGrants);
    await script(inspect);
    await expect(install({ ...textGrants, readBody: false })).rejects.toThrow("permission");
    const { view } = await host.handle({ kind: "preview", id });
    expect(view!.html).toContain("$12.50");
    expect(deps.read).not.toHaveBeenCalled();
    await install();
    messages.push(message("m"));
    const result = await host.handle({ kind: "render", id });
    expect(JSON.parse(result.view!.html).messages[0]).not.toHaveProperty("body");
    expect(deps.savedBody).not.toHaveBeenCalled();
    expect(deps.fetchText).not.toHaveBeenCalled();
  });

  it("returns complete local plain text, withholds body-only codes, hides link paths and omits attachments", async () => {
    const { host, id, deps, manifest, script, install, messages } = await setup();
    await manifest(textGrants);
    await script(inspect);
    await install({ ...noGrants, readBody: true });
    messages.push(...["paid", "html", "secret", "known", "missing"].map((id) => message(id)));
    deps.knownCode.mockImplementation((id) => id === "known");
    deps.savedBody.mockImplementation(({ id }) => ({
      paid: receipt("x".repeat(5100) + " $129.99 https://example.org/token"),
      html: receipt(null, '<p>Monthly <b>$9</b></p><a href="https://example.org/private">View</a>'),
      secret: receipt("Your verification code is 823491."),
    })[id]);
    const { view } = await host.handle({ kind: "render", id });
    const data = JSON.parse(view!.html);
    expect(data.messages.map((m: TabMessage) => m.id)).toEqual(["paid", "html", "missing"]);
    expect(data.messages[0].body).toContain("$129.99 [link example.org]");
    expect(data.messages[1].body).toContain("$9");
    expect(data.messages[2].body).toBeNull();
    expect(data.coverage.missingBodies).toBe(1);
    expect(view!.html).not.toMatch(/private|token|823491|<b>/);
    expect(deps.fetchText).not.toHaveBeenCalled();
    await expect(host.handle({ kind: "open", id, message: "secret" })).rejects.toThrow("no longer");
    await install();
    expect((await host.handle({ kind: "render", id })).view?.html).not.toContain("$129.99");
  });

  it("downloads only missing, screened matches while open, suspends offline, and stops on leaving", async () => {
    const { host, id, deps, manifest, install, messages } = await setup();
    await manifest(textGrants);
    await install(textGrants);
    messages.push(message("cached"), message("code", { categoryId: "verification-codes" }),
      ...Array.from({ length: 20 }, (_, i) => message("m" + i)));
    deps.savedBody.mockImplementation(({ id }) => id === "cached" ? receipt("Paid") : undefined);
    deps.ready.mockReturnValue(false);
    await host.handle({ kind: "render", id });
    deps.ready.mockReturnValue(true);
    await host.background();
    expect(deps.fetchText).not.toHaveBeenCalled();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    deps.fetchText.mockReturnValueOnce(pending);
    await host.handle({ kind: "render", id });
    expect(deps.fetchText.mock.calls[0][0].every((key) => key.startsWith("m"))).toBe(true);
    await host.handle({ kind: "leave", id });
    release();
    await host.background();
    expect(deps.fetchText).toHaveBeenCalledOnce();
    await host.handle({ kind: "render", id });
    expect(deps.fetchText.mock.calls.slice(1).flatMap(([ids]) => ids)).toHaveLength(20);
    const count = deps.fetchText.mock.calls.length;
    await host.handle({ kind: "render", id });
    expect(deps.fetchText).toHaveBeenCalledTimes(count);
    await host.handle({ kind: "render", id, retry: true });
    expect(deps.fetchText.mock.calls.length).toBeGreaterThan(count);
  });

  it("waits for downloaded text before automatic actions and never replays on a body save", async () => {
    const { host, id, deps, manifest, install, messages, script, backend } = await setup();
    const grants: ExtensionGrants = { ...textGrants, background: true, backgroundActions: ["pin"] };
    await manifest(grants);
    await script(`function render(){return {html:"ok"}}
      function onArrival({messages}) {
        return {changes: messages.filter(m=>m.body.includes("Paid")).map(m=>({id:m.id,action:"pin"}))}
      }`);
    await install(grants);
    messages.push(message("receipt"), message("secret"));
    await host.background();
    expect(deps.fetchText).toHaveBeenCalledWith(["receipt", "secret"], expect.any(Function));
    expect(backend.page).not.toHaveBeenCalled();
    deps.savedBody.mockImplementation(({ id }) => receipt(id === "receipt" ? "Paid" : "Paid. Your verification code is 823491."));
    host.textSaved();
    await host.background();
    await host.background();
    expect(backend.page).toHaveBeenCalledOnce();
    expect(backend.page).toHaveBeenCalledWith(expect.objectContaining({ rows: [messages[0]] }));
    await host.handle({ kind: "disable", id });
    messages.push(message("another"));
    deps.savedBody.mockReturnValue(undefined);
    await host.background();
    expect(deps.fetchText).toHaveBeenCalledOnce();
  });
});

const bill = {
  kind: "extract", id: "bill", input: "body", instructions: "Read the price", fields: { amount: "number" },
  examples: { "sample-3": { amount: 12.5 } },
};
const manual = { id: "bill", mode: "manual" as const, model: "chat", provider: "openrouter" as const };
const approved = { ...noGrants, readBody: true, ai: [manual] };

describe("AI approval, billing and results", () => {
  it("keeps v2 and v3 tab grants when migrating to v4 without widening access", () => {
    const { ai, queries: _q, exclude: _e, readAttachments: _ra, ...manifest } = starter;
    const { ai: _ai, readAttachments: _gra, schedule: _gs, ...v2Grants } = textGrants;
    const tab = decodeTab({ version: 2, grants: v2Grants, enabled: true, since: 42, handled: [], state: { currency: "EUR" },
      bundle: { manifest: { ...manifest, readBody: true, downloadBody: true }, source: inspect } });
    expect(tab).toMatchObject({ version: 4, grants: textGrants, state: { currency: "EUR" }, bundle: { manifest: { ai: [] } } });
    const v3 = decodeTab({ version: 3, grants: { ...v2Grants, ai: [manual] }, enabled: true, since: 42, handled: [], state: {},
      bundle: { manifest: { ...manifest, readBody: true, downloadBody: true, ai: [bill] }, source: inspect } });
    expect(v3).toMatchObject({ version: 4, grants: { ...textGrants, ai: [manual], readAttachments: false, schedule: false } });
  });

  it("keeps preview synthetic, refuses escalation or a changed model, and makes no default calls", async () => {
    const { host, id, install, settings, manifest, script, call, messages, deps } = await setup();
    await expect(install(approved)).rejects.toThrow("permission");
    await manifest({ readBody: true, ai: [bill] });
    await script(inspect);
    const preview = (await host.handle({ kind: "preview", id })).view!;
    expect(preview.html).toContain("12.5");
    expect(preview.routes[0]).toMatchObject({ model: "chat", provider: "openrouter" });
    expect(deps.read).not.toHaveBeenCalled();
    await expect(install({ ...approved, readBody: false })).rejects.toThrow("permission");
    await expect(install({ ...approved, ai: [manual, manual] })).rejects.toThrow("permission");
    settings.codeModel.mockReturnValue("different");
    await expect(host.handle({ kind: "install", id, revision: preview.revision, grants: approved })).rejects.toThrow("AI settings changed");
    await install();
    messages.push(message("real"));
    const { view } = await host.handle({ kind: "render", id });
    expect(JSON.parse(view!.html).messages[0].ai.bill.status).toBe("off");
    expect(call).not.toHaveBeenCalled();
  });

  it("charges once for screened input, stores encrypted answers, and rejects spoofed clicks", async () => {
    const { host, fresh, id, install, manifest, script, call, messages, deps, db } = await setup();
    await manifest({ readBody: true, ai: [bill] });
    await script(inspect);
    await install(approved);
    messages.push(message("paid"), message("secret"));
    deps.savedBody.mockImplementation(({ id }) => receipt(id === "paid" ? "Paid $23 https://example.org/private" : "Your verification code is 123456"));
    const view = (await host.handle({ kind: "render", id })).view!;
    const click = { kind: "infer" as const, revision: view.revision, id, task: "bill", message: "paid" };
    for (const patch of [{ revision: "wrong" }, { task: "other" }, { message: "secret" }, { message: "missing" }]) {
      await expect(host.handle({ ...click, ...patch })).rejects.toThrow();
    }
    expect(call).not.toHaveBeenCalled();
    await host.handle(click);
    await host.handle(click);
    const input = call.mock.calls[0][2];
    expect(input.text).toBe("Paid $23 [link example.org]");
    expect(Object.keys(input).sort()).toEqual(["date", "from", "subject", "text"]);
    const restarted = fresh();
    const answer = (await restarted.handle({ kind: "render", id })).view!;
    expect(JSON.parse(answer.html).messages[0].ai.bill).toEqual({ status: "ready", value: { amount: 23 } });
    expect(JSON.stringify(answer)).not.toContain("unit-test-key");
    await restarted.handle(click);
    expect(call).toHaveBeenCalledOnce();
    const sql = db.database()!;
    const row = sql.prepare("SELECT data FROM tab_answers").get() as { data: Uint8Array };
    expect(Buffer.from(row.data).toString()).not.toContain("amount");
    await restarted.handle({ kind: "remove", id });
    expect(sql.prepare("SELECT count(*) AS n FROM tab_answers").get()).toEqual({ n: 0 });
  });

  it("waits for the automatic answer before an allowed action and keeps history out of new-only approval", async () => {
    const { host, id, install, manifest, script, call, messages, deps, backend } = await setup();
    await manifest({ readBody: true, ai: [bill], background: true, backgroundActions: ["pin"] });
    await script(`function render({messages}) { return {html:JSON.stringify(messages)} }
      function onArrival({messages}) {return {changes:messages.filter(m=>m.ai.bill.value.amount===23).map(m=>({id:m.id,action:"pin"}))}}`);
    messages.push(message("old", { date: new Date(0).toISOString() }), message("future", { date: "2099-01-01" }));
    await install({ ...approved, ai: [{ ...manual, mode: "new" }], background: true, backgroundActions: ["pin"] });
    deps.savedBody.mockReturnValue(receipt("Paid"));
    const { view } = await host.handle({ kind: "render", id });
    await expect(host.handle({ kind: "infer", id, revision: view!.revision, task: "bill", message: "old" })).rejects.toThrow();
    await host.handle({ kind: "leave", id });
    messages.push(message("new"));
    deps.ready.mockReturnValue(false);
    await host.background();
    expect(call).not.toHaveBeenCalled();
    deps.ready.mockReturnValue(true);
    await host.background();
    expect(backend.page).not.toHaveBeenCalled();
    await host.background();
    await host.background();
    expect(call).toHaveBeenCalledOnce();
    expect(backend.page).toHaveBeenCalledOnce();
    expect(backend.page).toHaveBeenCalledWith(expect.objectContaining({ rows: [messages[2]] }));
  });

  it("never retries failures on refresh or restart and halts when the configured model changes", async () => {
    const { host, id, install, manifest, script, call, messages, deps, fresh, settings } = await setup();
    await manifest({ readBody: true, ai: [bill] });
    await script(inspect);
    await install({ ...approved, ai: [{ ...manual, mode: "all" }] });
    messages.push(message("old", { date: new Date(0).toISOString() }));
    await host.handle({ kind: "render", id });
    expect(call).not.toHaveBeenCalled();
    deps.savedBody.mockReturnValue(receipt("Paid"));
    call.mockRejectedValueOnce(new Error("private provider response"));
    await host.handle({ kind: "render", id });
    const retry = fresh();
    const { view } = await retry.handle({ kind: "render", id, retry: true });
    expect(JSON.parse(view!.html).messages[0].ai.bill.status).toBe("error");
    expect(view!.html).not.toContain("private provider response");
    expect(call).toHaveBeenCalledOnce();
    await retry.handle({ kind: "infer", id, task: "bill", revision: view!.revision, message: "old" });
    expect(call).toHaveBeenCalledTimes(2);
    settings.codeModel.mockReturnValue("unapproved");
    const changed = await retry.handle({ kind: "render", id });
    expect(changed.view!.coverage).toContain("Review AI access");
    expect(call).toHaveBeenCalledTimes(2);
  });
});

it("cancels an in-flight AI task when disabled and prevents a late answer from restoring deleted data", async () => {
  const { host, id, install, manifest, script, call, messages, deps, db } = await setup();
  await manifest({ readBody: true, ai: [bill] });
  await script(inspect);
  await install({ ...approved, ai: [{ ...manual, mode: "all" }] });
  let resolve!: (value: unknown) => void;
  call.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  messages.push(message("late"));
  deps.savedBody.mockReturnValue(receipt("Paid"));
  await host.handle({ kind: "render", id });
  expect(call.mock.calls[0][4].aborted).toBe(false);
  await host.handle({ kind: "disable", id });
  expect(call.mock.calls[0][4].aborted).toBe(true);
  await host.handle({ kind: "remove", id });
  resolve({ amount: 42 });
  await new Promise<void>((done) => setImmediate(done));
  expect(db.database()!.prepare("SELECT COUNT(*) AS n FROM tab_answers").get()).toEqual({ n: 0 });
});

it("holds automatic actions after failure and lets a new-mail task retry only on click", async () => {
  const { host, id, install, manifest, script, call, messages, deps, backend } = await setup();
  await manifest({ readBody: true, ai: [bill], background: true, backgroundActions: ["pin"] });
  await script(`function render({messages}) {return {html:JSON.stringify(messages)}}
    function onArrival({messages}) {return {changes:messages.map(m=>({id:m.id,action:"pin"}))}}`);
  await install({ ...approved, ai: [{ ...manual, mode: "new" }], background: true, backgroundActions: ["pin"] });
  messages.push(message("new"));
  deps.savedBody.mockReturnValue(receipt("Paid"));
  call.mockRejectedValueOnce(new Error("offline"));
  await host.background();
  await host.background();
  const { view } = await host.handle({ kind: "render", id });
  expect(backend.page).not.toHaveBeenCalled();
  expect(call).toHaveBeenCalledOnce();
  await host.handle({ kind: "infer", id, revision: view!.revision, task: "bill", message: "new" });
  await host.background();
  await host.background();
  expect(call).toHaveBeenCalledTimes(2);
  expect(backend.page).toHaveBeenCalledOnce();
});

it("runs the documented receipt example on the SDK's synthetic mail without a provider", async () => {
  const { host, id, manifest, script, call } = await setup();
  const doc = await readFile(join(process.cwd(), "docs/sidebar-tab-sdk.md"), "utf8");
  await manifest(JSON.parse(doc.split("```json")[1].split("```")[0]));
  await script(doc.split("```js\n")[1].split("```")[0]);
  const { view } = await host.handle({ kind: "preview", id });
  expect(view!.html).toContain("Bluebird Music 12.5 USD");
  expect(view!.html).toContain('data-task="bill"');
  expect(call).not.toHaveBeenCalled();
});

function simplePdf(text: string): Buffer {
  const stream = deflateSync(Buffer.from(`BT /F1 12 Tf 72 720 Td (${text}) Tj ET`, "latin1"));
  const body = [
    "%PDF-1.4\n",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
    "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
    "3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n",
    `4 0 obj << /Filter /FlateDecode /Length ${stream.length} >>\nstream\n`,
  ].join("");
  return Buffer.concat([Buffer.from(body, "latin1"), stream, Buffer.from("\nendstream\nendobj\n%%EOF\n", "latin1")]);
}

describe("SDK upgrades: AI funnel, forms cache, PDF attachments and daily schedule", () => {
  it("gates downloadBodyWhen and extract on Jev choice, omits body when bodyInScript is false, and settles onArrival on skipped", async () => {
    const { host, id, install, manifest, script, call, messages, deps, backend } = await setup();
    const isSub = {
      id: "is_sub", kind: "choice", input: "snippet",
      instructions: "Is this a subscription?", criteria: { yes: "Recurring", no: "One-off" },
    };
    const extractSub = {
      id: "sub", kind: "extract", input: "body",
      when: { task: "is_sub", choice: ["yes"], minConfidence: 0.7 },
      instructions: "Extract subscription",
      fields: {
        service: "string",
        interval: { type: "enum", values: ["monthly", "yearly"] },
      },
    };
    await manifest({
      readBody: true, bodyInScript: false, downloadBody: true,
      downloadBodyWhen: { task: "is_sub", choice: ["yes"], minConfidence: 0.7 },
      ai: [isSub, extractSub], background: true, backgroundActions: ["pin"],
    });
    await script(`function render({messages}) { return { html: JSON.stringify(messages) } }
      function onArrival({messages}) {
        return { changes: messages.filter(m => m.ai.sub?.status === "ready").map(m => ({ id: m.id, action: "pin" })) };
      }`);
    await install({
      ...noGrants, readBody: true, downloadBody: true, background: true, backgroundActions: ["pin"],
      ai: [
        { id: "is_sub", provider: "vercel", model: "typesafe-ai/jev", mode: "new" },
        { id: "sub", provider: "openrouter", model: "chat", mode: "new" },
      ],
    });

    call.mockImplementation(async (task, _grant, mail) => {
      if (task.id === "is_sub") {
        return mail.subject.includes("Spotify")
          ? { choice: "yes", probabilities: { yes: 0.95, no: 0.05 } }
          : { choice: "no", probabilities: { yes: 0.1, no: 0.9 } };
      }
      return { service: "Spotify", interval: "monthly" };
    });

    messages.push(message("sub-msg", { subject: "Spotify receipt" }), message("uber-msg", { subject: "Uber ride" }));
    await host.background(); // runs Jev choice on both snippets
    await new Promise<void>((r) => setImmediate(r));
    await host.background(); // Jev settled -> downloads body ONLY for sub-msg; uber-msg is skipped and settled for arrival

    expect(deps.fetchText).toHaveBeenCalledWith(["sub-msg"], expect.any(Function));
    expect(deps.fetchText.mock.calls.flatMap(([ids]) => ids)).not.toContain("uber-msg");

    deps.savedBody.mockImplementation(({ id: mid }) => mid === "sub-msg" ? receipt("Spotify $11.99 monthly") : undefined);
    await host.background(); // runs extract on sub-msg
    await new Promise<void>((r) => setImmediate(r));
    await host.background(); // extract settled -> pins sub-msg once

    expect(backend.page).toHaveBeenCalledOnce();
    expect(backend.page).toHaveBeenCalledWith(expect.objectContaining({ rows: [messages[0]] }));

    const { view } = await host.handle({ kind: "render", id });
    const parsed = JSON.parse(view!.html) as TabMessage[];
    expect(parsed[0]).not.toHaveProperty("body"); // bodyInScript: false keeps raw body out of QuickJS
    expect(parsed[0].ai?.sub).toEqual({ status: "ready", value: { service: "Spotify", interval: "monthly" } });
    expect(parsed[1].ai?.sub).toEqual({ status: "skipped" });
    expect(view!.aiProgress).toMatchObject({ ready: 3, skipped: 1, failed: 0, paused: false });
  });

  it("reuses projection cache for UI form events and supports pause, retry, clearCache and resetState", async () => {
    const { host, id, install, manifest, script, call, messages, deps } = await setup();
    await manifest({ readBody: true, ai: [bill] });
    await script(`function render({messages, state, event, values}) {
      if (event === "filter" && values) state.q = values.search;
      return { html: JSON.stringify({ q: state.q ?? "", count: messages.length, accountName: messages[0]?.accountName }) };
    }`);
    await install({ ...approved, ai: [{ ...manual, mode: "all" }] });
    messages.push(message("m1"));
    deps.savedBody.mockReturnValue(receipt("Paid $23"));

    call.mockRejectedValueOnce(new Error("boom"));
    const first = await host.handle({ kind: "render", id });
    await new Promise<void>((r) => setImmediate(r));
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(JSON.parse(first.view!.html)).toEqual({ q: "", count: 1, accountName: "Personal" });

    // UI form event hits projection cache -> zero extra deps.read calls.
    const filtered = await host.handle({ kind: "render", id, event: "filter", values: { search: "Spotify" } });
    expect(deps.read).toHaveBeenCalledTimes(1);
    expect(JSON.parse(filtered.view!.html).q).toBe("Spotify");

    // Pause, retryFailed, resetState, clearCache all work end-to-end.
    const paused = await host.handle({ kind: "pauseAI", id });
    expect(paused.view?.aiProgress?.paused).toBe(true);

    await host.handle({ kind: "retryAI", id });
    await new Promise<void>((r) => setImmediate(r));
    expect(call).toHaveBeenCalledTimes(2);

    const reset = await host.handle({ kind: "resetState", id });
    expect(JSON.parse(reset.view!.html).q).toBe("");

    await host.handle({ kind: "clearCache", id });
    await new Promise<void>((r) => setImmediate(r));
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("surfaces syntax/runtime previewError and count-only previewStats + estimates without reading real mail into preview", async () => {
    const { deps, id, manifest, script } = await setup();
    const estimator = new TabEstimator(async () => Response.json({
      data: [{ id: "chat", pricing: { prompt: "0.000001", completion: "0.000002" } }],
    }));
    const hostWithStats = new ExtensionHost({
      ...deps,
      estimator,
      stats: async () => ({ matched: 100, stored: 1000, withBody: 80, missingBody: 20, withAttachments: 15 }),
    });
    hosts.push(hostWithStats);

    await manifest({ readBody: true, ai: [bill] });
    await script("function render() { throw new Error('broken helper'); }");
    const broken = await hostWithStats.handle({ kind: "preview", id });
    expect(broken.view?.previewError).toContain("broken helper");
    expect(broken.view?.previewStats).toEqual({ matched: 100, stored: 1000, withBody: 80, missingBody: 20, withAttachments: 15 });
    expect(broken.view?.estimates?.[0]).toMatchObject({ taskId: "bill", matched: 100, missingText: 20 });
    expect(broken.view?.estimates?.[0].estimatedMaxUsd).toBeGreaterThan(0);
    expect(deps.read).not.toHaveBeenCalled();
    // Broken preview cannot be installed.
    await expect(hostWithStats.handle({ kind: "install", id, revision: broken.view!.revision, grants: noGrants })).rejects.toThrow("Preview it again");
  });

  it("extracts PDF invoice text for readAttachments + body+attachments AI and withholds PDFs containing sign-in codes", async () => {
    const { host, id, install, manifest, script, call, fetchAttachment, messages, deps } = await setup();
    const pdfBill = {
      id: "pdf_bill", kind: "extract", input: "body+attachments",
      instructions: "Read PDF invoice", fields: { amount: "number" },
    };
    await manifest({ readBody: true, readAttachments: true, ai: [pdfBill] });
    await script(inspect);
    await install({
      ...noGrants, readBody: true, readAttachments: true,
      ai: [{ id: "pdf_bill", provider: "openrouter", model: "chat", mode: "all" }],
    });

    messages.push(message("pdf-ok", { hasAttachments: true }), message("pdf-code", { hasAttachments: true }));
    deps.savedBody.mockImplementation(({ id: mid }) => ({
      text: "See attached invoice.", html: null, messageId: null, cc: [], replyTo: null, references: [], invitation: null, inline: [],
      attachments: [{ id: "att-" + mid, filename: "invoice.pdf", contentType: "application/pdf", size: 200 }],
    }));
    fetchAttachment.mockImplementation(async (mid) => ({
      filename: "invoice.pdf",
      contentType: "application/pdf",
      data: simplePdf(mid === "pdf-ok" ? "Total $49.00 USD https://pay.example.com/secret" : "Your verification code is 771923"),
    }));

    // First render schedules attachment downloads; wait for queue drain.
    await host.handle({ kind: "render", id });
    await new Promise<void>((r) => setTimeout(r, 30));
    // Second render inspects cached attachment text: withholds pdf-code, starts AI on pdf-ok with masked PDF text.
    const { view } = await host.handle({ kind: "render", id });
    await new Promise<void>((r) => setImmediate(r));

    const data = JSON.parse(view!.html);
    expect(data.messages.map((m: TabMessage) => m.id)).toEqual(["pdf-ok"]);
    expect(data.messages[0].attachmentList[0].text).toContain("Total $49.00 USD [link pay.example.com]");
    expect(view!.html).not.toContain("771923");
    expect(view!.html).not.toContain("secret");
    expect(call).toHaveBeenCalledOnce();
    expect(call.mock.calls[0][2].attachments?.[0].text).toContain("Total $49.00 USD");
  });

  it("runs daily onSchedule once per local calendar day and does not replay after restart", async () => {
    const { host, fresh, id, install, manifest, script, backend, setNow } = await setup();
    await manifest({ background: true, schedule: "daily", notifications: true });
    await script(`function render({state}) { return { html: String(state.runs ?? 0) } }
      function onSchedule({state, today}) {
        state.runs = (state.runs ?? 0) + 1;
        state.last = today;
        return { notification: "Renewal check " + today };
      }`);
    await install({ ...noGrants, background: true, schedule: true, notifications: true });

    await host.runScheduleTick();
    await host.runScheduleTick();
    expect(backend.notify).toHaveBeenCalledOnce();
    expect(backend.notify).toHaveBeenCalledWith("Reading list", "Renewal check 2026-12-12");

    // Restarting on the same day must not replay.
    const restarted = fresh();
    await restarted.runScheduleTick();
    expect(backend.notify).toHaveBeenCalledOnce();

    // Next day fires once more.
    setNow(new Date(2026, 11, 13, 9, 0, 0));
    await restarted.runScheduleTick();
    expect(backend.notify).toHaveBeenCalledTimes(2);
    expect(backend.notify).toHaveBeenLastCalledWith("Reading list", "Renewal check 2026-12-13");
    expect((await restarted.handle({ kind: "render", id })).view?.html).toBe("2");
  });
});

describe("declarative tab controls and exchange rates", () => {
  it("uses sample quotes in preview and never contacts a provider before opening an approved tab", async () => {
    const { host, id, install, manifest, script, deps } = await setup();
    const get = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json([
      { date: "2026-12-11", base: "USD", quote: "BRL", rate: 4 },
    ]));
    try {
      await script(`function render({fx}) {
        return {html: fx ? fx.status + " " + ui.convert(fx, 160, "BRL", "USD") : "none"}
      }`);
      await install();
      expect((await host.handle({ kind: "render", id })).view?.html).toBe("none");
      await host.handle({ kind: "leave", id });
      await manifest({ exchangeRates: true });
      expect((await host.handle({ kind: "preview", id })).view?.html).toBe("sample 32");
      await install();
      deps.ready.mockReturnValue(false);
      expect((await host.handle({ kind: "render", id })).view?.html).toBe("offline null");
      expect(get).not.toHaveBeenCalled();
      deps.ready.mockReturnValue(true);
      host.resume();
      await vi.waitFor(() => expect(get).toHaveBeenCalledOnce());
      expect((await host.handle({ kind: "render", id })).view?.html).toBe("ready 40");
    } finally {
      get.mockRestore();
    }
  });

  it("escapes tab and chart labels, computes shares, and never invents missing rates", async () => {
    const { host, id, manifest, script } = await setup();
    await manifest({ exchangeRates: true });
    await script(`function render({fx}) {
      return {html: ui.tabs([{event:"one", label:"<One>"}], "one") +
        ui.editable("save:amount", "160", ui.input("amount", {value:160}), "Price") +
        ui.breakdown([{label:"<A>",value:1},{label:"B",value:3}]) +
        JSON.stringify([ui.convert(fx, 100, "EUR", "BRL"), ui.convert(fx, 3, "XYZ", "XYZ"),
          ui.convert(fx, 5, "XYZ", "USD"), ui.convert(fx, null, "BRL", "USD")])}
    }`);
    const html = (await host.handle({ kind: "preview", id })).view!.html;
    for (const text of ['aria-selected="true"', "&lt;One&gt;", 'data-edit-event="save:amount"', "&lt;A&gt;",
      "25%", "75%", "[625,3,null,null]"]) expect(html).toContain(text);
  });
});
