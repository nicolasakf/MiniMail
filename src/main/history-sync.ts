import { MAIL_WINDOW } from "@shared/mail-window";
import type { HistoryState, MailFolder } from "@shared/types";

import type { MailProvider } from "./providers/types";
import { reportWarning } from "./events";
import { isDownloadLimit, reportSyncFailure } from "./sync-failures";

/** The folders whose history is kept. Pinned is a view of the Inbox, and drafts change under it. */
export const HISTORY_FOLDERS: readonly MailFolder[] = ["inbox", "sent", "archive", "trash", "spam"];
/** How often every folder, shown or not, is listed and caught up in the background. */
export const HISTORY_EVERY_MS = 30 * 60_000;
/** The first run waits for the window to have its own mail. */
export const HISTORY_FIRST_MS = 15_000;
/** A new account waits this long, so the first page of its Inbox is asked for before the whole window. */
export const HISTORY_ADDED_MS = 5_000;
/** A run stopped by sleep or the network is tried again this soon. */
export const HISTORY_RETRY_MS = 60_000;
/** Previews asked for in one command: the connection is free for other work between two. */
export const PREVIEW_BATCH = 25;
/** After a server says its download limit is used up, that account's downloads wait this long. */
export const LIMIT_RETRY_MS = 24 * 60 * 60_000;

export interface HistoryAccount {
  id: string;
  provider: MailProvider;
}

/**
 * Keeps every folder's rows complete in the background: lists each folder (the folders not on screen
 * too, so they never fall far behind) and then downloads whatever of its history is missing. Accounts
 * run side by side and on their own (one added while another downloads does not wait for it), the
 * folders of one account one after another.
 *
 * History first arrives without previews, so all of it is there soon; the previews of every message
 * saved without one follow, newest first. An account whose server says its download limit is used up
 * waits a day and carries on where it was: what is still without a preview is the queue.
 */
export class HistorySync {
  /** The accounts downloading now. */
  private readonly running = new Map<string, Promise<void>>();
  /** Accounts asked for again while downloading: they run once more afterwards. */
  private readonly again = new Set<string>();
  private added: NodeJS.Timeout | null = null;
  private stopped = false;
  private timer: NodeJS.Timeout | null = null;
  private next: NodeJS.Timeout | null = null;
  private readonly progress = new Map<string, { done: number; total: number }>();
  /** Accounts a run has gone through without an interruption or a failure. */
  private readonly whole = new Set<string>();
  private readonly previewing = new Map<string, Promise<void>>();
  private readonly previewProgress = new Map<string, { done: number; total: number }>();
  private readonly folderProgress = new Map<string, { done: number; total: number }>();
  /** Previews asked for since start, so a message the server no longer has is not asked for over and over. */
  private readonly asked = new Set<string>();
  /** Until when each account that reached its server's download limit waits. */
  private readonly limits = new Map<string, number>();
  /** Called when an account's run ends, however it went. */
  onRunEnd: () => void = () => undefined;

  constructor(
    private readonly accounts: () => HistoryAccount[],
    private readonly isOnline: () => boolean,
    private readonly onChange: (state: HistoryState) => void = () => undefined,
    /**
     * Whether older mail is downloaded (the person's choice, read before every step, so turning it off takes effect
     * at once). Off, the newest messages of each folder are still listed; nothing older is asked for, and nothing stored is removed.
     */
    private readonly downloadsOlder: () => boolean = () => true,
  ) {}

  start(): void {
    this.next = setTimeout(() => void this.run(), HISTORY_FIRST_MS);
    this.timer = setInterval(() => void this.run(), HISTORY_EVERY_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.next) clearTimeout(this.next);
    if (this.added) clearTimeout(this.added);
  }

  /** An account was added: its download starts shortly, beside whatever is already running. */
  accountAdded(): void {
    if (this.added) clearTimeout(this.added);
    this.added = setTimeout(() => void this.run(), HISTORY_ADDED_MS);
  }

  /**
   * Nothing more of this account's older mail is coming: it has all been downloaded since MiniMail started, or older
   * mail is not downloaded at all (a sort that reaches back then covers what is stored and ends).
   */
  complete(accountId: string): boolean {
    return !this.downloadsOlder() || this.whole.has(accountId);
  }

  state(): HistoryState {
    return {
      accounts: [
        ...[...this.progress].map(([accountId, value]) => ({ accountId, ...value })),
        ...[...this.previewProgress].map(([accountId, value]) => ({ accountId, ...value, previews: true })),
        ...[...this.folderProgress].map(([accountId, value]) => ({ accountId, ...value, folders: true })),
      ],
    };
  }

  /** A provider is downloading folders it found for the first time (`null` once it is done). */
  importing(accountId: string, progress: { done: number; total: number } | null): void {
    if (progress) this.folderProgress.set(accountId, progress);
    else if (!this.folderProgress.delete(accountId)) return;
    this.onChange(this.state());
  }

  /** The account's server said its download limit is used up less than a day ago. */
  limited(accountId: string): boolean {
    return (this.limits.get(accountId) ?? 0) > Date.now();
  }

  /** Records a download that failed; a used-up limit puts the account's downloads off until tomorrow. */
  reportDownloadFailure(accountId: string, title: string, error: unknown): void {
    if (!isDownloadLimit(error)) return reportSyncFailure(title, error, { accountId });
    this.limits.set(accountId, Date.now() + LIMIT_RETRY_MS);
    reportWarning("sync", "The mail server's download limit was reached; the downloads carry on tomorrow", error, { accountId });
  }

  /** Resolves when the previews being downloaded now are done with. */
  async previewsSettled(): Promise<void> {
    await Promise.all(this.previewing.values());
  }

  /** Runs every account that is not downloading; one that is runs once more when it ends. */
  async run(): Promise<void> {
    if (this.stopped) return;
    await Promise.all(this.accounts().map((account) => this.runAccount(account)));
  }

  private runAccount(account: HistoryAccount): Promise<void> {
    const current = this.running.get(account.id);
    if (current) {
      this.again.add(account.id);
      return current;
    }
    const run = this.fill(account).finally(() => {
      this.running.delete(account.id);
      // Beside the next run, not part of it: previews can take far longer than a run is apart.
      this.startPreviews(account);
      if (!this.again.delete(account.id) || this.stopped) return;
      const next = this.accounts().find((candidate) => candidate.id === account.id);
      if (next) void this.runAccount(next);
    });
    this.running.set(account.id, run);
    return run;
  }

  private async fill({ id, provider }: HistoryAccount): Promise<void> {
    if (!provider.fillHistory) return void this.whole.add(id);
    const present = () => this.accounts().some((account) => account.id === id);
    // Remembered once said no: a folder cut short just stops there, even if the network is back by the end.
    let halted = false;
    const keepGoing = () => {
      const going = !this.stopped && this.isOnline() && present();
      if (!going) halted = true;
      return going;
    };
    // What this account's earlier folders downloaded, so the count only ever grows within a run.
    let before = 0;
    let interrupted = false;
    let failed = false;
    /** Older mail was left out of this run because the person has it off: the account is not downloaded in full. */
    let skipped = false;
    for (const folder of HISTORY_FOLDERS) {
      if (!keepGoing()) {
        interrupted = present();
        break;
      }
      let folderTotal = 0;
      try {
        await provider.list(folder, MAIL_WINDOW);
        // The newest mail above is listed all the same; the older mail waits for the switch, or for the limit to lift.
        if (!this.downloadsOlder()) {
          skipped = true;
          continue;
        }
        if (this.limited(id)) {
          failed = true;
          continue;
        }
        await provider.fillHistory(folder, {
          keepGoing: () => {
            // Turned off in the middle of a folder: it stops there, and what was downloaded stays.
            if (!this.downloadsOlder()) {
              skipped = true;
              return false;
            }
            return keepGoing();
          },
          progress: (done, total) => {
            if (total === 0) return;
            folderTotal = total;
            this.progress.set(id, { done: before + done, total: before + total });
            this.onChange(this.state());
          },
        });
      } catch (error) {
        failed = true;
        this.reportDownloadFailure(id, `Could not download older mail (${folder})`, error);
      }
      before += folderTotal;
    }
    if (this.progress.delete(id)) this.onChange(this.state());
    if (!failed && !halted && !skipped) this.whole.add(id);
    this.onRunEnd();
    if (interrupted && !this.stopped) this.retrySoon();
  }

  private retrySoon(): void {
    if (this.next) clearTimeout(this.next);
    this.next = setTimeout(() => void this.run(), HISTORY_RETRY_MS);
  }

  private startPreviews(account: HistoryAccount): void {
    const { id, provider } = account;
    if (this.stopped || !this.downloadsOlder() || this.previewing.has(id) || !provider.previewsMissing || !provider.fillPreviews) return;
    this.previewing.set(id, this.fillPreviews(account).finally(() => void this.previewing.delete(id)));
  }

  /** Downloads the preview of every message saved without one, folder by folder, newest first. */
  private async fillPreviews({ id, provider }: HistoryAccount): Promise<void> {
    const present = () => this.accounts().some((account) => account.id === id);
    const keepGoing = () => !this.stopped && this.downloadsOlder() && this.isOnline() && present() && !this.limited(id);
    const key = (folder: MailFolder, nativeId: string) => `${id}|${folder}|${nativeId}`;
    try {
      const waiting: { folder: MailFolder; nativeIds: string[] }[] = [];
      for (const folder of HISTORY_FOLDERS) {
        if (!keepGoing()) break;
        const nativeIds = (await provider.previewsMissing!(folder)).filter((nativeId) => !this.asked.has(key(folder, nativeId)));
        if (nativeIds.length > 0) waiting.push({ folder, nativeIds });
      }
      const total = waiting.reduce((sum, { nativeIds }) => sum + nativeIds.length, 0);
      let done = 0;
      for (const { folder, nativeIds } of waiting) {
        for (let from = 0; from < nativeIds.length; from += PREVIEW_BATCH) {
          if (!keepGoing()) {
            // The network or sleep: try again soon. A used-up limit waits for the run that follows it, and a switch turned off does not come back.
            if (!this.stopped && this.downloadsOlder() && present() && !this.limited(id)) this.retrySoon();
            return;
          }
          this.previewProgress.set(id, { done, total });
          this.onChange(this.state());
          const batch = nativeIds.slice(from, from + PREVIEW_BATCH);
          await provider.fillPreviews!(folder, batch, true);
          for (const nativeId of batch) this.asked.add(key(folder, nativeId));
          done += batch.length;
        }
      }
    } catch (error) {
      this.reportDownloadFailure(id, "Could not download previews of older mail", error);
    } finally {
      if (this.previewProgress.delete(id)) this.onChange(this.state());
    }
  }
}
