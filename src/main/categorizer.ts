import { categoryProblems, ruleBasedCategoryId, sameCategories } from "@shared/categories";
import { rangeStart, reachesBack, type SortJob, type SortRange } from "@shared/sort-range";
import type { ThreadLinkChange } from "@shared/thread-links";
import type {
  Category,
  CategoryState,
  MailFolder,
  MessageSummary,
  SaveCategoriesOptions,
  SortFolder,
  SortProgress,
} from "@shared/types";

import type { ModelPurpose } from "@shared/ai-models";
import { DEFAULT_COMPLETION, type CompletionSettings } from "@shared/completion";
import {
  DEFAULT_CODE_MODELS,
  DEFAULT_SORT_MODELS,
  PROVIDER_LABELS,
  type AiProvider,
  type ChatProvider,
  type ProviderKeys,
} from "@shared/ai-providers";

import type { CategoryStore } from "./category-store";
import { recordInfo, reportError, reportWarning } from "./events";
import { describeAiError, type Classifier } from "./jev";
import { isWrappedConnectionError } from "./sync-failures";

/** Classification calls running at once; the provider handles more, but a mailbox sync should stay gentle. */
const CONCURRENCY = 4;
/** Newly listed conversations waiting at most; the rest are picked up by the next refresh. */
const MAX_QUEUE = 200;
const NOTIFY_DELAY_MS = 500;
/**
 * Answers of a sort of stored mail are told to the lists this often, about as often as the app asks
 * for new mail anyway: each notice makes the page ask the servers, and a sort can go on for hours.
 */
const JOB_NOTIFY_DELAY_MS = 15_000;
/** How long to stop calling the provider after repeated failures, growing each time. */
const BACKOFF_MS = [30_000, 120_000, 600_000];
/** Previews asked for in one go, ahead of sorting the mail they belong to. */
const PREVIEW_BATCH = 40;
/** A sort waiting for older mail, the network or a key looks again this often. */
const JOB_RETRY_MS = 60_000;
/** A sort holding mail back for a missing preview reads what is stored again this often. */
const HELD_BACK_MS = 60 * 60_000;
/** A conversation that failed this many times while others went through is left out of the sort. */
const MAX_FAILURES_EACH = 3;
/** Conversations looked up between two turns of the event loop while a sort reads what is stored. */
const COLLECT_BATCH = 500;

interface SortRun {
  done: number;
  total: number;
  accounts: Map<string, { done: number; total: number }>;
  /** The last failure, while no later conversation has gone through. */
  error: string | null;
}

interface KeyStore {
  get(provider: AiProvider): string | undefined;
  set(provider: AiProvider, key: string): void;
  clear(provider: AiProvider): void;
  saved(): ProviderKeys;
}

/** Stored mail, for a sort that goes past what the lists show. */
export interface StoredMail {
  /** Brings these folders' lists up to date, so their newest mail is stored before it is read. */
  refresh(folders: readonly SortFolder[]): Promise<void>;
  /** The stored rows of an account's folder inside the range. */
  rows(accountId: string, folder: SortFolder, range: SortRange): Promise<MessageSummary[]>;
  /**
   * These messages with their preview, downloaded for those saved from headers alone. One that is gone
   * is left out; one whose preview did not come is still `partial`.
   */
  withPreviews(ids: string[]): Promise<MessageSummary[]>;
  /** The account's whole history has been downloaded: what is stored is all there is. */
  complete(accountId: string): boolean;
  /** This message's preview failed too often: the sort leaves it out. */
  givenUp?(id: string): boolean;
  /** A new sort tries every preview afresh. */
  retryPreviews?(): void;
}

/** Where the unfinished sort is saved. */
export interface SortJobStore {
  get(): SortJob | null;
  set(job: SortJob | null): void;
}

export interface CategorizerDeps {
  store: CategoryStore;
  keys: KeyStore;
  classify: Classifier;
  /** Where mail is sorted; the Vercel AI Gateway when omitted. */
  sortProvider?: () => AiProvider;
  /** Where the AI-enabled features run; the Vercel AI Gateway when omitted. */
  codeProvider?: () => ChatProvider;
  /** The model for the AI-enabled features (reading verification codes); empty means rules only. */
  codeModel?: () => string;
  completion?: () => CompletionSettings;
  /** The model that sorts mail into categories; Jev when omitted. */
  sortModel?: () => string;
  /** One small call to `model` that rejects when it cannot be used (the test of the AI-enabled features model). */
  checkCodeModel?: (provider: ChatProvider, apiKey: string, model: string) => Promise<void>;
  /** Folders whose newly arrived mail is sorted automatically; the Inbox when omitted. */
  sortFolders?: () => readonly SortFolder[];
  /** True while nothing may be classified yet: the setup guide has not started the first sort. */
  sortingHeld?: () => boolean;
  /** How far back newly listed mail is sorted on its own; null or omitted for all that is listed. */
  sortBound?: () => SortRange | null;
  /** Without it no sort of stored mail can run. */
  mail?: StoredMail;
  /** Kept in memory when omitted. */
  job?: SortJobStore;
  /** False while the computer sleeps or has no network: a sort of stored mail waits. */
  online?: () => boolean;
  /** Called, debounced, when new answers are stored, so the UI can refresh its list. */
  onUpdated: () => void;
  now?: () => number;
}

/** How a queued conversation ended: answered, failed, or taken out of the queue before it was asked. */
type Outcome = "done" | "failed" | "dropped";

interface QueueItem {
  key: string;
  message: MessageSummary;
  /** Written to the Log one by one; a sort of older mail writes one line when it ends instead. */
  record: boolean;
  /** Newly listed mail, whose answer the lists should show at once. */
  listed?: boolean;
  /** Who waits to hear how it ended. */
  settle: ((outcome: Outcome) => void)[];
}

/** A conversation an unfinished sort has still to send. */
interface Waiting {
  key: string;
  id: string;
  accountId: string;
  date: number;
}

/** The conversation a message belongs to; replies share it, which is how they inherit a category. */
function threadKey(message: MessageSummary): string {
  return `${message.accountId}:${message.threadId}`;
}

/** Sender and subject, for the event journal's private (encrypted) field. */
function describeMessage(message: MessageSummary): string {
  const sender = message.from.name || message.from.email;
  return `${message.subject || "(no subject)"} — ${sender}`;
}

function snapshot(run: SortRun, finished: boolean): SortProgress {
  return {
    done: run.done,
    total: run.total,
    accounts: [...run.accounts].map(([accountId, counts]) => ({ accountId, ...counts })),
    finished,
    error: run.error,
  };
}

function memoryJobStore(): SortJobStore {
  let held: SortJob | null = null;
  return { get: () => held, set: (job) => void (held = job) };
}

/** The messages of a listed batch that may be sorted on their own. */
function withinBound(messages: readonly MessageSummary[], bound: SortRange | null): (message: MessageSummary) => boolean {
  if (bound === null || bound.kind === "all") return () => true;
  if (bound.kind === "since") {
    const start = rangeStart(bound);
    return (message) => Date.parse(message.date) >= start;
  }
  const newest = new Set<string>();
  const taken = new Map<string, number>();
  for (const message of [...messages].sort((a, b) => Date.parse(b.date) - Date.parse(a.date))) {
    const count = taken.get(message.accountId) ?? 0;
    if (count >= bound.count) continue;
    taken.set(message.accountId, count + 1);
    newest.add(message.id);
  }
  return (message) => newest.has(message.id);
}

/**
 * Decides which of the user's categories each conversation belongs to.
 *
 * A conversation is classified once, when its first message arrives: Jev answers a Choice question
 * over the user's categories, the answer is stored per conversation, and every later message in
 * that conversation (a reply) simply inherits it, so replies never cost a model call. Until the
 * answer arrives, or when no AI key is set, a rule-based guess from the mail headers keeps the
 * list organized.
 *
 * Newly listed mail is queued by `apply`. A sort of stored mail (`startSort`) walks what is on this
 * computer, however old, and feeds the same queue a few at a time. It is saved, so it carries on
 * after a restart, and an old answer stays until a new one replaces it.
 */
export class Categorizer {
  private readonly queue = new Map<string, QueueItem>();
  private readonly running = new Map<string, QueueItem>();
  private lastError: string | null = null;
  private failures = 0;
  private pausedUntil = 0;
  private notifyTimer: NodeJS.Timeout | null = null;
  private notifyAt = 0;
  /** Bumped when a sort starts, so answers that were in flight are discarded rather than stored. */
  private generation = 0;
  /** The progress of the unfinished sort, and how the last one ended. */
  private run: SortRun | null = null;
  private lastRun: SortProgress | null = null;
  private readonly jobs: SortJobStore;
  /** Bumped when the sort is replaced or stopped, so work for the previous one ends. */
  private epoch = 0;
  /** What the sort has still to send; null until its mail is read. */
  private waiting: Waiting[] | null = null;
  private working = false;
  /** Part of the sort waits for a preview that has not come. */
  private heldBack = false;
  private workTimer: NodeJS.Timeout | null = null;
  /** When the sort last read what is stored. */
  private collectedAt: number | null = null;
  /** Conversations answered since start, to tell a failing conversation from a failing provider. */
  private successes = 0;
  private readonly strikes = new Map<string, { count: number; successes: number }>();

  constructor(private readonly deps: CategorizerDeps) {
    this.jobs = deps.job ?? memoryJobStore();
  }

  private newMailFolders(): readonly SortFolder[] {
    return this.deps.sortFolders?.() ?? ["inbox"];
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private held(): boolean {
    return this.deps.sortingHeld?.() ?? false;
  }

  private sortProvider(): AiProvider {
    return this.deps.sortProvider?.() ?? "vercel";
  }

  private codeProvider(): ChatProvider {
    return this.deps.codeProvider?.() ?? "vercel";
  }

  /** A key, nothing holding the first sort, and not waiting after a failure. */
  private ready(): boolean {
    return Boolean(this.deps.keys.get(this.sortProvider())) && !this.held() && this.now() >= this.pausedUntil;
  }

  state(): CategoryState {
    const keys = this.deps.keys.saved();
    return {
      categories: this.deps.store.categories(),
      ai: {
        configured: keys[this.sortProvider()],
        sortProvider: this.sortProvider(),
        codeProvider: this.codeProvider(),
        codeConfigured: keys[this.codeProvider()],
        keys,
        model: this.deps.sortModel?.() ?? DEFAULT_SORT_MODELS[this.sortProvider()],
        codeModel: this.deps.codeModel?.() ?? DEFAULT_CODE_MODELS[this.codeProvider()],
        sortFolders: [...this.newMailFolders()],
        held: this.held(),
        completion: this.deps.completion?.() ?? { ...DEFAULT_COMPLETION },
        lastError: this.lastError,
        pending: this.queue.size + this.running.size,
        sorting: this.run ? snapshot(this.run, false) : this.lastRun,
        job: this.jobs.get()?.range ?? null,
      },
    };
  }

  /** Forgets the categories of a removed account's conversations. */
  dropAccount(accountId: string): void {
    this.dropQueue((item) => item.message.accountId === accountId);
    if (this.waiting) this.waiting = this.waiting.filter((item) => item.accountId !== accountId);
    const job = this.jobs.get();
    if (job?.accounts.includes(accountId)) this.jobs.set({ ...job, accounts: job.accounts.filter((id) => id !== accountId) });
    this.deps.store.dropAccount(accountId);
  }

  /** How many conversations are filed under a category that `categories` no longer has. */
  countDeleted(categories: readonly Category[]): number {
    return this.deps.store.countNotIn(new Set(categories.map((category) => category.id)));
  }

  /**
   * Replaces the categories. Throws the first problem found so the editor can show it.
   * Conversations filed under a deleted category go back to the classifier on the next refresh,
   * unless `orphans` is "none": then they are filed under no category and nothing is sorted.
   */
  saveCategories(categories: Category[], options?: SaveCategoriesOptions): CategoryState {
    if (options?.expected && !sameCategories(this.deps.store.categories(), options.expected)) {
      throw new Error("Categories changed meanwhile. Run minimail categories again.");
    }
    const problems = categoryProblems(categories);
    if (problems.length > 0) throw new Error(problems[0]);
    this.deps.store.setCategories(categories);
    const ids = new Set(categories.map((category) => category.id));
    if (options?.orphans === "none") {
      this.deps.store.moveNotInToNone(ids, this.now());
    } else {
      // A conversation the user put in a category that is now gone goes back to the classifier.
      this.deps.store.dropManualNotIn(ids);
    }
    this.dropQueue();
    this.scheduleUpdate();
    return this.state();
  }

  setKey(provider: AiProvider, key: string): CategoryState {
    this.deps.keys.set(provider, key);
    if (provider === this.sortProvider()) this.retrySorting();
    this.scheduleUpdate();
    return this.state();
  }

  clearKey(provider: AiProvider): CategoryState {
    this.deps.keys.clear(provider);
    if (provider === this.sortProvider()) {
      this.dropQueue();
      this.lastError = null;
    }
    this.scheduleUpdate();
    return this.state();
  }

  /** The sorting provider changed: its answers (and failures) are a fresh start, and the old queue is dropped. */
  sortProviderChanged(): CategoryState {
    this.dropQueue();
    this.retrySorting();
    this.scheduleUpdate();
    return this.state();
  }

  /** The first sort was held or started: lists are asked for again, which is what queues the mail. */
  sortingHeldChanged(): CategoryState {
    this.scheduleUpdate();
    this.resume();
    return this.state();
  }

  /** Forgets the last failure and the pause it caused, so the next refresh tries again. */
  private retrySorting(): void {
    this.lastError = null;
    this.failures = 0;
    this.pausedUntil = 0;
    if (this.run) this.run.error = null;
    this.resume();
  }

  /**
   * One real call to `model` (the one in the settings field, saved or not), so a wrong key, a wrong
   * model id or a network problem shows up immediately. Testing the saved sorting model also
   * clears or sets the "last sorting attempt failed" note; testing anything else leaves it alone.
   */
  async testModel(purpose: ModelPurpose, model: string): Promise<void> {
    const provider = purpose === "features" ? this.codeProvider() : this.sortProvider();
    const key = this.deps.keys.get(provider);
    if (!key) throw new Error(`No ${PROVIDER_LABELS[provider]} key is set.`);
    if (purpose === "features") {
      if (!model) throw new Error("No model is set: AI-enabled features are off.");
      try {
        await (this.deps.checkCodeModel ?? (async () => {}))(this.codeProvider(), key, model);
      } catch (error) {
        throw new Error(describeAiError(error, provider));
      }
      return;
    }

    const savedModel = this.deps.sortModel?.() ?? DEFAULT_SORT_MODELS[provider];
    const forSaved = model === savedModel;
    try {
      await this.deps.classify(
        {
          from: { name: "Acme", email: "no-reply@acme.example" },
          subject: "Your Acme verification code",
          preview: "Use this code to finish signing in. It expires in ten minutes.",
          signal: "notification",
        },
        this.deps.store.categories(),
        { model },
      );
      if (forSaved) {
        this.lastError = null;
        this.failures = 0;
        this.pausedUntil = 0;
      }
    } catch (error) {
      const message = describeAiError(error, provider);
      if (forSaved) this.lastError = message;
      throw new Error(message);
    }
  }

  /**
   * Sorts stored mail: every conversation in the job's folders and range that has no answer, or, for
   * a "sort again" (`redoBefore`), whose answer is older. It replaces any sort not finished yet.
   */
  startSort(job: SortJob): void {
    this.generation += 1;
    this.epoch += 1;
    this.dropQueue();
    this.pausedUntil = 0;
    this.lastError = null;
    this.waiting = null;
    this.collectedAt = null;
    this.heldBack = false;
    this.strikes.clear();
    this.deps.mail?.retryPreviews?.();
    this.jobs.set(job);
    this.run = { done: 0, total: 0, accounts: new Map(), error: null };
    this.lastRun = null;
    this.scheduleUpdate();
    this.resume();
  }

  /** Gives up the unfinished sort; what it answered stays. Returns false when there was none. */
  stopSort(): boolean {
    if (!this.jobs.get()) return false;
    this.epoch += 1;
    this.jobs.set(null);
    this.waiting = null;
    this.dropQueue((item) => item.settle.length > 0);
    this.finishRun();
    this.scheduleUpdate();
    return true;
  }

  /**
   * Carries on the unfinished sort, if there is one: at start, after waking, and as older mail
   * arrives. `now` reads what is stored again even if it was just read.
   */
  resume(now = false): void {
    if (now) this.collectedAt = null;
    void this.work();
  }

  /** Whether a conversation (`accountId:threadId`) would be sent: no usable answer, or one from before `redoBefore`. */
  needsSorting(key: string, redoBefore: number | null, known = this.knownCategories()): boolean {
    const stored = this.deps.store.classification(key);
    if (!stored) return true;
    if (stored.manual) return false;
    if (stored.categoryId !== null && !known.has(stored.categoryId)) return true;
    return redoBefore !== null && stored.at < redoBefore;
  }

  private knownCategories(): Set<string> {
    return new Set(this.deps.store.categories().map((category) => category.id));
  }

  /**
   * Files conversations (keys are `accountId:threadId`) under a category the user chose, or under
   * none (`null`). Such a choice is final: sorting again, new replies and a changed key leave it alone.
   */
  assign(keys: readonly string[], categoryId: string | null): CategoryState {
    if (categoryId !== null && !this.deps.store.categories().some((category) => category.id === categoryId)) {
      throw new Error("That category no longer exists.");
    }
    const at = this.now();
    for (const key of keys) {
      const queued = this.queue.get(key);
      this.queue.delete(key);
      this.deps.store.setClassification(key, { categoryId, probability: 1, at, manual: true });
      queued?.settle.forEach((settle) => settle("done"));
    }
    this.scheduleUpdate();
    return this.state();
  }

  /**
   * A merge: when the main conversation has no category chosen by hand and one that joined it has, the
   * main one takes it. Returns what was copied (and the answer it replaced), or null when nothing was.
   */
  adoptHandPicked(mainKey: string, fromKeys: readonly string[]): ThreadLinkChange["adopted"] | null {
    const own = this.deps.store.classification(mainKey);
    if (own?.manual) return null;
    for (const key of fromKeys) {
      const picked = this.deps.store.classification(key);
      if (!picked?.manual) continue;
      if (picked.categoryId !== null && !this.deps.store.categories().some((category) => category.id === picked.categoryId)) continue;
      this.assign([mainKey], picked.categoryId);
      return {
        key: mainKey,
        categoryId: picked.categoryId,
        ...(own ? { previous: { categoryId: own.categoryId, probability: own.probability, at: own.at } } : {}),
      };
    }
    return null;
  }

  /** Takes back what `adoptHandPicked` copied, while the main conversation still has that answer. */
  releaseAdopted(adopted: NonNullable<ThreadLinkChange["adopted"]>): void {
    const stored = this.deps.store.classification(adopted.key);
    if (!stored?.manual || stored.categoryId !== adopted.categoryId) return;
    if (adopted.previous) this.deps.store.setClassification(adopted.key, adopted.previous);
    else this.deps.store.removeClassification(adopted.key);
    this.scheduleUpdate();
  }

  /** The category each message has now, without asking for any to be sorted: for search results, however old. */
  label<T extends MessageSummary>(messages: readonly T[]): T[] {
    const categories = this.deps.store.categories();
    const known = new Set(categories.map((category) => category.id));
    return messages.map((message) => {
      if (message.folder === "sent" || message.folder === "drafts") return message;
      const stored = this.deps.store.classification(threadKey(message));
      const valid = stored && (stored.categoryId === null || known.has(stored.categoryId));
      return { ...message, categoryId: valid ? stored.categoryId : ruleBasedCategoryId(message.signal, categories) };
    });
  }

  /**
   * Fills in `categoryId` for a freshly listed batch and queues whatever still needs the model.
   * Mail in the chosen folders (the Inbox by default) is classified, as far back as the choice made
   * in the setup guide; the rest shows answers that already exist.
   */
  apply(messages: MessageSummary[], folder: MailFolder): MessageSummary[] {
    if (folder === "sent" || folder === "drafts") return messages;

    const categories = this.deps.store.categories();
    const known = new Set(categories.map((category) => category.id));
    const canClassify = this.ready() && (this.newMailFolders() as readonly MailFolder[]).includes(folder);
    const inBound = withinBound(messages, this.deps.sortBound?.() ?? null);

    const oldestUnclassified = new Map<string, MessageSummary>();
    const result = messages.map((message) => {
      const key = threadKey(message);
      const stored = this.deps.store.classification(key);
      if (stored && (stored.categoryId === null || known.has(stored.categoryId))) {
        return { ...message, categoryId: stored.categoryId };
      }
      // Nothing is sorted without its preview: it is queued once a list has it.
      const wanted = canClassify && inBound(message) && !message.partial;
      if (wanted) {
        const current = oldestUnclassified.get(key);
        if (!current || Date.parse(message.date) < Date.parse(current.date)) oldestUnclassified.set(key, message);
      }
      const sorting = wanted || this.queue.has(key) || this.running.has(key);
      return {
        ...message,
        categoryId: ruleBasedCategoryId(message.signal, categories),
        ...(sorting ? { sorting: true } : {}),
      };
    });

    for (const [key, message] of oldestUnclassified) this.enqueue({ key, message, record: true, listed: true, settle: [] });
    return result;
  }

  /** Adds to the queue. A conversation already waiting or being asked about just gains the listener. */
  private enqueue(item: QueueItem): void {
    const present = this.queue.get(item.key) ?? this.running.get(item.key);
    if (present) {
      present.settle.push(...item.settle);
      present.listed ||= item.listed;
      return;
    }
    // The cap is for newly listed mail: a sort of stored mail only ever adds a few at a time.
    if (item.settle.length === 0 && this.queue.size >= MAX_QUEUE) return;
    this.queue.set(item.key, item);
    this.pump();
  }

  /** Takes conversations out of the queue; whoever waits for one hears it was dropped. */
  private dropQueue(wanted: (item: QueueItem) => boolean = () => true): void {
    for (const [key, item] of [...this.queue]) {
      if (!wanted(item)) continue;
      this.queue.delete(key);
      item.settle.forEach((settle) => settle("dropped"));
    }
  }

  private pump(): void {
    while (this.running.size < CONCURRENCY && this.queue.size > 0) {
      const next = this.queue.values().next().value as QueueItem;
      this.queue.delete(next.key);
      this.running.set(next.key, next);
      void this.classifyOne(next).then((outcome) => {
        this.running.delete(next.key);
        next.settle.forEach((settle) => settle(outcome));
        this.pump();
      });
    }
  }

  private async classifyOne(item: QueueItem): Promise<Outcome> {
    const { key, message, record } = item;
    const generation = this.generation;
    try {
      const outcome = await this.deps.classify(
        {
          from: message.from,
          subject: message.subject,
          preview: message.snippet,
          signal: message.signal,
        },
        this.deps.store.categories(),
      );
      if (generation !== this.generation) return "dropped";
      this.successes += 1;
      // The user may have chosen a category while the model was thinking: their choice wins.
      if (this.deps.store.classification(key)?.manual) return "done";
      this.deps.store.setClassification(key, {
        categoryId: outcome.categoryId,
        probability: outcome.probability,
        at: this.now(),
      });
      this.lastError = null;
      this.failures = 0;
      if (this.run) this.run.error = null;
      if (record) {
        // Remembered so a conversation that ended up uncategorized can always be explained.
        const name = this.deps.store.categories().find((category) => category.id === outcome.categoryId)?.name;
        recordInfo(
          "sorting",
          name ? `Sorted into ${name}` : "Sorted as no category",
          `Jev was ${Math.round(outcome.probability * 100)}% sure.`,
          { context: describeMessage(message), accountId: message.accountId },
        );
      }
      this.scheduleUpdate(item.listed ? NOTIFY_DELAY_MS : JOB_NOTIFY_DELAY_MS);
      return "done";
    } catch (error) {
      if (generation !== this.generation) return "dropped";
      this.lastError = describeAiError(error, this.sortProvider());
      // A model that could not be reached, or did not answer in time, is asked again after the pause.
      const report = isWrappedConnectionError(error) ? reportWarning : reportError;
      report("sorting", "Could not sort an email", this.lastError, {
        context: describeMessage(message),
        accountId: message.accountId,
      });
      if (this.run) this.run.error = this.lastError;
      const pauseMs = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
      this.pausedUntil = this.now() + pauseMs;
      this.failures += 1;
      recordInfo("sorting", "Sorting paused after a failure", `New mail uses its header-based category until it retries in ${Math.round(pauseMs / 1000)} s.`);
      // Stop spending calls on a key that is failing; the next refresh after the pause tries again.
      this.dropQueue();
      this.scheduleUpdate();
      return "failed";
    }
  }

  private canWork(): boolean {
    return this.ready() && (this.deps.online?.() ?? true);
  }

  /** One pass over the unfinished sort: read what is stored, then send it a few conversations at a time. */
  private async work(): Promise<void> {
    const mail = this.deps.mail;
    const job = this.jobs.get();
    if (!mail || !job || this.working) return;
    if (this.workTimer) clearTimeout(this.workTimer);
    this.workTimer = null;
    const epoch = this.epoch;
    const current = () => epoch === this.epoch;
    this.working = true;
    try {
      if (!this.canWork()) return;
      if (!this.waiting) {
        // Reading everything stored is not free: not again right after the last time.
        const rest = this.heldBack ? HELD_BACK_MS : JOB_RETRY_MS;
        if (this.collectedAt !== null && this.now() - this.collectedAt < rest) return;
        this.collectedAt = this.now();
        this.heldBack = false;
        await mail.refresh(job.folders);
        const found = await this.collect(mail, job);
        if (!current()) return;
        this.waiting = found;
        this.count(found);
      }
      while (current() && this.canWork() && this.waiting.length > 0) {
        const batch = this.waiting.splice(0, PREVIEW_BATCH);
        const rows = new Map((await mail.withPreviews(batch.map((item) => item.id))).map((row) => [row.id, row]));
        const sendable = batch.filter((item) => {
          if (!rows.get(item.id)?.partial) return true;
          // Never sent without its preview: it stays for a later pass, unless it was given up on.
          if (!mail.givenUp?.(item.id)) this.heldBack = true;
          this.tally(item, false);
          return false;
        });
        for (let from = 0; from < sendable.length; from += CONCURRENCY) {
          if (!current()) return;
          if (!this.canWork()) {
            this.waiting.unshift(...sendable.slice(from));
            break;
          }
          await Promise.all(sendable.slice(from, from + CONCURRENCY).map((item) => this.send(job, item, rows.get(item.id))));
        }
      }
      if (current() && this.waiting.length === 0) this.endPass(mail, this.jobs.get() ?? job);
    } catch (error) {
      reportError("sorting", "Could not sort the stored mail", error);
    } finally {
      this.working = false;
      // A sort started while this one was ending begins at once; an unfinished one is looked at later.
      if (!current()) this.resume();
      else if (this.jobs.get()) this.workLater();
    }
  }

  private workLater(): void {
    if (this.workTimer) clearTimeout(this.workTimer);
    const pause = this.pausedUntil - this.now();
    this.workTimer = setTimeout(() => void this.work(), pause > 0 ? pause : JOB_RETRY_MS);
    this.workTimer.unref?.();
  }

  /** The conversations the job still has to send, newest first, each by its oldest message. */
  private async collect(mail: StoredMail, job: SortJob): Promise<Waiting[]> {
    const known = this.knownCategories();
    const found = new Map<string, Waiting>();
    const skip = new Set<string>();
    let seen = 0;
    for (const accountId of job.accounts) {
      for (const folder of job.folders) {
        for (const message of await mail.rows(accountId, folder, job.range)) {
          if (++seen % COLLECT_BATCH === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          // Another message of the conversation may still have a preview to go by.
          if (message.partial && mail.givenUp?.(message.id)) continue;
          const key = threadKey(message);
          if (skip.has(key)) continue;
          const date = Date.parse(message.date);
          const held = found.get(key);
          if (held) {
            if (date < held.date) found.set(key, { key, id: message.id, accountId, date });
          } else if (this.needsSorting(key, job.redoBefore, known) && (this.strikes.get(key)?.count ?? 0) < MAX_FAILURES_EACH) {
            found.set(key, { key, id: message.id, accountId, date });
          } else {
            skip.add(key);
          }
        }
      }
    }
    return [...found.values()].sort((a, b) => b.date - a.date);
  }

  /** Adds what was found to the progress shown. */
  private count(found: readonly Waiting[]): void {
    if (found.length === 0) return;
    this.run ??= { done: 0, total: 0, accounts: new Map(), error: null };
    for (const { accountId } of found) {
      this.run.total += 1;
      const account = this.run.accounts.get(accountId) ?? { done: 0, total: 0 };
      account.total += 1;
      this.run.accounts.set(accountId, account);
    }
    this.scheduleUpdate();
  }

  private tally(item: Waiting, done: boolean): void {
    const account = this.run?.accounts.get(item.accountId);
    if (!this.run || !account) return;
    if (done) {
      this.run.done += 1;
      account.done += 1;
    } else {
      this.run.total -= 1;
      account.total -= 1;
    }
  }

  /** Asks about one conversation of the sort and files what came of it. */
  private async send(job: SortJob, item: Waiting, message: MessageSummary | undefined): Promise<void> {
    const epoch = this.epoch;
    // Gone from this computer since it was read: nothing to count.
    if (!message) return this.tally(item, false);
    // Answered meanwhile (newly listed mail, or by hand).
    if (!this.needsSorting(item.key, job.redoBefore)) return this.tally(item, true);
    const outcome = await new Promise<Outcome>((settle) =>
      this.enqueue({ key: item.key, message, record: !reachesBack(job.range), settle: [settle] }),
    );
    if (epoch !== this.epoch) return;
    if (outcome === "done") return this.tally(item, true);
    if (outcome === "failed") {
      const strike = this.strikes.get(item.key);
      // Only a failure with other conversations answered in between counts against this one.
      const count = !strike ? 1 : this.successes > strike.successes ? strike.count + 1 : strike.count;
      this.strikes.set(item.key, { count, successes: this.successes });
      if (count >= MAX_FAILURES_EACH) return this.tally(item, false);
      this.waiting?.push(item);
      return;
    }
    this.waiting?.unshift(item);
  }

  /** Everything read has been dealt with: the sort ends, unless older mail is still on its way. */
  private endPass(mail: StoredMail, job: SortJob): void {
    this.waiting = null;
    if (this.heldBack || (reachesBack(job.range) && job.accounts.some((accountId) => !mail.complete(accountId)))) return;
    this.epoch += 1;
    this.jobs.set(null);
    const done = this.run?.done ?? 0;
    if (reachesBack(job.range) && done > 0) {
      recordInfo("sorting", `Sorted ${done === 1 ? "a stored conversation" : `${done} stored conversations`}`);
    }
    this.finishRun();
    this.scheduleUpdate();
  }

  /** Ends the progress shown, remembering how far it got so the UI can show the outcome. */
  private finishRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    this.lastRun = snapshot(run, true);
  }

  /** Tells the page after `delay`, or sooner if something already waiting asked for sooner. */
  private scheduleUpdate(delay = NOTIFY_DELAY_MS): void {
    const at = Date.now() + delay;
    if (this.notifyTimer) {
      if (this.notifyAt <= at) return;
      clearTimeout(this.notifyTimer);
    }
    this.notifyAt = at;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.deps.onUpdated();
    }, delay);
  }
}
