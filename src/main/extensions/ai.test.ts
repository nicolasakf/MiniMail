import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AiGrant, AiResult, AiTask, ExtensionManifest } from "@shared/extensions";
import { BodyStore } from "../body-store";
import { evaluateCondition, TabAI, type TabAIOptions } from "./ai";
import type { infer } from "./inference";
import { starter, type TabMessage } from "./starter";
import type { SavedTab } from "./store";

const databases: BodyStore[] = [];
const roots: string[] = [];
const instances: TabAI[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const ai of instances.splice(0)) ai.cancel();
  for (const db of databases.splice(0)) db.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function createDeferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function makeMessage(id: string, patch: Partial<TabMessage> = {}): TabMessage {
  return {
    id,
    threadId: `thread-${id}`,
    account: "acc-1",
    folder: "inbox",
    date: "2026-10-10T12:00:00.000Z",
    unread: true,
    pinned: false,
    answered: false,
    attachments: false,
    category: null,
    from: { name: "Sender", email: "sender@example.com" },
    to: ["me@example.com"],
    subject: `Subject ${id}`,
    snippet: `Snippet for ${id}`,
    body: `Body for ${id}`,
    ...patch,
  };
}

function makeSavedTab(tasks: AiTask[], grants: AiGrant[], manifestPatch: Partial<ExtensionManifest> = {}): SavedTab {
  const manifest: ExtensionManifest = {
    ...starter,
    readBody: true,
    readAttachments: true,
    ai: tasks,
    ...manifestPatch,
  };
  return {
    version: 4,
    bundle: { manifest, source: "function render(){return {html:''}}" },
    enabled: true,
    grants: {
      readBody: true,
      downloadBody: false,
      readAttachments: true,
      background: true,
      schedule: false,
      notifications: false,
      actions: [],
      backgroundActions: [],
      ai: grants,
    },
    since: 0,
    handled: [],
    state: {},
  };
}

async function createEnv(opts: Partial<TabAIOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), "minimail-tab-ai-"));
  roots.push(root);
  const cipher = {
    isEncryptionAvailable: () => true,
    encryptString: vi.fn((s: string) => Buffer.from(s).reverse()),
    decryptString: vi.fn((b: Buffer) => Buffer.from(b).reverse().toString()),
  };
  const bodyStore = new BodyStore(join(root, "mail.sqlite"), cipher);
  databases.push(bodyStore);
  const settings = {
    sortProvider: () => "vercel" as const,
    sortModel: () => "typesafe-ai/jev",
    codeProvider: () => "openrouter" as const,
    codeModel: () => "openai/gpt-4.1-nano",
  };
  const keys = { get: () => "test-api-key" };
  const refresh = vi.fn();
  const call = vi.fn<typeof infer>(async () => ({ amount: 10 }));
  const makeAI = (override: Partial<TabAIOptions> = {}) => {
    const ai = new TabAI({
      db: bodyStore.database(),
      cipher,
      settings,
      keys,
      ready: () => true,
      accountExists: () => true,
      refresh,
      call,
      ...opts,
      ...override,
    });
    instances.push(ai);
    return ai;
  };
  return { root, cipher, bodyStore, settings, keys, refresh, call, ai: makeAI(), makeAI };
}

const choiceTask: AiTask = {
  id: "triage",
  kind: "choice",
  input: "snippet",
  instructions: "Is this a receipt?",
  criteria: { yes: "Receipt", no: "Not a receipt" },
};
const choiceGrant: AiGrant = {
  id: "triage",
  provider: "vercel",
  model: "typesafe-ai/jev",
  mode: "all",
};

const extractTask: AiTask = {
  id: "bill",
  kind: "extract",
  input: "body",
  instructions: "Extract amount",
  fields: { amount: "number" },
};
const extractGrant: AiGrant = {
  id: "bill",
  provider: "openrouter",
  model: "openai/gpt-4.1-nano",
  mode: "all",
};

describe("evaluateCondition", () => {
  it("returns met when ready choice matches and meets minConfidence", () => {
    const results: Record<string, AiResult> = {
      triage: { status: "ready", value: { choice: "yes", probabilities: { yes: 0.85, no: 0.15 } } },
    };
    expect(evaluateCondition({ task: "triage", choice: ["yes"] }, results)).toBe("met");
    expect(evaluateCondition({ task: "triage", choice: ["yes"], minConfidence: 0.85 }, results)).toBe("met");
    expect(evaluateCondition({ task: "triage", choice: ["yes"], minConfidence: 0.9 }, results)).toBe("unmet");
    expect(evaluateCondition({ task: "triage", choice: ["no"] }, results)).toBe("unmet");
  });

  it("handles missing probabilities cleanly with minConfidence", () => {
    const results: Record<string, AiResult> = {
      triage: { status: "ready", value: { choice: "yes" } },
    };
    expect(evaluateCondition({ task: "triage", choice: ["yes"] }, results)).toBe("met");
    expect(evaluateCondition({ task: "triage", choice: ["yes"], minConfidence: 0 }, results)).toBe("met");
    expect(evaluateCondition({ task: "triage", choice: ["yes"], minConfidence: 0.1 }, results)).toBe("unmet");
  });

  it("returns unmet for skipped or malformed ready values and waiting for unresolved statuses", () => {
    expect(evaluateCondition({ task: "triage", choice: ["yes"] }, undefined)).toBe("waiting");
    expect(evaluateCondition({ task: "triage", choice: ["yes"] }, {})).toBe("waiting");
    expect(evaluateCondition({ task: "triage", choice: ["yes"] }, { triage: { status: "skipped" } })).toBe("unmet");
    expect(evaluateCondition({ task: "triage", choice: ["yes"] }, { triage: { status: "ready", value: "yes" } })).toBe("unmet");
    for (const status of ["idle", "waiting", "pending", "off", "unavailable", "error"] as const) {
      expect(evaluateCondition({ task: "triage", choice: ["yes"] }, { triage: { status } })).toBe("waiting");
    }
  });
});

describe("TabAI concurrency, batching, gating, and controls", () => {
  it("runs up to 4 automatic jobs concurrently, drains the queue, and reports accurate progress", async () => {
    const pending: Array<ReturnType<typeof createDeferred>> = [];
    let inFlight = 0;
    let peakInFlight = 0;
    const call = vi.fn<typeof infer>(() => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const d = createDeferred();
      pending.push(d);
      return d.promise.finally(() => {
        inFlight--;
      });
    });
    const { ai, refresh } = await createEnv({ call, concurrency: 4, batchNotifyMs: 1_000 });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = Array.from({ length: 10 }, (_, i) => makeMessage(`m${i}`));

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);

    expect(call).toHaveBeenCalledTimes(4);
    expect(peakInFlight).toBe(4);
    expect(ai.progress("tab-1", messages)).toEqual({
      pending: 6, running: 4, ready: 0, failed: 0, skipped: 0, paused: false, total: 10,
    });

    // Finish first 4 -> next 4 immediately start
    for (let i = 0; i < 4; i++) pending[i]!.resolve({ amount: i });
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(8);
    expect(peakInFlight).toBe(4);
    expect(refresh).not.toHaveBeenCalled();

    // Finish remaining 6
    for (let i = 4; i < 8; i++) pending[i]!.resolve({ amount: i });
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(10);
    for (let i = 8; i < 10; i++) pending[i]!.resolve({ amount: i });
    await flushMicrotasks();

    // Final completion flushes refresh immediately
    expect(refresh).toHaveBeenCalledTimes(1);

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(ai.progress("tab-1", messages)).toEqual({
      pending: 0, running: 0, ready: 10, failed: 0, skipped: 0, paused: false, total: 10,
    });
  });

  it("coalesces intermediate refresh notifications by batchNotifyMs and refreshes immediately on manual click", async () => {
    vi.useFakeTimers();
    const pending: Array<ReturnType<typeof createDeferred>> = [];
    const call = vi.fn<typeof infer>(() => {
      const d = createDeferred();
      pending.push(d);
      return d.promise;
    });
    const { ai, refresh } = await createEnv({ call, concurrency: 2, batchNotifyMs: 500 });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = Array.from({ length: 6 }, (_, i) => makeMessage(`m${i}`));

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(call).toHaveBeenCalledTimes(2);

    // Complete 2 jobs quickly; both coalesce into a single 500ms timer
    pending[0]!.resolve({ amount: 1 });
    await flushMicrotasks();
    pending[1]!.resolve({ amount: 2 });
    await flushMicrotasks();
    expect(refresh).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(refresh).toHaveBeenCalledTimes(1);

    // Manual click bypasses concurrency limit and refreshes immediately when done
    const manualTab = makeSavedTab(
      [extractTask, choiceTask],
      [extractGrant, { ...choiceGrant, mode: "manual" }],
    );
    await ai.prepare("tab-1", manualTab, messages, new Set(), () => true, { task: "triage", message: "m0" });
    expect(call).toHaveBeenCalledTimes(5); // 2 active auto + 2 finished auto + 1 manual
    pending[4]!.resolve({ choice: "yes", probabilities: { yes: 1 } });
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(2);

    // Complete remaining auto jobs -> immediate final flush
    pending[2]!.resolve({ amount: 3 });
    pending[3]!.resolve({ amount: 4 });
    await flushMicrotasks();
    pending[5]!.resolve({ amount: 5 });
    pending[6]!.resolve({ amount: 6 });
    await flushMicrotasks();
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("gates dependent tasks via when (choice + minConfidence) in topological order without billing skipped mail", async () => {
    const call = vi.fn<typeof infer>(async (task, _grant, mail) => {
      if (task.id === "triage") {
        if (mail.subject.includes("m0")) return { choice: "yes", probabilities: { yes: 0.92, no: 0.08 } };
        if (mail.subject.includes("m1")) return { choice: "yes", probabilities: { yes: 0.4, no: 0.6 } };
        return { choice: "no", probabilities: { yes: 0.05, no: 0.95 } };
      }
      return { amount: 42 };
    });
    const { ai } = await createEnv({ call, concurrency: 4, batchNotifyMs: 0 });
    const gatedExtract: AiTask = {
      ...extractTask,
      when: { task: "triage", choice: ["yes"], minConfidence: 0.7 },
    };
    // Intentionally place dependent task BEFORE its dependency to verify topological ordering
    const tab = makeSavedTab([gatedExtract, choiceTask], [extractGrant, choiceGrant]);
    const messages = [
      makeMessage("m0", { body: "Receipt $42" }),
      makeMessage("m1", { body: "Maybe receipt" }),
      // Even with missing body, an unmet condition must yield "skipped", not "waiting"
      makeMessage("m2", { body: null }),
    ];

    // Pass 1: triage runs for all 3; bill waits on triage
    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages.map((m) => m.ai?.bill.status)).toEqual(["waiting", "waiting", "waiting"]);
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(3);

    // Pass 2: m0 meets condition (runs bill), m1 fails minConfidence (skipped), m2 chose "no" (skipped)
    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages[0]!.ai?.bill.status).toBe("pending");
    expect(messages[1]!.ai?.bill.status).toBe("skipped");
    expect(messages[2]!.ai?.bill.status).toBe("skipped");
    await flushMicrotasks();

    // Only m0 triggered the extract model (3 triage + 1 extract = 4 total calls)
    expect(call).toHaveBeenCalledTimes(4);

    // Pass 3: verify final statuses and progress
    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages[0]!.ai?.bill).toEqual({ status: "ready", value: { amount: 42 } });
    expect(ai.progress("tab-1", messages)).toEqual({
      pending: 0, running: 0, ready: 4, failed: 0, skipped: 2, paused: false, total: 6,
    });
  });

  it("pauses queued automatic jobs while letting in-flight calls save, still allows manual clicks, and resumes cleanly", async () => {
    const pending: Array<ReturnType<typeof createDeferred>> = [];
    const call = vi.fn<typeof infer>(() => {
      const d = createDeferred();
      pending.push(d);
      return d.promise;
    });
    const { ai, refresh } = await createEnv({ call, concurrency: 2, batchNotifyMs: 500 });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = Array.from({ length: 5 }, (_, i) => makeMessage(`m${i}`));

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(call).toHaveBeenCalledTimes(2);
    expect(ai.isPaused("tab-1")).toBe(false);

    // Pause: queued items are dropped, in-flight calls are NOT aborted
    ai.pause("tab-1");
    expect(ai.isPaused("tab-1")).toBe(true);
    expect(call.mock.calls[0]![4].aborted).toBe(false);
    expect(call.mock.calls[1]![4].aborted).toBe(false);

    // Finish the 2 in-flight jobs -> answers are persisted, no new auto jobs start
    pending[0]!.resolve({ amount: 1 });
    pending[1]!.resolve({ amount: 2 });
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(2);

    // Re-prepare while paused: 2 ready, 3 pending, paused: true, no new auto calls
    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(call).toHaveBeenCalledTimes(2);
    expect(ai.progress("tab-1", messages)).toEqual({
      pending: 3, running: 0, ready: 2, failed: 0, skipped: 0, paused: true, total: 5,
    });

    // Manual click still executes immediately even while paused!
    await ai.prepare("tab-1", tab, messages, new Set(), () => true, { task: "bill", message: "m2" });
    expect(call).toHaveBeenCalledTimes(3);
    pending[2]!.resolve({ amount: 3 });
    await flushMicrotasks();

    // Resume triggers refresh and next prepare runs remaining 2 jobs
    refresh.mockClear();
    ai.resume("tab-1");
    expect(ai.isPaused("tab-1")).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(call).toHaveBeenCalledTimes(5);
    pending[3]!.resolve({ amount: 4 });
    pending[4]!.resolve({ amount: 5 });
    await flushMicrotasks();

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(ai.progress("tab-1", messages)).toEqual({
      pending: 0, running: 0, ready: 5, failed: 0, skipped: 0, paused: false, total: 5,
    });
  });

  it("retries only failed entries with retryFailed while keeping ready answers intact", async () => {
    let failM1 = true;
    const call = vi.fn<typeof infer>(async (_task, _grant, mail) => {
      if (mail.subject.includes("m1") && failM1) throw new Error("provider 500");
      return { amount: 99 };
    });
    const { ai, makeAI, refresh } = await createEnv({ call, concurrency: 4, backoffMs: [] });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = [makeMessage("m0"), makeMessage("m1"), makeMessage("m2")];

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(3);

    // Refresh alone never auto-retries m1
    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages.map((m) => m.ai?.bill.status)).toEqual(["ready", "error", "ready"]);
    expect(call).toHaveBeenCalledTimes(3);

    // Even from a fresh TabAI instance (cold in-memory cache), retryFailed clears only error rows
    const freshAI = makeAI({ call, concurrency: 4, backoffMs: [] });
    refresh.mockClear();
    const cleared = freshAI.retryFailed("tab-1");
    expect(cleared).toBe(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    failM1 = false;
    await freshAI.prepare("tab-1", tab, messages, new Set(), () => true);
    await flushMicrotasks();
    // Only m1 was re-run; m0 and m2 reused their ready answers!
    expect(call).toHaveBeenCalledTimes(4);

    await freshAI.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages.map((m) => m.ai?.bill.status)).toEqual(["ready", "ready", "ready"]);
  });

  it("preserves in-flight crash-guard rows when retryFailed runs concurrently", async () => {
    const inFlight = createDeferred();
    const call = vi.fn<typeof infer>()
      .mockRejectedValueOnce(new Error("failed-0"))
      .mockReturnValueOnce(inFlight.promise);
    const { ai } = await createEnv({ call, concurrency: 2, backoffMs: [] });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = [makeMessage("m0"), makeMessage("m1")];

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    await flushMicrotasks();

    // m0 failed, m1 is still in flight -> retryFailed should only clear m0
    expect(ai.retryFailed("tab-1")).toBe(1);

    // When m1 completes, its answer must still be saved
    inFlight.resolve({ amount: 88 });
    await flushMicrotasks();

    await ai.prepare("tab-1", tab, [messages[1]!], new Set(), () => true);
    expect(messages[1]!.ai?.bill).toEqual({ status: "ready", value: { amount: 88 } });
  });

  it("clears running jobs, SQLite rows, and memory cache for one tab with clearCache", async () => {
    const d = createDeferred();
    const call = vi.fn<typeof infer>()
      .mockResolvedValueOnce({ amount: 1 })
      .mockReturnValueOnce(d.promise)
      .mockResolvedValue({ amount: 2 });
    const { ai, bodyStore } = await createEnv({ call, concurrency: 4 });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const tab1Msgs = [makeMessage("m0"), makeMessage("m1")];
    const tab2Msgs = [makeMessage("other")];

    await ai.prepare("tab-1", tab, tab1Msgs, new Set(), () => true);
    await ai.prepare("tab-2", tab, tab2Msgs, new Set(), () => true);
    await flushMicrotasks();

    // m1 is still in flight; clearCache("tab-1") aborts it and deletes only tab-1 rows
    const abortSignal = call.mock.calls[1]![4];
    ai.clearCache("tab-1");
    expect(abortSignal.aborted).toBe(true);
    d.resolve({ amount: 999 });
    await flushMicrotasks();

    const db = bodyStore.database()!;
    expect(db.prepare("SELECT COUNT(*) AS n FROM tab_answers WHERE tab = ?").get("tab-1")).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM tab_answers WHERE tab = ?").get("tab-2")).toEqual({ n: 1 });

    // Preparing tab-1 again starts fresh calls
    await ai.prepare("tab-1", tab, tab1Msgs, new Set(), () => true);
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(5);
  });

  it("backs off on consecutive automatic failures without auto-retrying failed items and resets on success", async () => {
    vi.useFakeTimers();
    const m2Deferred = createDeferred();
    const call = vi.fn<typeof infer>()
      .mockRejectedValueOnce(new Error("outage-1"))
      .mockRejectedValueOnce(new Error("outage-2"))
      .mockReturnValueOnce(m2Deferred.promise)
      .mockResolvedValueOnce({ amount: 40 });
    const { ai } = await createEnv({ call, concurrency: 1, backoffMs: [100, 300, 900], batchNotifyMs: 0 });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = [makeMessage("m0"), makeMessage("m1"), makeMessage("m2"), makeMessage("m3")];

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(call).toHaveBeenCalledTimes(1);
    await flushMicrotasks();

    // m0 failed -> backoff 100ms before m1 starts; m0 is never retried
    await vi.advanceTimersByTimeAsync(99);
    expect(call).toHaveBeenCalledTimes(1);
    // Repeated prepare during backoff neither retries m0 nor bypasses backoff
    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages[0]!.ai?.bill.status).toBe("error");
    expect(call).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1]![2].subject).toBe("Subject m1");
    await flushMicrotasks();

    // m1 failed -> backoff 300ms before m2 starts
    await vi.advanceTimersByTimeAsync(299);
    expect(call).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(call).toHaveBeenCalledTimes(3);
    expect(call.mock.calls[2]![2].subject).toBe("Subject m2");

    // m2 succeeds -> backoff resets, m3 starts immediately with zero timer advancement
    m2Deferred.resolve({ amount: 30 });
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(4);
    expect(call.mock.calls[3]![2].subject).toBe("Subject m3");

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(messages.map((m) => m.ai?.bill.status)).toEqual(["error", "error", "ready", "ready"]);
  });

  it("caches answers in memory to avoid redundant SQLite decryption on repeated prepares", async () => {
    const call = vi.fn<typeof infer>(async () => ({ amount: 55 }));
    const { ai, makeAI, cipher } = await createEnv({ call, concurrency: 4 });
    const tab = makeSavedTab([extractTask], [extractGrant]);
    const messages = [makeMessage("m0"), makeMessage("m1"), makeMessage("m2")];

    await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    await flushMicrotasks();
    cipher.decryptString.mockClear();

    // Already populated in memory on write -> 0 decrypts across repeated prepares
    for (let i = 0; i < 5; i++) {
      await ai.prepare("tab-1", tab, messages, new Set(), () => true);
    }
    expect(cipher.decryptString).not.toHaveBeenCalled();

    // Fresh instance populates lazily from SQLite once per row (3 decrypts), then 0 on subsequent prepares
    const restarted = makeAI({ call, concurrency: 4 });
    await restarted.prepare("tab-1", tab, messages, new Set(), () => true);
    expect(cipher.decryptString).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 5; i++) {
      await restarted.prepare("tab-1", tab, messages, new Set(), () => true);
    }
    expect(cipher.decryptString).toHaveBeenCalledTimes(3);
  });

  it("handles body+attachments waiting, link masking, and digest changes", async () => {
    const call = vi.fn<typeof infer>(async () => ({ amount: 77 }));
    const { ai } = await createEnv({ call, concurrency: 4 });
    const attTask: AiTask = { ...extractTask, input: "body+attachments" };
    const tab = makeSavedTab([attTask], [extractGrant]);

    const missingAttText = makeMessage("m0", {
      attachments: true,
      attachmentList: [{ id: "a1", name: "bill.pdf", contentType: "application/pdf", size: 100, text: undefined }],
    });
    const unreadableAtt = makeMessage("m1", {
      attachments: true,
      attachmentList: [{ id: "a2", name: "logo.png", contentType: "image/png", size: 50, text: null }],
    });
    const readyAtt = makeMessage("m2", {
      attachments: true,
      attachmentList: [
        { id: "a3", name: "invoice.pdf", contentType: "application/pdf", size: 200, text: "Paid $77 at https://pay.example.com/secret" },
        { id: "a4", name: "pic.jpg", contentType: "image/jpeg", size: 80, text: null },
      ],
    });

    await ai.prepare("tab-1", tab, [missingAttText, unreadableAtt, readyAtt], new Set(), () => true);
    await flushMicrotasks();

    expect(missingAttText.ai?.bill.status).toBe("waiting");
    expect(call).toHaveBeenCalledTimes(2);
    // unreadableAtt omitted attachments key
    expect(call.mock.calls[0]![2]).not.toHaveProperty("attachments");
    // readyAtt included masked extracted text
    expect(call.mock.calls[1]![2].attachments).toEqual([
      { name: "invoice.pdf", text: "Paid $77 at [link pay.example.com]" },
    ]);

    // Changing attachment text changes the digest and triggers a fresh call
    readyAtt.attachmentList![0]!.text = "Updated invoice $88";
    await ai.prepare("tab-1", tab, [readyAtt], new Set(), () => true);
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("respects grant.since for mode=all while keeping older messages manually clickable", async () => {
    const call = vi.fn<typeof infer>(async () => ({ amount: 15 }));
    const now = Date.parse("2026-10-15T00:00:00Z");
    const { ai } = await createEnv({ call, concurrency: 4, now: () => now });
    const tab = makeSavedTab([extractTask], [{ ...extractGrant, since: "2026-10-01" }]);
    const recent = makeMessage("recent", { date: "2026-10-05T00:00:00Z" });
    const old = makeMessage("old", { date: "2026-08-01T00:00:00Z" });

    await ai.prepare("tab-1", tab, [recent, old], new Set(), () => true);
    await flushMicrotasks();

    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]![2].subject).toBe("Subject recent");
    expect(old.ai?.bill).toEqual({ status: "idle" });

    // Older message is still clickable manually
    await ai.prepare("tab-1", tab, [recent, old], new Set(), () => true, { task: "bill", message: "old" });
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(2);
    expect(call.mock.calls[1]![2].subject).toBe("Subject old");

    // Lookback shorthand ("30d") works the same way
    const lookbackTab = makeSavedTab([extractTask], [{ ...extractGrant, since: "30d" }]);
    const within30d = makeMessage("w30", { date: "2026-10-01T00:00:00Z" });
    const olderThan30d = makeMessage("o30", { date: "2026-09-01T00:00:00Z" });
    await ai.prepare("tab-2", lookbackTab, [within30d, olderThan30d], new Set(), () => true);
    await flushMicrotasks();
    expect(call).toHaveBeenCalledTimes(3);
    expect(olderThan30d.ai?.bill).toEqual({ status: "idle" });
  });
});
