import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { PROVIDER_LABELS } from "@shared/ai-providers";
import type { AiRequestFields } from "@shared/ai-request";
import type {
  AiCondition, AiGrant, AiProgress, AiResult, AiRoute, AiTask, ExtensionGrants, ExtensionManifest,
} from "@shared/extensions";
import { wellFormed } from "@shared/well-formed";
import type { AiSettingsStore } from "../ai-settings";
import type { AiKeyStore, Cipher } from "../category-store";
import { maskLinks } from "../cli/redact";
import { recordInfo, reportError, reportWarning } from "../events";
import { infer, type AiMail } from "./inference";
import type { TabAttachment, TabMessage } from "./starter";
import type { SavedTab } from "./store";

const DEFAULT_CONCURRENCY = 4;
const DEFAULT_BATCH_NOTIFY_MS = 1_500;
const DEFAULT_BACKOFF_MS: readonly number[] = [5_000, 15_000, 60_000];
const DAY_MS = 86_400_000;

export interface TabAIOptions {
  db: DatabaseSync | null;
  cipher: Cipher;
  settings: Pick<AiSettingsStore, "sortProvider" | "sortModel" | "codeProvider" | "codeModel">;
  keys: Pick<AiKeyStore, "get">;
  ready(): boolean;
  accountExists(id: string): boolean;
  refresh(): void;
  call?: typeof infer;
  /** What the person added to this tab's requests, over what it inherits from sorting or the AI features. */
  fields?: (tab: string, feature: "sorting" | "features") => AiRequestFields;
  concurrency?: number;
  batchNotifyMs?: number;
  backoffMs?: readonly number[];
  now?: () => number;
}

type Job = {
  tab: string;
  account: string;
  digest: string;
  messageId: string;
  task: AiTask;
  mail: AiMail;
  grant: AiGrant;
  name: string;
};
type QueuedJob = Job & { manifest: ExtensionManifest; active: () => boolean };
type RunningJob = {
  tab: string;
  account: string;
  digest: string;
  messageId: string;
  taskId: string;
  manual: boolean;
  controller: AbortController;
};
type BackoffState = {
  failures: number;
  until: number;
  timer?: ReturnType<typeof setTimeout>;
};
type Click = { task: string; message: string };

function cacheKey(tab: string, account: string, digest: string): string {
  return `${tab}\0${account}\0${digest}`;
}

function parseSinceCutoff(since: string | undefined, now: number): number | null {
  if (!since) return null;
  const trimmed = since.trim();
  if (!trimmed || trimmed === "all") return null;
  const match = /^(\d+)([dwmy])$/i.exec(trimmed);
  if (match) {
    const count = Number(match[1]);
    const unit = match[2].toLowerCase();
    const days = unit === "d" ? count : unit === "w" ? count * 7 : unit === "m" ? count * 30 : count * 365;
    return now - days * DAY_MS;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function orderedTasks(tasks: readonly AiTask[]): AiTask[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const result: AiTask[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (task: AiTask) => {
    if (visited.has(task.id) || visiting.has(task.id)) return;
    visiting.add(task.id);
    const depId = task.when?.task;
    if (depId) {
      const dep = byId.get(depId);
      if (dep) visit(dep);
    }
    visiting.delete(task.id);
    visited.add(task.id);
    result.push(task);
  };
  for (const task of tasks) visit(task);
  return result;
}

export function matchesRoute(grant: AiGrant, route: AiRoute) {
  return route.available && grant.provider === route.provider && grant.model === route.model && grant.id === route.id;
}

/**
 * Evaluates a choice-based condition against a message's current AI results.
 * - `"met"`: dependency is `"ready"` with a matching choice (and confidence >= `minConfidence` when set).
 * - `"unmet"`: dependency is `"skipped"`, or `"ready"` without matching (wrong choice, low confidence, or invalid shape).
 * - `"waiting"`: dependency is absent or `"idle" | "waiting" | "pending" | "off" | "unavailable" | "error"`,
 *   so enabling, finishing, or retrying the dependency unblocks the gated task or body download.
 */
export function evaluateCondition(
  cond: AiCondition,
  aiResults?: Record<string, AiResult>,
): "met" | "unmet" | "waiting" {
  const dep = aiResults?.[cond.task];
  if (!dep) return "waiting";
  if (dep.status === "skipped") return "unmet";
  if (dep.status !== "ready") return "waiting";
  const value = dep.value;
  if (!value || typeof value !== "object") return "unmet";
  const record = value as { choice?: unknown; probabilities?: unknown };
  if (typeof record.choice !== "string" || !cond.choice.includes(record.choice)) return "unmet";
  if (cond.minConfidence !== undefined) {
    const probs = record.probabilities;
    const raw =
      probs && typeof probs === "object" && Object.hasOwn(probs, record.choice)
        ? (probs as Record<string, unknown>)[record.choice]
        : undefined;
    const confidence = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
    if (confidence < cond.minConfidence) return "unmet";
  }
  return "met";
}

/** The script gets results by task id, never a network function. The approved manifest fixes the entire prompt. */
export class TabAI {
  private readonly running = new Map<string, RunningJob>();
  private readonly queues = new Map<string, Map<string, QueuedJob>>();
  private readonly cache = new Map<string, AiResult>();
  private readonly paused = new Set<string>();
  private readonly backoff = new Map<string, BackoffState>();
  private readonly notifyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly concurrency: number;
  private readonly batchNotifyMs: number;
  private readonly backoffMs: readonly number[];

  constructor(private readonly options: TabAIOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
    this.batchNotifyMs = options.batchNotifyMs ?? DEFAULT_BATCH_NOTIFY_MS;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  routes(manifest: ExtensionManifest): AiRoute[] {
    const { settings, keys, db, cipher } = this.options;
    return manifest.ai.map(({ id, kind }) => {
      const provider = kind === "choice" ? settings.sortProvider() : settings.codeProvider();
      const model = kind === "choice" ? settings.sortModel() : settings.codeModel();
      return { id, provider, model, available: !!(db && model && keys.get(provider) && cipher.isEncryptionAvailable()) };
    });
  }

  check(manifest: ExtensionManifest, grants: ExtensionGrants) {
    const routes = this.routes(manifest);
    if (grants.ai.some((grant) => !routes.some((route) => matchesRoute(grant, route)))) {
      throw new Error("AI settings changed. Review the provider and model again.");
    }
  }

  cancel(tab?: string) {
    for (const [key, job] of this.running) {
      if (tab && job.tab !== tab) continue;
      this.running.delete(key);
      job.controller.abort();
    }
    if (tab) {
      this.queues.delete(tab);
      this.clearBackoff(tab);
      this.clearNotifyTimer(tab);
    } else {
      this.queues.clear();
      for (const id of [...this.backoff.keys()]) this.clearBackoff(id);
      for (const id of [...this.notifyTimers.keys()]) this.clearNotifyTimer(id);
    }
  }

  /** Pauses automatic background execution for `tab`. Already in-flight paid calls finish and save their answers. */
  pause(tab: string) {
    this.paused.add(tab);
    this.queues.delete(tab);
    this.clearBackoff(tab);
  }

  resume(tab: string) {
    this.paused.delete(tab);
    this.clearBackoff(tab);
    this.options.refresh();
  }

  isPaused(tab: string): boolean {
    return this.paused.has(tab);
  }

  /** Removes only failed (`error`) entries for `tab` while preserving ready answers, clears pause/backoff, and refreshes. */
  retryFailed(tab: string): number {
    const { db, cipher } = this.options;
    let cleared = 0;
    if (db && cipher.isEncryptionAvailable()) {
      const rows = db.prepare("SELECT account, digest, data FROM tab_answers WHERE tab = ?")
        .all(tab) as Array<{ account: string; digest: string; data: Uint8Array }>;
      const remove = db.prepare("DELETE FROM tab_answers WHERE tab = ? AND account = ? AND digest = ?");
      for (const row of rows) {
        const key = cacheKey(tab, row.account, row.digest);
        // Never remove the crash-guard marker for an in-flight call.
        if (this.running.has(key)) continue;
        let result = this.cache.get(key);
        if (result === undefined) {
          try {
            result = JSON.parse(cipher.decryptString(Buffer.from(row.data))) as AiResult;
          } catch (error) {
            reportWarning("extensions", "Could not read a cached AI answer while retrying", error);
            continue;
          }
        }
        if (result.status === "error") {
          remove.run(tab, row.account, row.digest);
          this.cache.delete(key);
          cleared++;
        } else {
          this.cache.set(key, result);
        }
      }
    }
    const prefix = `${tab}\0`;
    for (const [key, result] of this.cache) {
      if (!key.startsWith(prefix) || this.running.has(key)) continue;
      if (result.status === "error") {
        this.cache.delete(key);
        cleared++;
      }
    }
    this.paused.delete(tab);
    this.clearBackoff(tab);
    this.options.refresh();
    return cleared;
  }

  clearCache(tab: string) {
    this.cancel(tab);
    this.paused.delete(tab);
    this.clearTabCache(tab);
    this.options.db?.prepare("DELETE FROM tab_answers WHERE tab = ?").run(tab);
  }

  remove(tab: string) {
    this.clearCache(tab);
  }

  progress(tab: string, messages: TabMessage[]): AiProgress {
    const runningKeys = new Set<string>();
    for (const entry of this.running.values()) {
      if (entry.tab === tab) runningKeys.add(`${entry.messageId}\0${entry.taskId}`);
    }
    let pending = 0;
    let running = 0;
    let ready = 0;
    let failed = 0;
    let skipped = 0;
    for (const message of messages) {
      if (!message.ai) continue;
      for (const [taskId, result] of Object.entries(message.ai)) {
        switch (result.status) {
          case "ready":
            ready++;
            break;
          case "error":
            failed++;
            break;
          case "skipped":
            skipped++;
            break;
          case "pending":
            if (runningKeys.has(`${message.id}\0${taskId}`)) running++;
            else pending++;
            break;
          case "waiting":
            pending++;
            break;
          case "off":
          case "idle":
          case "unavailable":
            break;
        }
      }
    }
    const total = pending + running + ready + failed + skipped;
    return { pending, running, ready, failed, skipped, paused: this.paused.has(tab), total };
  }

  /** Populates `message.ai`, enqueues automatic work up to `concurrency` in parallel, and runs manual clicks immediately. */
  async prepare(id: string, tab: SavedTab, messages: TabMessage[], fresh: Set<string>, active: () => boolean, click?: Click) {
    const { manifest } = tab.bundle;
    const tasks = orderedTasks(manifest.ai);
    const routeById = new Map(this.routes(manifest).map((route) => [route.id, route]));
    const now = this.now();
    const autoJobs: Job[] = [];
    let clickJob: Job | undefined;
    let clicked = false;
    let yieldAt = performance.now() + 8;
    for (const message of messages) {
      if (performance.now() >= yieldAt) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (!active()) return;
        yieldAt = performance.now() + 8;
      }
      const ai: Record<string, AiResult> = {};
      message.ai = ai;
      for (const task of tasks) {
        const grant = tab.grants.ai.find((item) => item.id === task.id);
        if (!grant) {
          ai[task.id] = { status: "off" };
          continue;
        }
        const route = routeById.get(task.id);
        if (!route || !matchesRoute(grant, route)) {
          ai[task.id] = { status: "unavailable" };
          continue;
        }
        if (task.when) {
          const cond = evaluateCondition(task.when, ai);
          if (cond === "unmet") {
            ai[task.id] = { status: "skipped" };
            continue;
          }
          if (cond === "waiting") {
            ai[task.id] = { status: "waiting" };
            continue;
          }
        }
        const text = task.input === "snippet" ? message.snippet : message.body;
        if (text == null) {
          ai[task.id] = { status: "waiting" };
          continue;
        }
        if (task.input === "body+attachments") {
          if (message.attachments && (!message.attachmentList || message.attachmentList.some((a) => a.text === undefined))) {
            ai[task.id] = { status: "waiting" };
            continue;
          }
        }
        const mail: AiMail = {
          from: { name: wellFormed(maskLinks(message.from.name)), email: wellFormed(maskLinks(message.from.email)) },
          subject: wellFormed(message.subject),
          date: message.date,
          text: wellFormed(text),
        };
        if (task.input === "body+attachments") {
          const attachments = (message.attachmentList ?? [])
            .filter((a): a is TabAttachment & { text: string } => typeof a.text === "string")
            .map((a) => ({ name: wellFormed(maskLinks(a.name)), text: wellFormed(maskLinks(a.text)) }));
          if (attachments.length > 0) mail.attachments = attachments;
        }
        const digest = createHash("sha256").update(JSON.stringify([
          id, message.account, grant.provider, grant.model, { ...task, examples: undefined }, mail,
        ])).digest("hex");
        const job: Job = { tab: id, account: message.account, digest, messageId: message.id, task, mail, grant, name: manifest.name };
        const cached = this.lookup(job);
        if (grant.mode === "new" && !fresh.has(message.id)) {
          ai[task.id] = cached ?? { status: "off" };
          continue;
        }
        const chosen = click?.task === task.id && click.message === message.id;
        if (chosen) clicked = true;
        if (cached && !(chosen && cached.status === "error")) {
          ai[task.id] = cached;
          continue;
        }
        let automatic = false;
        if (grant.mode === "all") {
          const cutoff = parseSinceCutoff(grant.since, now);
          const msgDate = Date.parse(message.date);
          automatic = cutoff === null || (Number.isFinite(msgDate) && msgDate >= cutoff);
        } else if (grant.mode === "new") {
          automatic = fresh.has(message.id);
        }
        if (!chosen && !automatic) {
          ai[task.id] = { status: "idle" };
          continue;
        }
        if (chosen) {
          clickJob = job;
          ai[task.id] = { status: "pending" };
          continue;
        }
        ai[task.id] = { status: "pending" };
        if (!click) autoJobs.push(job);
      }
    }
    if (click && !clicked) throw new Error("This AI task is unavailable. Review access and message text.");
    if (click && !this.options.ready()) throw new Error("Connect to the internet to run this AI task.");
    if (clickJob) {
      if (active() && this.options.ready() && this.options.accountExists(clickJob.account)
        && this.routes(manifest).some((route) => matchesRoute(clickJob!.grant, route))) {
        this.start(clickJob, true);
      }
      return;
    }
    if (click) return;
    if (autoJobs.length === 0 || this.paused.has(id) || !active() || !this.options.ready()) {
      this.queues.delete(id);
      return;
    }
    const queue = new Map<string, QueuedJob>();
    for (const job of autoJobs) {
      const key = cacheKey(job.tab, job.account, job.digest);
      if (this.running.has(key) || queue.has(key)) continue;
      queue.set(key, { ...job, manifest, active });
    }
    if (queue.size > 0) {
      this.queues.set(id, queue);
      this.pump(id);
    } else {
      this.queues.delete(id);
    }
  }

  private clearTabCache(tab: string) {
    const prefix = `${tab}\0`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  private clearBackoff(tab: string) {
    const state = this.backoff.get(tab);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.backoff.delete(tab);
  }

  private clearNotifyTimer(tab: string) {
    const timer = this.notifyTimers.get(tab);
    if (!timer) return;
    clearTimeout(timer);
    this.notifyTimers.delete(tab);
  }

  private autoRunningCount(tab: string): number {
    let count = 0;
    for (const entry of this.running.values()) {
      if (entry.tab === tab && !entry.manual) count++;
    }
    return count;
  }

  private recordAutoFailure(tab: string) {
    if (this.backoffMs.length === 0) return;
    const prev = this.backoff.get(tab);
    if (prev?.timer) clearTimeout(prev.timer);
    const failures = (prev?.failures ?? 0) + 1;
    const delay = this.backoffMs[Math.min(failures - 1, this.backoffMs.length - 1)];
    const until = Math.max(prev?.until ?? 0, this.now() + delay);
    this.backoff.set(tab, { failures, until });
  }

  private scheduleBackoff(tab: string, state: BackoffState) {
    if (state.timer || this.paused.has(tab)) return;
    const delay = Math.max(0, state.until - this.now());
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (this.paused.has(tab)) return;
      this.pump(tab);
    }, delay);
    state.timer.unref?.();
  }

  private notifyRefresh(tab: string, immediate: boolean) {
    if (immediate || this.batchNotifyMs <= 0) {
      this.clearNotifyTimer(tab);
      this.options.refresh();
      return;
    }
    if (this.notifyTimers.has(tab)) return;
    const timer = setTimeout(() => {
      this.notifyTimers.delete(tab);
      this.options.refresh();
    }, this.batchNotifyMs);
    timer.unref?.();
    this.notifyTimers.set(tab, timer);
  }

  private pump(tab: string) {
    if (this.paused.has(tab)) return;
    const queue = this.queues.get(tab);
    if (!queue?.size) return;
    if (!this.options.ready()) {
      this.queues.delete(tab);
      return;
    }
    const backoff = this.backoff.get(tab);
    if (backoff && backoff.until > this.now()) {
      this.scheduleBackoff(tab, backoff);
      return;
    }
    const limit = backoff && backoff.failures > 0 ? 1 : this.concurrency;
    while (this.autoRunningCount(tab) < limit && queue.size > 0) {
      const first = queue.entries().next().value as [string, QueuedJob] | undefined;
      if (!first) break;
      const [key, job] = first;
      queue.delete(key);
      if (!job.active() || !this.options.ready()) {
        queue.clear();
        break;
      }
      if (!this.options.accountExists(job.account)) continue;
      if (!this.routes(job.manifest).some((route) => matchesRoute(job.grant, route))) continue;
      if (this.running.has(key) || this.lookupStored(job.tab, job.account, job.digest) !== undefined) continue;
      this.start(job, false);
    }
    if (queue.size === 0) this.queues.delete(tab);
  }

  private lookupStored(tab: string, account: string, digest: string): AiResult | undefined {
    const key = cacheKey(tab, account, digest);
    const hit = this.cache.get(key);
    if (hit !== undefined) return hit;
    const { db, cipher } = this.options;
    if (!db || !cipher.isEncryptionAvailable()) return undefined;
    const row = db.prepare("SELECT data FROM tab_answers WHERE tab=? AND account=? AND digest=?")
      .get(tab, account, digest) as { data: Uint8Array } | undefined;
    if (!row) return undefined;
    const result = JSON.parse(cipher.decryptString(Buffer.from(row.data))) as AiResult;
    this.cache.set(key, result);
    return result;
  }

  private lookup(job: Job): AiResult | undefined {
    if (this.running.has(cacheKey(job.tab, job.account, job.digest))) return { status: "pending" };
    return this.lookupStored(job.tab, job.account, job.digest);
  }

  private start(job: Job, manual: boolean) {
    const { db, cipher, keys, call = infer } = this.options;
    const { tab, account, digest, grant, task, mail, name, messageId } = job;
    const key = keys.get(grant.provider);
    if (!key || !db || !cipher.isEncryptionAvailable()) return;
    const entryKey = cacheKey(tab, account, digest);
    this.queues.get(tab)?.delete(entryKey);
    // A crash or an ambiguous network failure must not silently repeat a billable call.
    const marker: AiResult = { status: "error" };
    db.prepare("INSERT OR REPLACE INTO tab_answers (tab, account, digest, data) VALUES (?, ?, ?, ?)")
      .run(tab, account, digest, cipher.encryptString(JSON.stringify(marker)));
    this.cache.set(entryKey, marker);
    const controller = new AbortController();
    this.running.set(entryKey, { tab, account, digest, messageId, taskId: task.id, manual, controller });
    const context = [name, task.id, PROVIDER_LABELS[grant.provider], grant.model].join(" · ");
    recordInfo("extensions", "Requested AI for a sidebar tab", "", { context });
    const fields = this.options.fields?.(tab, task.kind === "choice" ? "sorting" : "features");
    void call(task, grant, mail, key, controller.signal, fields).then((value) => {
      if (controller.signal.aborted) return;
      const ready: AiResult = { status: "ready", value };
      // A deleted account or tab cannot be recreated by a late reply.
      const info = db.prepare("UPDATE tab_answers SET data=? WHERE tab=? AND account=? AND digest=?")
        .run(cipher.encryptString(JSON.stringify(ready)), tab, account, digest);
      if (info.changes > 0) this.cache.set(entryKey, ready);
      this.clearBackoff(tab);
    }).catch((error: unknown) => {
      // Provider errors can quote the request, its headers and the email, so only the kind of failure is read.
      if (controller.signal.aborted) return;
      const unreadable = error instanceof Error && error.name === "AI_NoObjectGeneratedError";
      reportError("extensions", "A sidebar AI task failed",
        unreadable ? "The model's answer was not in the format the tab asks for." : "Check the model, key and provider credits.",
        { context });
      if (!manual) this.recordAutoFailure(tab);
    }).finally(() => {
      if (controller.signal.aborted) return;
      this.running.delete(entryKey);
      if (!manual) this.pump(tab);
      const immediate = manual || this.autoRunningCount(tab) === 0;
      this.notifyRefresh(tab, immediate);
    });
  }
}
