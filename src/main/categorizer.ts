import { categoryProblems, ruleBasedCategoryId } from "@shared/categories";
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
/** Conversations waiting at most; the rest are picked up by the next refresh. */
const MAX_QUEUE = 200;
const NOTIFY_DELAY_MS = 500;
/** How long to stop calling the provider after repeated failures, growing each time. */
const BACKOFF_MS = [30_000, 120_000, 600_000];
/**
 * A "sort again" run ends once nothing has been waiting for this long: accounts list their mail
 * one after another, so the next account's conversations may still be about to arrive.
 */
const RUN_IDLE_MS = 4_000;
/** ...or this long when nothing at all was queued (nothing to sort, or the lists are slow). */
const RUN_EMPTY_MS = 15_000;

interface SortRun {
  done: number;
  total: number;
  accounts: Map<string, { done: number; total: number }>;
  timer: NodeJS.Timeout | null;
}

interface KeyStore {
  get(provider: AiProvider): string | undefined;
  set(provider: AiProvider, key: string): void;
  clear(provider: AiProvider): void;
  saved(): ProviderKeys;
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
  /** Called, debounced, when new answers are stored, so the UI can refresh its list. */
  onUpdated: () => void;
  now?: () => number;
}

interface QueueItem {
  key: string;
  message: MessageSummary;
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

function snapshot(run: SortRun, finished: boolean, error: string | null): SortProgress {
  return {
    done: run.done,
    total: run.total,
    accounts: [...run.accounts].map(([accountId, counts]) => ({ accountId, ...counts })),
    finished,
    error,
  };
}

/**
 * Decides which of the user's categories each conversation belongs to.
 *
 * A conversation is classified once, when its first message arrives: Jev answers a Choice question
 * over the user's categories, the answer is stored per conversation, and every later message in
 * that conversation (a reply) simply inherits it, so replies never cost a model call. Until the
 * answer arrives, or when no AI key is set, a rule-based guess from the mail headers keeps the
 * list organized.
 */
export class Categorizer {
  private readonly queue = new Map<string, QueueItem>();
  private readonly running = new Set<string>();
  private lastError: string | null = null;
  private failures = 0;
  private pausedUntil = 0;
  private notifyTimer: NodeJS.Timeout | null = null;
  /** Bumped by `reclassify` so answers that were in flight are discarded rather than stored. */
  private generation = 0;
  /** The "sort mail again" in progress, and how the last one ended. */
  private run: SortRun | null = null;
  private lastRun: SortProgress | null = null;
  /**
   * Set by a "sort again since a date": conversations with mail from `since` on are sorted once
   * more unless their answer is newer than `startedAt`. Their old answer stays visible meanwhile.
   */
  private resort: { since: number; startedAt: number } | null = null;
  /** Folders the current "sort again" run covers; outside a run, only the Inbox is classified. */
  private sortFolders = new Set<MailFolder>();

  constructor(private readonly deps: CategorizerDeps) {}

  private newMailFolders(): readonly SortFolder[] {
    return this.deps.sortFolders?.() ?? ["inbox"];
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private sortProvider(): AiProvider {
    return this.deps.sortProvider?.() ?? "vercel";
  }

  private codeProvider(): ChatProvider {
    return this.deps.codeProvider?.() ?? "vercel";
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
        completion: this.deps.completion?.() ?? { ...DEFAULT_COMPLETION },
        lastError: this.lastError,
        pending: this.queue.size + this.running.size,
        sorting: this.run ? snapshot(this.run, false, null) : this.lastRun,
      },
    };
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
    this.queue.clear();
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
      this.queue.clear();
      this.lastError = null;
    }
    this.scheduleUpdate();
    return this.state();
  }

  /** The sorting provider changed: its answers (and failures) are a fresh start, and the old queue is dropped. */
  sortProviderChanged(): CategoryState {
    this.queue.clear();
    this.retrySorting();
    this.scheduleUpdate();
    return this.state();
  }

  /** Forgets the last failure and the pause it caused, so the next refresh tries again. */
  private retrySorting(): void {
    this.lastError = null;
    this.failures = 0;
    this.pausedUntil = 0;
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
   * Sorts mail again with the current criteria on the next refresh: everything (answers are
   * forgotten), or only conversations with mail from `since` (epoch ms) on. `folders` are the
   * folders this run covers. Everything-in-the-Inbox forgets all answers; any other choice
   * keeps old answers visible and sorts the chosen folders' conversations once more.
   */
  reclassify(since: number | null = null, folders: readonly MailFolder[] = ["inbox"]): void {
    this.generation += 1;
    this.sortFolders = new Set(folders);
    this.queue.clear();
    if (since === null && this.sortFolders.has("inbox")) {
      this.deps.store.clearClassifications();
      this.resort = null;
    } else {
      this.resort = { since: since ?? 0, startedAt: this.now() };
    }
    this.pausedUntil = 0;
    this.finishRun(null);
    this.lastRun = null;
    this.run = { done: 0, total: 0, accounts: new Map(), timer: null };
    this.armRunTimer();
    this.scheduleUpdate();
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
      this.queue.delete(key);
      this.deps.store.setClassification(key, { categoryId, probability: 1, at, manual: true });
    }
    this.scheduleUpdate();
    return this.state();
  }

  /** Ends the current run, remembering how far it got so the UI can show the outcome. */
  private finishRun(error: string | null): void {
    const run = this.run;
    if (!run) return;
    if (run.timer) clearTimeout(run.timer);
    this.run = null;
    this.sortFolders.clear();
    this.lastRun = snapshot(run, true, error);
  }

  /** How many conversations in `messages` a sort since `since` (epoch ms, null for all) would classify. */
  countToSort(messages: readonly MessageSummary[], since: number | null): number {
    const keys = new Set<string>();
    for (const message of messages) {
      if (since !== null && Date.parse(message.date) < since) continue;
      const key = threadKey(message);
      if (this.deps.store.classification(key)?.manual) continue;
      keys.add(key);
    }
    return keys.size;
  }

  /** Starts the countdown to "finished"; any new queued conversation cancels it. */
  private armRunTimer(): void {
    const run = this.run;
    if (!run) return;
    if (run.timer) clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      if (this.run === run) this.finishRun(null);
    }, run.total === 0 ? RUN_EMPTY_MS : RUN_IDLE_MS);
    run.timer.unref?.();
  }

  /**
   * Fills in `categoryId` for a freshly listed batch and queues whatever still needs the model.
   * New mail in the chosen folders (the Inbox by default) is classified, and so are the folders a running "sort again" covers;
   * other folders show answers that already exist.
   */
  apply(messages: MessageSummary[], folder: MailFolder): MessageSummary[] {
    if (folder === "sent" || folder === "drafts") return messages;

    const categories = this.deps.store.categories();
    const known = new Set(categories.map((category) => category.id));
    const ready = Boolean(this.deps.keys.get(this.sortProvider())) && this.now() >= this.pausedUntil;
    const inRun = this.run !== null && this.sortFolders.has(folder);
    // New mail is classified in the folders the user chose; others only while a run covers them.
    const canClassify = ready && ((this.newMailFolders() as readonly MailFolder[]).includes(folder) || inRun);
    const canRedo = ready && inRun;

    // Conversations a "since a date" run still has to redo: recent mail, answer older than the run.
    const redo = new Set<string>();
    const resort = canRedo ? this.resort : null;
    if (resort) {
      for (const message of messages) {
        if (Date.parse(message.date) < resort.since) continue;
        const key = threadKey(message);
        const stored = this.deps.store.classification(key);
        if (stored && !stored.manual && stored.at < resort.startedAt) redo.add(key);
      }
    }

    const oldestUnclassified = new Map<string, MessageSummary>();
    const wanted = (key: string, message: MessageSummary) => {
      const current = oldestUnclassified.get(key);
      if (!current || Date.parse(message.date) < Date.parse(current.date)) {
        oldestUnclassified.set(key, message);
      }
    };
    const result = messages.map((message) => {
      const key = threadKey(message);
      const stored = this.deps.store.classification(key);
      if (stored && (stored.categoryId === null || known.has(stored.categoryId))) {
        if (redo.has(key) && !stored.manual) wanted(key, message);
        return { ...message, categoryId: stored.categoryId };
      }
      if (canClassify) wanted(key, message);
      const sorting = canClassify || this.queue.has(key) || this.running.has(key);
      return {
        ...message,
        categoryId: ruleBasedCategoryId(message.signal, categories),
        ...(sorting ? { sorting: true } : {}),
      };
    });

    for (const [key, message] of oldestUnclassified) this.enqueue({ key, message });
    return result;
  }

  private enqueue(item: QueueItem): void {
    if (this.queue.has(item.key) || this.running.has(item.key)) return;
    if (this.queue.size >= MAX_QUEUE) return;
    this.queue.set(item.key, item);
    if (this.run) {
      this.run.total += 1;
      const accountId = item.message.accountId;
      const account = this.run.accounts.get(accountId) ?? { done: 0, total: 0 };
      account.total += 1;
      this.run.accounts.set(accountId, account);
      if (this.run.timer) clearTimeout(this.run.timer);
      this.run.timer = null;
    }
    this.pump();
  }

  private pump(): void {
    while (this.running.size < CONCURRENCY && this.queue.size > 0) {
      const next = this.queue.values().next().value as QueueItem;
      this.queue.delete(next.key);
      this.running.add(next.key);
      void this.classifyOne(next).finally(() => {
        this.running.delete(next.key);
        this.pump();
        if (this.queue.size === 0 && this.running.size === 0) this.armRunTimer();
      });
    }
  }

  private async classifyOne({ key, message }: QueueItem): Promise<void> {
    const generation = this.generation;
    const run = this.run;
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
      if (generation !== this.generation) return;
      // The user may have chosen a category while the model was thinking: their choice wins.
      if (this.deps.store.classification(key)?.manual) return;
      this.deps.store.setClassification(key, {
        categoryId: outcome.categoryId,
        probability: outcome.probability,
        at: this.now(),
      });
      this.lastError = null;
      this.failures = 0;
      // Remembered so a conversation that ended up uncategorized can always be explained.
      const name = this.deps.store.categories().find((category) => category.id === outcome.categoryId)?.name;
      recordInfo(
        "sorting",
        name ? `Sorted into ${name}` : "Sorted as no category",
        `Jev was ${Math.round(outcome.probability * 100)}% sure.`,
        { context: describeMessage(message), accountId: message.accountId },
      );
      if (run) {
        run.done += 1;
        const account = run.accounts.get(message.accountId);
        if (account) account.done += 1;
      }
      this.scheduleUpdate();
    } catch (error) {
      if (generation !== this.generation) return;
      this.lastError = describeAiError(error, this.sortProvider());
      // A model that could not be reached, or did not answer in time, is asked again after the pause.
      const report = isWrappedConnectionError(error) ? reportWarning : reportError;
      report("sorting", "Could not sort an email", this.lastError, {
        context: describeMessage(message),
        accountId: message.accountId,
      });
      if (run && run === this.run) this.finishRun(this.lastError);
      const pauseMs = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
      this.pausedUntil = this.now() + pauseMs;
      this.failures += 1;
      recordInfo("sorting", "Sorting paused after a failure", `New mail uses its header-based category until it retries in ${Math.round(pauseMs / 1000)} s.`);
      // Stop spending calls on a key that is failing; the next refresh after the pause tries again.
      this.queue.clear();
      this.scheduleUpdate();
    }
  }

  private scheduleUpdate(): void {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      this.deps.onUpdated();
    }, NOTIFY_DELAY_MS);
  }
}
