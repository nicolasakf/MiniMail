import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import {
  extensionActionSchema, type AiEstimate, type ExtensionAction, type ExtensionGrants, type ExtensionManifest,
  type ExtensionInfo, type ExtensionReply, type ExtensionRequest, type ExtensionView, type FormValues, type PreviewStats,
} from "@shared/extensions";
import { parseSearch, searchPredicate } from "@shared/search-query";
import type { MessageSummary } from "@shared/types";
import type { CliBackend, StoredMail } from "../cli/commands";
import { detailCarriesCode, messageForCli, rowForCli } from "../cli/redact";
import { recordAction, recordInfo, reportError, reportWarning } from "../events";
import type { Mention } from "../mention";
import type { StoredBody } from "../providers/types";
import { evaluateCondition, matchesRoute, type TabAI } from "./ai";
import type { MissingAttachment, TabAttachments } from "./attachments";
import { TabProjectionCache } from "./cache";
import { TabDownloads } from "./downloads";
import type { TabEstimator } from "./estimate";
import { RateFeed, sampleRates } from "./exchange-rates";
import type { Invocation } from "./evaluate";
import { manifestQueries, runTabQueries } from "./query";
import { scheduledOutputSchema, TabScheduler } from "./schedule";
import { examples, type TabAttachment, type TabMessage } from "./starter";
import { revision, TabStore, type Bundle, type SavedTab } from "./store";

export interface TabAccountInfo {
  id: string;
  email: string;
  alias?: string;
  displayName?: string;
}

type Deps = {
  store: TabStore;
  ai: TabAI;
  attachments?: TabAttachments;
  estimator?: TabEstimator;
  mention: Mention;
  backend: Pick<CliBackend, "categories" | "olderMail" | "page" | "openConversation" | "notify">;
  accounts?: () => TabAccountInfo[];
  read(manifest: Pick<ExtensionManifest, "folders" | "query">): Promise<StoredMail>;
  /** Count-only preview diagnostics; must never pass mail text to preview. */
  stats?: (manifest: ExtensionManifest) => Promise<PreviewStats>;
  savedBody(row: MessageSummary): StoredBody | undefined;
  knownCode(id: string): boolean;
  fetchText(ids: string[], ready: () => boolean): Promise<void>;
  run(request: Invocation): Promise<unknown>;
  ready(): boolean;
  changed(): void;
  now?: () => Date;
  scheduleIntervalMs?: number;
};

interface ScreenedData {
  messages: TabMessage[];
  rows: Map<string, MessageSummary>;
  scope: StoredMail["scope"];
  withheld: number;
  missingAttachments: Map<string, MissingAttachment[]>;
}

const state = z.record(z.string(), z.unknown());
const rendered = z.object({
  state, result: z.object({ html: z.string(), css: z.string().default(""), badge: z.number().int().nonnegative().default(0) }),
});
const arrived = z.object({
  state, result: z.object({
    changes: z.array(z.object({ id: z.string(), action: extensionActionSchema })).default([]),
    notification: z.string().optional(),
  }),
});
const noGrants: ExtensionGrants = {
  ai: [], readBody: false, downloadBody: false, readAttachments: false,
  actions: [], backgroundActions: [], background: false, schedule: false, notifications: false,
};

export function checkGrants(requested: ExtensionManifest, allowed: ExtensionGrants) {
  if (new Set(allowed.ai.map((g) => g.id)).size !== allowed.ai.length ||
    allowed.ai.some((g) => !requested.ai.some((t) =>
      t.id === g.id &&
      (t.input === "snippet" || allowed.readBody) &&
      (t.input !== "body+attachments" || allowed.readAttachments)
    )) ||
    (allowed.readBody && !requested.readBody) ||
    (allowed.downloadBody && (!allowed.readBody || !requested.downloadBody)) ||
    (allowed.readAttachments && !requested.readAttachments) ||
    (allowed.background && !requested.background) ||
    (allowed.schedule && (!allowed.background || requested.schedule !== "daily")) ||
    (allowed.notifications && (!requested.notifications || !allowed.background)) ||
    allowed.actions.some((a) => !requested.actions.includes(a)) ||
    allowed.backgroundActions.some((a) => !allowed.background || !requested.backgroundActions.includes(a))) {
    throw new Error("This tab didn't request that permission.");
  }
}

/** IMAP may give a message a new id when Undo moves it back to the Inbox. */
function deliveryKey(row: MessageSummary): string {
  const identity = row.internetId
    ? [row.accountId, "rfc", row.internetId]
    : [row.accountId, "headers", row.date, row.from.email, row.subject];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function projectForScript(bundle: Bundle, messages: TabMessage[]): TabMessage[] {
  if (bundle.manifest.bodyInScript !== false) return messages;
  return messages.map(({ body: _omitted, attachmentList, ...rest }) => ({
    ...rest,
    ...(attachmentList
      ? { attachmentList: attachmentList.map(({ id, name, contentType, size }): TabAttachment => ({ id, name, contentType, size })) }
      : {}),
  }));
}

export class ExtensionHost {
  private tabs = new Map<string, SavedTab>();
  private drafts = new Set<string>();
  private readonly draftStatus = new Map<string, NonNullable<ExtensionInfo["draftStatus"]>>();
  private readonly badges = new Map<string, number>();
  private readonly problems = new Map<string, string>();
  private readonly previews = new Map<string, { revision: string; state: SavedTab["state"]; name: string }>();
  private readonly pending = new Map<string, Promise<unknown>>();
  private readonly cache = new TabProjectionCache<ScreenedData>();
  private readonly loaded: Promise<void>;
  private readonly rates: RateFeed;
  private readonly downloads: TabDownloads;
  private readonly scheduler: TabScheduler;
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;
  private dirty = false;
  private visible?: string;

  constructor(private readonly deps: Deps) {
    this.rates = new RateFeed(() => {
      const tab = this.visible && this.tabs.get(this.visible);
      return !!(tab && tab.enabled && tab.bundle.manifest.exchangeRates && !this.stopped);
    }, deps.ready, deps.changed);
    this.downloads = new TabDownloads(deps.fetchText, deps.ready, () => this.refresh());
    this.scheduler = new TabScheduler({
      ready: () => !this.stopped && deps.ready(),
      tabs: () => [...this.tabs.entries()].map(([id, tab]) => ({ id, tab })),
      runTab: (id, today) => this.runScheduled(id, today),
      now: deps.now,
      intervalMs: deps.scheduleIntervalMs,
    });
    this.loaded = deps.store.load().then(({ tabs, drafts }) => {
      this.tabs = tabs;
      this.drafts = drafts;
      if (!this.stopped) this.scheduler.start();
      this.refresh();
    }).catch((error) => reportError("extensions", "Could not load sidebar tabs", error));
  }

  stop() {
    this.stopped = true;
    this.rates.stop();
    this.downloads.stop();
    this.deps.attachments?.stop();
    this.deps.ai.cancel();
    this.scheduler.stop();
    this.cache.invalidate();
    clearTimeout(this.timer);
  }

  leave(id = this.visible) {
    if (!id || id !== this.visible) return;
    this.visible = undefined;
    this.rates.stop();
    if (!this.tabs.get(id)?.grants.background) {
      this.downloads.cancel(id);
      this.deps.attachments?.cancel(id);
    }
  }

  textSaved() {
    this.cache.invalidate();
    for (const [id, tab] of this.tabs) {
      if (tab.enabled && tab.grants.readBody && (this.visible === id || tab.grants.background)) {
        this.refresh();
        return;
      }
    }
  }

  attachmentsSaved() {
    this.cache.invalidate();
    for (const [id, tab] of this.tabs) {
      if (tab.enabled && tab.grants.readAttachments && (this.visible === id || tab.grants.background)) {
        this.refresh();
        return;
      }
    }
  }

  dropAccount(accountId: string) {
    this.deps.attachments?.dropAccount(accountId);
    this.cache.invalidate();
    this.refresh();
  }

  /** Exposed for tests and wake hooks to trigger a daily schedule check immediately. */
  async runScheduleTick() {
    await this.loaded;
    await this.scheduler.tick();
  }

  /** Serialize state changes per tab so two concurrent reads cannot clobber each other’s edits. */
  private async inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const before = this.pending.get(id) ?? Promise.resolve();
    const next = before.then(work, work);
    this.pending.set(id, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(id) === next) this.pending.delete(id);
    }
  }

  /** The installed tabs by id and name, for settings that are kept per tab. */
  savedTabs(): { id: string; name: string }[] {
    return [...this.tabs].map(([id, tab]) => ({ id, name: tab.bundle.manifest.name }));
  }

  private list(): ExtensionReply {
    const ids = new Set([...this.tabs.keys(), ...this.drafts]);
    return { tabs: [...ids].map((id) => {
      const tab = this.tabs.get(id);
      return {
        id, name: tab?.bundle.manifest.name ?? this.previews.get(id)?.name ?? "New tab", icon: tab?.bundle.manifest.icon ?? "Puzzle",
        installed: !!tab, enabled: !!tab?.enabled, draft: this.drafts.has(id),
        draftStatus: this.draftStatus.get(id),
        downloading: this.downloads.remaining(id) + (this.deps.attachments?.remaining(id) ?? 0),
        badge: this.badges.get(id) ?? 0, problem: this.problems.get(id),
      };
    }) };
  }

  async handle(request: ExtensionRequest): Promise<ExtensionReply> {
    await this.loaded;
    if (request.kind === "list") {
      // A coding agent may have edited files while MiniMail was in the background.
      // Ordinary mail changes also request the list, without a disk scan.
      if (request.checkDrafts) {
        await Promise.all([...this.drafts].filter((id) => this.tabs.has(id))
          .map((id) => this.inTurn(id, () => this.checkDraft(id))));
      }
      return this.list();
    }
    const id = request.id ?? randomUUID();
    if (request.kind === "leave") {
      this.leave(id);
      return this.list();
    }
    const opening = request.kind === "render" && id !== this.visible;
    if (opening) {
      this.leave();
      this.visible = id;
    }
    return this.inTurn(id, async () => {
      const tab = this.tabs.get(id);
      if (request.id && !tab && !this.drafts.has(id)) throw new Error("That tab no longer exists.");
      switch (request.kind) {
        case "start": {
          const folder = await this.deps.store.create(id, tab?.bundle);
          this.drafts.add(id);
          await this.deps.mention.extension(request.app, folder, !!tab);
          recordAction("extensions", "Opened a sidebar tab draft in a coding agent");
          return { ...this.list(), selected: id };
        }
        case "preview": {
          const bundle = await this.draft(id, tab);
          const last = this.previews.get(id);
          const same = last?.revision === revision(bundle);
          const previous = tab && revision(tab.bundle) === revision(bundle) ? tab.grants : noGrants;
          const routes = this.deps.ai.routes(bundle.manifest);
          const grants = { ...previous, ai: previous.ai.filter((g) => routes.some((r) => matchesRoute(g, r))) };
          let previewStats: PreviewStats | undefined;
          let estimates: AiEstimate[] | undefined;
          if (this.deps.stats) {
            try {
              previewStats = await this.deps.stats(bundle.manifest);
              if (bundle.manifest.ai.length && this.deps.estimator) {
                estimates = await this.deps.estimator.estimate(bundle.manifest, routes, previewStats);
              }
            } catch (error) {
              reportWarning("extensions", "Could not compute preview counts or AI cost estimates", error);
            }
          }
          const sample = examples.map(({ body, ...row }): TabMessage => {
            const message: TabMessage = bundle.manifest.readBody ? { ...row, body } : { ...row };
            if (bundle.manifest.readAttachments && row.id === "sample-3") {
              message.attachments = true;
              message.attachmentList = [{
                id: "sample-att-1",
                name: "invoice-2026-12.pdf",
                contentType: "application/pdf",
                size: 42_100,
                text: "Bluebird Music Invoice · Monthly plan · $12.50 USD · Next renewal 2027-01-09",
              }];
            }
            if (bundle.manifest.ai.length) {
              message.ai = Object.fromEntries(bundle.manifest.ai.map((task) => {
                const value = task.examples?.[row.id];
                return [task.id, value === undefined ? { status: "idle" } : { status: "ready", value }];
              }));
            }
            return message;
          });
          try {
            const view = await this.draw(
              bundle, sample, same ? last.state : {}, grants, undefined, 0,
              request.event, request.values, id, true,
            );
            return { ...this.list(), view: { ...view, previewStats, estimates } };
          } catch (cause) {
            // expected: preview uses synthetic sample mail only; surface the exact script error in previewError.
            this.previews.delete(id);
            const message = cause instanceof Error ? cause.message : String(cause);
            const view: ExtensionView = {
              manifest: bundle.manifest,
              revision: revision(bundle),
              html: "",
              css: "",
              count: sample.length,
              coverage: "Preview error",
              grants,
              routes,
              previewStats,
              estimates,
              previewError: message,
            };
            return { ...this.list(), view };
          }
        }
        case "install": {
          const bundle = await this.draft(id, tab);
          if (revision(bundle) !== request.revision || this.previews.get(id)?.revision !== request.revision) {
            throw new Error("The draft changed. Preview it again before installing.");
          }
          checkGrants(bundle.manifest, request.grants);
          const next: SavedTab = {
            version: 4, bundle, enabled: true, grants: request.grants, state: tab?.state ?? {},
            since: Date.now(), handled: [], lastScheduled: tab?.lastScheduled,
          };
          // A sender's clock may be ahead. A future-dated message already here is not a delivery.
          if ((next.grants.background || next.grants.ai.some((g) => g.mode === "new")) && bundle.manifest.folders.includes("inbox")) {
            const existing = await this.deps.read({ folders: ["inbox"], query: "" });
            next.handled = existing.messages.filter((row) => Date.parse(row.date) > next.since).map(deliveryKey);
          }
          this.deps.ai.check(bundle.manifest, next.grants);
          this.deps.ai.cancel(id);
          await this.save(id, next);
          this.downloads.cancel(id);
          this.deps.attachments?.cancel(id);
          this.cache.invalidate(id);
          this.previews.delete(id);
          this.draftStatus.delete(id);
          this.problems.delete(id);
          this.badges.delete(id);
          recordAction("extensions", tab ? "Updated a sidebar tab" : "Installed a sidebar tab", "", { context: bundle.manifest.name });
          this.refresh();
          void this.scheduler.tick();
          break;
        }
        case "disable":
          this.deps.ai.cancel(id);
          this.downloads.cancel(id);
          this.deps.attachments?.cancel(id);
          this.cache.invalidate(id);
          if (tab) await this.save(id, { ...tab, enabled: false });
          this.badges.delete(id);
          recordAction("extensions", "Disabled a sidebar tab");
          break;
        case "remove":
          this.downloads.cancel(id);
          this.deps.attachments?.cancel(id);
          this.deps.ai.remove(id);
          this.cache.invalidate(id);
          await this.deps.store.remove(id);
          this.tabs.delete(id);
          this.drafts.delete(id);
          this.draftStatus.delete(id);
          this.badges.delete(id);
          this.problems.delete(id);
          this.previews.delete(id);
          recordAction("extensions", "Removed a sidebar tab");
          break;
        case "pauseAI":
          this.deps.ai.pause(id);
          if (tab?.enabled && this.visible === id) {
            return { ...this.list(), view: await this.renderLive(id, tab, undefined, undefined, false, true) };
          }
          break;
        case "resumeAI":
          this.deps.ai.resume(id);
          this.cache.invalidate(id);
          if (tab?.enabled && this.visible === id) {
            return { ...this.list(), view: await this.renderLive(id, tab, undefined, undefined, false, false) };
          }
          break;
        case "retryAI":
          this.deps.ai.retryFailed(id);
          this.cache.invalidate(id);
          if (tab?.enabled && this.visible === id) {
            return { ...this.list(), view: await this.renderLive(id, tab, undefined, undefined, false, false) };
          }
          break;
        case "clearCache":
          this.deps.ai.clearCache(id);
          this.cache.invalidate(id);
          recordAction("extensions", "Cleared sidebar tab AI cache");
          if (tab?.enabled && this.visible === id) {
            return { ...this.list(), view: await this.renderLive(id, tab, undefined, undefined, false, false) };
          }
          break;
        case "resetState":
          if (tab) {
            await this.save(id, { ...tab, state: {} });
            this.cache.invalidate(id);
            recordAction("extensions", "Reset sidebar tab state");
            if (tab.enabled && this.visible === id) {
              return { ...this.list(), view: await this.renderLive(id, this.tabs.get(id)!, undefined, undefined, false, true) };
            }
          }
          break;
        default: {
          if (!tab?.enabled) throw new Error("This tab is disabled.");
          if (request.kind === "render" || request.kind === "infer") {
            if (opening || (request.kind === "render" && request.retry)) await this.checkDraft(id);
            const click = request.kind === "infer" ? request : undefined;
            if (click && (this.visible !== id || click.revision !== revision(tab.bundle))) throw new Error("Reopen the tab to run this task.");
            // UI-only events (sort, filter, form submit) reuse the cached screened projection for instant response.
            const useCache = request.kind === "render" && request.event !== undefined && !request.retry;
            const view = await this.renderLive(
              id, tab,
              request.kind === "render" ? request.event : undefined,
              request.kind === "render" ? request.values : undefined,
              request.kind === "render" && !!request.retry,
              useCache,
              click,
            );
            return { ...this.list(), view };
          }
          // Always re-query live rows before authorizing open or mail actions.
          const data = await this.data(id, tab, false);
          const row = data.rows.get(request.message);
          if (!row || row.folder === "drafts" || row.folder === "pinned") throw new Error("That message is no longer in this tab.");
          if (request.kind === "open") {
            this.deps.backend.openConversation({ messageId: row.id, accountId: row.accountId, threadId: row.threadId, folder: row.folder, tab: id });
          } else {
            if (!tab.grants.actions.includes(request.action)) throw new Error("This tab cannot perform that action.");
            await this.apply(tab, request.action, [row]);
          }
        }
      }
      return this.list();
    }).catch((cause: unknown) => {
      // A guest may throw mail text. Never pass it to the IPC logger or main.log.
      const failure = new Error(request.kind === "render" || request.kind === "infer" ? "This tab could not be displayed. Check the Log or edit the tab." :
        cause instanceof Error ? cause.message : "The tab could not complete this request.");
      reportError("extensions", "Could not complete a sidebar tab request", failure);
      throw failure;
    });
  }

  private async renderLive(
    id: string,
    tab: SavedTab,
    event: string | undefined,
    values: FormValues | undefined,
    retry: boolean,
    useCache: boolean,
    click?: Extract<ExtensionRequest, { kind: "infer" }>,
  ): Promise<ExtensionView> {
    if (this.visible === id && tab.bundle.manifest.exchangeRates) this.rates.refresh(retry);
    const data = await this.data(id, tab, useCache);
    if (!useCache || click) {
      if (tab.bundle.manifest.ai.length || click) await this.prepareAI(id, tab, data, click);
      if (!click) this.schedule(id, tab, data, retry);
    } else if (tab.bundle.manifest.ai.length) {
      // Keep message.ai up to date without re-querying SQLite or spawning background work on UI-only clicks.
      await this.prepareAI(id, tab, data, undefined);
    }
    return this.draw(tab.bundle, data.messages, tab.state, tab.grants, data.scope, data.withheld, event, values, id);
  }

  private async draft(id: string, tab?: SavedTab) {
    if (tab && !this.drafts.has(id)) return tab.bundle;
    const bundle = await this.deps.store.readDraft(id);
    if (tab && revision(bundle) !== revision(tab.bundle)) this.draftStatus.set(id, "changed");
    else this.draftStatus.delete(id);
    return bundle;
  }

  /** Compare only. An unfinished draft must never run or prevent opening the last approved version. */
  private async checkDraft(id: string) {
    const tab = this.tabs.get(id);
    if (!tab || !this.drafts.has(id)) return;
    try {
      await this.draft(id, tab);
    } catch {
      if (this.draftStatus.get(id) !== "unreadable") {
        reportWarning("extensions", "Could not read a sidebar tab draft", "The installed version is unchanged.", { context: tab.bundle.manifest.name });
      }
      this.draftStatus.set(id, "unreadable");
    }
  }

  private async save(id: string, tab: SavedTab) {
    await this.deps.store.save(id, tab);
    this.tabs.set(id, tab);
  }

  private schedule(id: string, tab: SavedTab, data: ScreenedData, retry = false) {
    if (this.stopped || (this.visible !== id && !tab.grants.background)) return;
    const gate = tab.bundle.manifest.downloadBodyWhen;
    if (tab.grants.downloadBody) {
      if (!this.deps.ready()) this.deferred = true;
      const missingIds = data.messages
        .filter((m) => m.body === null && (!gate || evaluateCondition(gate, m.ai) === "met"))
        .map((m) => m.id);
      this.downloads.schedule(id, missingIds, retry);
    }
    if (tab.grants.readAttachments && this.deps.attachments) {
      if (!this.deps.ready()) this.deferred = true;
      const attTasks = tab.bundle.manifest.ai.filter((t) => t.input === "body+attachments");
      const aiOnly = tab.bundle.manifest.bodyInScript === false;
      const missing: MissingAttachment[] = [];
      for (const m of data.messages) {
        const items = data.missingAttachments.get(m.id);
        if (!items?.length) continue;
        if (gate && evaluateCondition(gate, m.ai) !== "met") continue;
        if (aiOnly && attTasks.length > 0 && attTasks.every((t) => m.ai?.[t.id]?.status === "skipped")) continue;
        missing.push(...items);
      }
      if (missing.length || retry) this.deps.attachments.schedule(id, missing, retry);
    }
  }

  private async prepareAI(
    id: string,
    tab: SavedTab,
    data: Pick<ScreenedData, "messages" | "rows">,
    click?: Extract<ExtensionRequest, { kind: "infer" }>,
  ) {
    const seen = new Set(tab.handled);
    const fresh = new Set(data.messages.filter((m) => {
      const row = data.rows.get(m.id)!;
      return row.folder === "inbox" && (!row.partial || m.body != null) && Date.parse(row.date) > tab.since && !seen.has(deliveryKey(row));
    }).map((m) => m.id));
    const active = () => !this.stopped && (this.visible === id || (!click && tab.grants.background));
    if (!active()) return fresh;
    if (tab.bundle.manifest.ai.length || click) {
      if (!this.deps.ready()) this.deferred = true;
      await this.deps.ai.prepare(id, tab, data.messages, fresh, active, click);
    }
    return fresh;
  }

  private async data(id: string, tab: SavedTab, useCache: boolean): Promise<ScreenedData> {
    checkGrants(tab.bundle.manifest, tab.grants);
    const cacheKey = this.cache.key(revision(tab.bundle), JSON.stringify(tab.grants));
    if (useCache) {
      const cached = this.cache.get(id, cacheKey);
      if (cached) return cached;
    }
    const versionAtStart = this.cache.version;
    const { messages: found, scope } = await runTabQueries(
      tab.bundle.manifest,
      (query, folders) => this.deps.read({ query, folders }),
    );
    const categories = new Map(this.deps.backend.categories().map((item) => [item.id, item.name]));
    const accounts = new Map((this.deps.accounts?.() ?? []).map((acc) => [acc.id, acc]));
    const rows = new Map<string, MessageSummary>();
    const messages: TabMessage[] = [];
    const missingAttachments = new Map<string, MissingAttachment[]>();
    const shaping = { hideLinks: true, categoryName: (catId: string) => categories.get(catId) };
    const queries = manifestQueries(tab.bundle.manifest).map((q) => searchPredicate(parseSearch(q)));
    let withheld = 0;
    let yieldAt = performance.now() + 8;
    for (const row of found) {
      // Decryption and HTML conversion are synchronous. Yield between messages for foreground work.
      if (performance.now() >= yieldAt) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        yieldAt = performance.now() + 8;
      }
      const item = rowForCli(row, shaping);
      const needsBody = tab.grants.readBody || tab.grants.readAttachments;
      const saved = needsBody && !("withheld" in item) ? this.deps.savedBody(row) : undefined;
      const detail = saved && { ...row, ...saved };
      const attCheck = tab.grants.readAttachments && this.deps.attachments && !("withheld" in item)
        ? this.deps.attachments.inspect(row, saved, true)
        : undefined;
      if ("withheld" in item || this.deps.knownCode(row.id) || (detail && detailCarriesCode(detail)) || attCheck?.hasCode) {
        // Even the count must not let a query probe the subject or snippet of a sign-in message.
        const stripped = { ...row, subject: "", snippet: "" };
        if (queries.some((matches) => matches(stripped))) withheld++;
        continue;
      }
      const account = accounts.get(row.accountId);
      const message: TabMessage = {
        ...item,
        ...(account ? { accountName: account.alias || account.displayName || account.email, accountEmail: account.email } : {}),
        ...(row.unsubscribe !== undefined ? { hasUnsubscribe: Boolean(row.unsubscribe?.url), listId: row.unsubscribe?.listId ?? null } : {}),
      };
      if (tab.grants.readBody) {
        message.body = detail ? messageForCli(detail, shaping, true).body : null;
      }
      if (attCheck) {
        if (attCheck.attachments.length > 0) message.attachmentList = attCheck.attachments;
        if (attCheck.missing.length > 0) missingAttachments.set(row.id, attCheck.missing);
      }
      messages.push(message);
      rows.set(row.id, row);
    }
    recordInfo("extensions", `Read ${messages.length} messages for a sidebar tab`, "", { context: tab.bundle.manifest.name });
    const result: ScreenedData = { messages, rows, scope, withheld, missingAttachments };
    this.cache.set(id, cacheKey, result, versionAtStart);
    return result;
  }

  private input(
    messages: TabMessage[],
    scope: StoredMail["scope"],
    withheld: number,
    access: Pick<ExtensionGrants, "readBody" | "downloadBody" | "readAttachments">,
    state: SavedTab["state"],
    event?: string,
    values?: FormValues,
    missingBodies?: number,
  ) {
    const { readBody, downloadBody, readAttachments } = access;
    const coverage = readBody
      ? { ...scope, missingBodies: missingBodies ?? messages.filter((m) => m.body === null).length }
      : scope;
    return {
      messages,
      state,
      event: event ?? null,
      ...(values ? { values } : {}),
      coverage,
      limits: { withheld, linksHidden: true, readBody, downloadBody, readAttachments },
    };
  }

  private async draw(
    bundle: Bundle,
    messages: TabMessage[],
    state: SavedTab["state"],
    grants: ExtensionGrants,
    scope: StoredMail["scope"] = { stored: messages.length, oldest: null },
    withheld = 0,
    event?: string,
    values?: FormValues,
    id?: string,
    preview = false,
  ): Promise<ExtensionView> {
    const missing = messages.filter((m) => m.body === null).length;
    const scriptRows = projectForScript(bundle, messages);
    const input: Invocation["input"] = this.input(scriptRows, scope, withheld, preview ? bundle.manifest : grants, state, event, values, missing);
    if (bundle.manifest.exchangeRates) input.fx = preview ? sampleRates : this.rates.current();
    const output = rendered.parse(await this.deps.run({ source: bundle.source, arrival: false, mode: "render", input }));
    if (preview && id) {
      this.previews.set(id, { revision: revision(bundle), state: output.state, name: bundle.manifest.name });
    } else if (id) {
      const current = this.tabs.get(id)!;
      if (JSON.stringify(output.state) !== JSON.stringify(state)) await this.save(id, { ...current, state: output.state });
      this.badges.set(id, output.result.badge);
    }
    const older = this.deps.backend.olderMail();
    const loading = id ? this.downloads.remaining(id) + (this.deps.attachments?.remaining(id) ?? 0) : 0;
    const routes = this.deps.ai.routes(bundle.manifest);
    const aiProgress = !preview && id && bundle.manifest.ai.length ? this.deps.ai.progress(id, messages) : undefined;
    const pending = aiProgress ? aiProgress.pending + aiProgress.running : 0;
    const failed = aiProgress ? aiProgress.failed : 0;
    const coverage = [
      grants.ai.some((g) => !routes.some((r) => matchesRoute(g, r))) ? "Review AI access" : "",
      pending ? `${pending} AI tasks pending` : "",
      failed ? `${failed} AI tasks failed` : "",
      messages.length + " of " + scope.stored + " stored messages",
      withheld ? withheld + " withheld" : "",
      missing ? (loading ? `Downloading text · ${missing} left` : `${missing} without text`) : "",
      bundle.manifest.readBody && !grants.readBody ? "Previews only" : "",
      !older.enabled ? "Older mail download is off" : older.downloading ? "Downloading older mail" : "",
    ].filter(Boolean).join(" · ");
    return {
      manifest: bundle.manifest,
      revision: revision(bundle),
      ...output.result,
      count: messages.length,
      coverage,
      grants,
      routes,
      ...(aiProgress ? { aiProgress } : {}),
    };
  }

  private async runScheduled(id: string, today: string) {
    await this.inTurn(id, async () => {
      const tab = this.tabs.get(id);
      if (
        !tab?.enabled ||
        !tab.grants.background ||
        !tab.grants.schedule ||
        tab.bundle.manifest.schedule !== "daily" ||
        tab.lastScheduled === today ||
        this.stopped ||
        !this.deps.ready()
      ) {
        return;
      }
      const output = scheduledOutputSchema.parse(await this.deps.run({
        source: tab.bundle.source,
        arrival: false,
        mode: "schedule",
        input: {
          state: tab.state,
          today,
          coverage: { stored: 0, oldest: null },
          limits: {
            withheld: 0,
            linksHidden: true,
            readBody: tab.grants.readBody,
            downloadBody: tab.grants.downloadBody,
            readAttachments: tab.grants.readAttachments,
          },
        },
      }));
      if (this.stopped || !this.deps.ready()) return;
      // Persist lastScheduled + state before notification so restarts never replay today's schedule.
      await this.save(id, { ...tab, state: output.state, lastScheduled: today });
      if (tab.grants.notifications && output.result.notification && this.deps.ready() && !this.stopped) {
        await this.deps.backend.notify(tab.bundle.manifest.name, output.result.notification);
      }
      this.deps.changed();
    });
  }

  private async apply(tab: SavedTab, action: ExtensionAction, rows: MessageSummary[]) {
    const result = await this.deps.backend.page({
      kind: "mail", action, rows, extension: tab.bundle.manifest.name,
    });
    if (result.outcome === "failed" || result.outcome === "timeout") throw new Error("The mail change could not be confirmed. Check the Log.");
  }

  /** Coalesce row, text and category changes without polling the server. */
  refresh() {
    this.cache.invalidate();
    if (this.stopped || !this.tabs.size) return;
    this.dirty = true;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      const done = () => {
        this.timer = undefined;
        if (this.dirty) this.refresh();
      };
      this.dirty = false;
      void this.background().catch((error) => reportError("extensions", "Could not refresh sidebar tabs", error)).finally(done);
    }, 500);
  }

  private deferred = false;

  resume() {
    if (this.deps.ready()) {
      void this.scheduler.tick();
      this.rates.refresh();
      if (this.deferred) this.refresh();
    }
  }

  async background() {
    await this.loaded;
    if (this.stopped) return;
    this.deferred = !this.deps.ready();
    if (this.deferred) return;
    for (const [id, current] of this.tabs) {
      if (!current.enabled || !current.grants.background) continue;
      try {
        await this.inTurn(id, async () => {
          const tab = this.tabs.get(id);
          if (!tab?.enabled || !tab.grants.background || this.stopped || !this.deps.ready()) return;
          const data = await this.data(id, tab, false);
          const arrivals = await this.prepareAI(id, tab, data);
          this.schedule(id, tab, data);
          const seen = new Set(tab.handled);
          const gate = tab.bundle.manifest.downloadBodyWhen;
          const fresh = data.messages.filter((m) => {
            if (!arrivals.has(m.id)) return false;
            if (tab.grants.downloadBody && m.body == null && (!gate || evaluateCondition(gate, m.ai) !== "unmet")) return false;
            // Keep a failed arrival eligible for an explicit AI retry. Never dispatch an automatic
            // action on an incomplete answer or retry a billable call just because mail changed.
            return tab.grants.ai.every((g) => g.mode === "manual" || m.ai?.[g.id]?.status === "ready" || m.ai?.[g.id]?.status === "skipped");
          });
          let state = tab.state;
          if (fresh.length) {
            const output = arrived.parse(await this.deps.run({
              source: tab.bundle.source, arrival: true, mode: "arrival",
              input: this.input(projectForScript(tab.bundle, fresh), data.scope, data.withheld, tab.grants, state),
            }));
            if (this.stopped || !this.deps.ready()) return;
            const ids = new Set(fresh.map((m) => m.id));
            const groups = new Map<ExtensionAction, Set<string>>();
            for (const { id: messageId, action } of output.result.changes) {
              if (!ids.has(messageId)) throw new Error("A background change targeted mail outside this delivery.");
              if (!tab.grants.backgroundActions.includes(action)) continue;
              if (!groups.has(action)) groups.set(action, new Set());
              groups.get(action)!.add(messageId);
            }
            state = output.state;
            // Persist before dispatch so an Undo, a reload or the action's own row write cannot replay it.
            for (const key of ids) seen.add(deliveryKey(data.rows.get(key)!));
            await this.save(id, { ...tab, state, handled: [...seen] });
            for (const [action, targets] of groups) {
              if (this.stopped || !this.deps.ready()) return;
              await this.apply(tab, action, [...targets].map((key) => data.rows.get(key)!));
            }
            if (tab.grants.notifications && output.result.notification && this.deps.ready() && !this.stopped) {
              await this.deps.backend.notify(tab.bundle.manifest.name, output.result.notification);
            }
          }
          await this.draw(tab.bundle, data.messages, state, tab.grants, data.scope, data.withheld, undefined, undefined, id);
          this.problems.delete(id);
        });
      } catch {
        this.problems.set(id, "Could not update this tab. Check the Log.");
        reportError("extensions", "Could not update a sidebar tab", "Background update failed", { context: current.bundle.manifest.name });
      }
    }
    this.deps.changed();
  }
}
