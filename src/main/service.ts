import { randomUUID } from "node:crypto";

import { MAX_AVATAR_BYTES, normalizeAlias } from "@shared/accounts";
import { buildContactIndex, type ContactEntry, type ContactSource } from "@shared/contacts";
import { makeMessageId, parseMessageId } from "@shared/ids";
import { diffList } from "@shared/list-changes";
import { MAIL_WINDOW } from "@shared/mail-window";
import { FIRST_DATE, olderStep } from "@shared/older-mail";
import { storeLimitBytes, type OfflineSettings } from "@shared/offline";
import type { SortCount } from "@shared/sort-estimate";
import { rangeStart, type SortRange } from "@shared/sort-range";
import type { SnoozeTarget } from "@shared/snooze";
import { MOVE_DESTINATION } from "@shared/threads";
import { verifyOwnCopy } from "@shared/trust";
import type { MergeThreadsRequest, SplitThreadsRequest, ThreadLinkChange } from "@shared/thread-links";
import type {
  Account,
  AccountError,
  AddAccountInput,
  Draft,
  InvitationResponse,
  ListChange,
  ListQuery,
  ListResult,
  MailAction,
  MailActionResult,
  MailFolder,
  MessageDetail,
  MessageSummary,
  SearchRequest,
  SearchResponse,
  UnsubscribeResult,
  SortFolder,
  OlderRequest,
  OlderResponse,
} from "@shared/types";

import {
  refreshAccessToken,
  signInWithGoogle,
  signInWithMicrosoft,
  type OAuthConfig,
  type OAuthIdentity,
  type OAuthTokens,
} from "./oauth";
import type { BodyPrefetcher } from "./body-prefetch";
import type { BodyStore } from "./body-store";
import type { Categorizer } from "./categorizer";
import { sniffImage } from "./logos/icon-finder";
import type { InvitationAnswers } from "./invitation-answers";
import { scopeOf, type MailSearch, type StoredScope } from "./mail-search";
import type { PreviewFailure, RowStore } from "./row-store";
import type { HistoryAccount } from "./history-sync";
import { GraphProvider } from "./providers/graph";
import { ImapProvider } from "./providers/imap";
import type { SummaryStore } from "./providers/summary-cache";
import { ThreadLinks } from "./thread-links";
import { describeError, type AttachmentFile, type BodyView, type MailAuth, type MailProvider } from "./providers/types";
import { recordAction, recordInfo, reportError } from "./events";
import { isConnectionError, reportSyncFailure } from "./sync-failures";
import { perfLog, perfTime } from "./perf";
import { unsubscribeFrom } from "./unsubscribe";
import type { AccountSecret, AccountStore } from "./store";

/** How long a sort waits before asking again for a preview that did not come. */
const PREVIEW_RETRY_MS = 24 * 60 * 60_000;
/** A preview that failed more times than this is logged as an error and no longer asked for by the sort. */
const PREVIEW_FAILURES = 5;

const ACCOUNT_HUES = [210, 150, 30, 280, 340, 180];
/** Every list asks for the same window; see `MAIL_WINDOW`. */
const DEFAULT_LIMIT = MAIL_WINDOW;
/** The folders that say who the user writes to and hears from. */
const CONTACT_FOLDERS: readonly MailFolder[] = ["sent", "inbox", "archive"];
/** How long a built address book is answered again before the rows are read anew. */
const CONTACTS_FRESH_MS = 60_000;
/** Older rows given their category per turn of the event loop. */
const SHAPE_BATCH = 500;
/** Of a search's newest results, how many get the preview they lack. */
const PREVIEWS_PER_SEARCH = 100;
/** Refresh a little early so a token never expires mid-request. */
const TOKEN_SKEW_MS = 60_000;

/** Supplies fresh credentials for one account; passed to providers instead of raw secrets. */
interface CredentialSource {
  auth(): Promise<MailAuth>;
  accessToken(): Promise<string>;
}

/**
 * Owns the accounts and their providers, and fans requests out across accounts.
 * A failing account never blocks the others: errors are returned alongside results.
 */
export class MailService {
  private readonly providers = new Map<string, MailProvider>();
  private readonly attachmentDownloads = new Map<string, { provider: MailProvider; download: Promise<AttachmentFile> }>();
  private readonly refreshing = new Map<string, Promise<OAuthTokens>>();
  private readonly reconnecting = new Set<string>();
  /** Called when a provider pushes a change; set by `watch`. */
  private onPushed: (() => void) | null = null;

  constructor(
    private readonly store: AccountStore,
    private readonly oauthConfig: OAuthConfig,
    private readonly openExternal: (url: string) => Promise<void>,
    private readonly categorizer: Categorizer,
    /** Every row listed, kept between launches; omit to keep them in memory only. */
    private readonly rows?: RowStore,
    /** How the user answered invitations on accounts whose server does not record it; omit to forget them. */
    private readonly invitationAnswers?: InvitationAnswers,
    /** The text of downloaded messages, kept between launches; omit to download a message each time it is opened. */
    private readonly bodyStore?: BodyStore,
    /** Downloads recent Inbox mail ahead of time; omit to download only what is opened. */
    private readonly prefetcher?: BodyPrefetcher,
    /** Searches the stored rows; omit to find nothing beyond what is listed. */
    private readonly searcher?: MailSearch,
    /** The conversations merged by hand; omit for none. Every row that leaves here goes through it. */
    readonly links: ThreadLinks = new ThreadLinks(),
  ) {}

  /** The address book last built, or being built. */
  private contactIndex: { at: number; accounts: string; entries: Promise<ContactEntry[]> } | null = null;

  /** Search results whose preview was already asked for in this run of the app. */
  private readonly previewsAsked = new Set<string>();
  /** Preview downloads under way, by message, so a sort waits for one instead of going without it. */
  private readonly previewDownloads = new Map<string, Promise<void>>();
  /** Called when an account was added, so its history starts downloading. */
  onAccountAdded: () => void = () => undefined;
  /** The wait of an account whose server said its download limit is used up. */
  downloads: {
    limited: (accountId: string) => boolean;
    reportDownloadFailure: (accountId: string, title: string, error: unknown) => void;
    /** False while the computer sleeps or has no network: a preview missed then is not a failure of the message. */
    online: () => boolean;
    /** An account is downloading folders it found for the first time (`null` once done). */
    importing?: (accountId: string, progress: { done: number; total: number } | null) => void;
  } = {
    online: () => true,
    limited: () => false,
    reportDownloadFailure: (accountId, title, error) => reportSyncFailure(title, error, { accountId }),
  };
  /** Called when an account was removed, so what other stores keep about it goes too. */
  onAccountRemoved: (accountId: string) => void = () => undefined;
  /** Called when stored rows changed in the background (a search's previews arrived). */
  onRowsChanged: () => void = () => undefined;

  listAccounts(): Account[] {
    return this.store.list();
  }

  async addAccount(input: AddAccountInput): Promise<Account> {
    const authenticated = await this.authenticate(input);
    const { secret } = authenticated;
    const alias = normalizeAlias(input.alias);
    const account: Account = alias ? { ...authenticated.account, alias } : authenticated.account;

    this.checkDuplicate(account);
    await this.verifyAccount(account, secret);
    this.checkDuplicate(account);

    this.store.add(account, secret);
    this.startWatching(account);
    this.onAccountAdded();
    return account;
  }

  /** The accounts and their providers, for the history download. */
  historyTargets(): HistoryAccount[] {
    return this.store.list().map((account) => ({ id: account.id, provider: this.providerFor(account) }));
  }

  /** Searches every stored row, however old, without the network. */
  async search(request: SearchRequest): Promise<SearchResponse> {
    if (!this.searcher) return { messages: [], related: [], capped: false };
    const wanted = request.accountIds ?? [];
    const accounts = this.store.list().filter((account) => wanted.length === 0 || wanted.includes(account.id));
    const names = new Map(this.categorizer.state().categories.map((category) => [category.id, category.name]));
    const found = await this.searcher.search({
      categories: { label: (rows) => this.categorizer.label(this.links.relink(rows)), name: (id) => names.get(id) ?? "" },
      query: request.query,
      folders: request.folders,
      accounts: accounts.map((account) => ({ id: account.id, name: `${account.alias ?? ""} ${account.email}` })),
    });
    const shape = this.shaper(accounts.map((account) => account.id), found.messages.concat(found.related));
    // Only the results at the top of the list: a broad search must not download previews of everything.
    void this.fillPreviews(found.messages.slice(0, PREVIEWS_PER_SEARCH).filter((row) => row.partial && !this.previewsAsked.has(row.id)));
    return { messages: shape(found.messages), related: shape(found.related), capped: found.capped };
  }

  /** Stored mail older than the lists' window, however old, without the network. */
  async older(request: OlderRequest): Promise<OlderResponse> {
    const rows = this.rows;
    if (!rows) return { messages: [], horizon: FIRST_DATE, more: false };
    const wanted = request.accountIds ?? [];
    const accounts = this.store.list().filter((account) => wanted.length === 0 || wanted.includes(account.id));
    const places = accounts.flatMap((account) => request.folders.map((folder) => ({ account: account.id, folder })));
    const step = olderStep(
      places.map(({ account, folder }) => ({ newest: (before: number, limit: number) => rows.dates(account, folder, before, limit) })),
      request.reached,
      request.extend,
    );
    const found: MessageSummary[] = [];
    for (const { account, folder } of places) {
      // One by one: a spread of tens of thousands of rows overflows the call stack.
      for (const row of await rows.between(account, folder, step.from, step.to)) found.push(row);
    }
    const shape = this.shaper(accounts.map((account) => account.id), found);
    // In batches that yield: the Dashboard asks for every stored row at once.
    const shaped: MessageSummary[] = [];
    for (let from = 0; from < found.length; from += SHAPE_BATCH) {
      shaped.push(...shape(found.slice(from, from + SHAPE_BATCH)));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // The rows a list holds are the list's to bring.
    const messages = shaped.filter((row) => row.unlisted).sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    return { messages, horizon: step.horizon, more: step.more };
  }

  /** The accounts asked for, or all of them. */
  private accountsOf(accountIds?: readonly string[]): Account[] {
    const wanted = accountIds ?? [];
    return this.store.list().filter((account) => wanted.length === 0 || wanted.includes(account.id));
  }

  /** Rows given their category and merged conversation, in batches that yield. */
  private async shapeAll(accountIds: readonly string[], found: readonly MessageSummary[]): Promise<MessageSummary[]> {
    const shape = this.shaper(accountIds, found);
    const shaped: MessageSummary[] = [];
    for (let from = 0; from < found.length; from += SHAPE_BATCH) {
      shaped.push(...shape(found.slice(from, from + SHAPE_BATCH)));
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return shaped;
  }

  /** Every stored row of these folders, newest first, however old, without the network. The CLI's `list` reads it. */
  async storedIn(request: { folders: MailFolder[]; accountIds?: string[] }): Promise<{ messages: MessageSummary[]; scope: StoredScope }> {
    const accounts = this.accountsOf(request.accountIds);
    if (!this.rows) return { messages: [], scope: { stored: 0, oldest: null } };
    const found = await this.rows.all(accounts.map((account) => account.id), request.folders);
    const messages = await this.shapeAll(accounts.map((account) => account.id), found);
    return { messages: messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)), scope: scopeOf(found) };
  }

  /**
   * Every stored message that matches a search, with no cap, newest first. The CLI's `search` reads it: the same
   * matching as the search box, over the rows and the saved text, except that the text of mail with a sign-in code is left out.
   */
  async searchStored(request: {
    query: string;
    folders: MailFolder[];
    accountIds?: string[];
    /** Whether a message is priority mail, for `is:priority`. */
    priority?: (row: MessageSummary) => boolean;
    /** Sign-in codes are allowed through: the text of mail that carries one is matched on. */
    showCodes?: boolean;
  }): Promise<{ messages: MessageSummary[]; scope: StoredScope }> {
    if (!this.searcher) return { messages: [], scope: { stored: 0, oldest: null } };
    const accounts = this.accountsOf(request.accountIds);
    const names = new Map(this.categorizer.state().categories.map((category) => [category.id, category.name]));
    const priority = request.priority;
    const found = await this.searcher.find({
      categories: { label: (rows) => this.categorizer.label(this.links.relink(rows)), name: (id) => names.get(id) ?? "" },
      query: request.query,
      folders: request.folders,
      accounts: accounts.map((account) => ({ id: account.id, name: `${account.alias ?? ""} ${account.email}` })),
      ...(request.showCodes ? { showCodes: true } : {}),
      // A merged conversation's mark is the main conversation's: ask about the row as the page sees it.
      ...(priority ? { priority: (row: MessageSummary) => priority(this.links.relink([row])[0] ?? row) } : {}),
    });
    return { messages: await this.shapeAll(accounts.map((account) => account.id), found.messages), scope: found.scope };
  }

  /**
   * Which of these messages are still stored and no list holds. The page asks about those that left a
   * list: one that newer mail pushed past the window is still here, one moved or deleted is not.
   */
  async stored(ids: string[]): Promise<MessageSummary[]> {
    const found = this.storedRows(ids);
    return this.shaper([...new Set(found.map((row) => row.accountId))], found)(found).filter((row) => row.unlisted);
  }

  /**
   * The rest of the conversation a message belongs to, from what is stored: what was received, sent
   * and archived, and what shares the message's own folder, however old.
   */
  async conversation(id: string): Promise<MessageSummary[]> {
    const [message] = this.storedRows([id]);
    if (!message || !this.rows) return [];
    const folders = [...new Set<MailFolder>(["inbox", "sent", "archive", message.folder])];
    // A merged conversation is every message of every thread id joined to it.
    const found: MessageSummary[] = [];
    for (const thread of this.links.threadsOf(message.accountId, message.threadId)) {
      found.push(...(await this.rows.conversation(message.accountId, thread, folders)));
    }
    return this.shaper([message.accountId], found)(found);
  }

  /** Every stored message of these conversations in these folders, however old, as the page sees them. */
  async conversations(targets: readonly SnoozeTarget[], folders: readonly MailFolder[]): Promise<MessageSummary[]> {
    if (!this.rows) return [];
    const found: MessageSummary[] = [];
    for (const { accountId, threadId } of targets) {
      for (const thread of this.links.threadsOf(accountId, threadId)) found.push(...(await this.rows.conversation(accountId, thread, folders)));
    }
    return this.shaper([...new Set(found.map((row) => row.accountId))], found)(found);
  }

  /** The rows asked for, with the preview downloaded for those saved from headers alone. */
  async previews(ids: string[]): Promise<MessageSummary[]> {
    await this.fillPreviews(this.storedRows(ids).filter((row) => row.partial && !this.previewsAsked.has(row.id)), false);
    const found = this.storedRows(ids);
    return this.shaper([...new Set(found.map((row) => row.accountId))], found)(found);
  }

  private storedRows(ids: readonly string[]): MessageSummary[] {
    return ids.flatMap((id) => {
      const ref = parseMessageId(id);
      // Pinned mail is the Inbox's, which is where its row is stored.
      return (ref && this.rows?.row(ref.accountId, ref.folder === "pinned" ? "inbox" : ref.folder, ref.nativeId)) || [];
    });
  }

  /**
   * Gives stored rows their category and marks those no folder list holds: no list refresh will ever
   * show or confirm them, which the page needs to know.
   */
  private shaper(accountIds: readonly string[], found: readonly MessageSummary[]): (rows: MessageSummary[]) => MessageSummary[] {
    const listed = new Set<string>();
    for (const account of this.store.list().filter((candidate) => accountIds.includes(candidate.id))) {
      const folders = new Set(found.filter((row) => row.accountId === account.id).map((row) => row.folder));
      for (const folder of folders) for (const row of this.providerFor(account).cached?.(folder) ?? []) listed.add(row.id);
    }
    return (rows) => this.categorizer.label(this.links.relink(rows)).map((row) => (listed.has(row.id) ? row : { ...row, unlisted: true }));
  }

  /** Downloads the preview of rows that were saved from headers alone. */
  private fillPreviews(rows: readonly MessageSummary[], announce = true, bulk = false): Promise<void> {
    const download = this.downloadPreviews(rows, announce, bulk);
    for (const row of rows) this.previewDownloads.set(row.id, download);
    return download.finally(() => {
      for (const row of rows) if (this.previewDownloads.get(row.id) === download) this.previewDownloads.delete(row.id);
    });
  }

  private async downloadPreviews(rows: readonly MessageSummary[], announce: boolean, bulk: boolean): Promise<void> {
    if (rows.length === 0) return;
    for (const row of rows) this.previewsAsked.add(row.id);
    let filled = 0;
    for (const { accountId, folder, nativeIds } of this.groupByProviderFolder(rows.map((row) => row.id)).values()) {
      const forget = () => {
        for (const nativeId of nativeIds) this.previewsAsked.delete(makeMessageId({ accountId, folder, nativeId }));
      };
      if (this.downloads.limited(accountId)) {
        forget();
        continue;
      }
      try {
        filled += (await this.providerForId(accountId).fillPreviews?.(folder, nativeIds, bulk)) ?? 0;
      } catch (error) {
        forget();
        this.downloads.reportDownloadFailure(accountId, "Could not download message previews", error);
      }
    }
    if (announce && filled > 0) this.onRowsChanged();
  }

  async reconnectAccount(accountId: string, calendarAccess: boolean): Promise<void> {
    const stored = this.store.get(accountId);
    if (!stored) throw new Error("That account no longer exists.");
    const { account } = stored;
    if (stored.secret.kind !== "oauth" || (account.provider !== "gmail" && account.provider !== "outlook")) {
      throw new Error("This account does not use browser sign-in.");
    }
    if (this.reconnecting.has(accountId)) {
      throw new Error("Sign-in for this account is already in progress.");
    }

    this.reconnecting.add(accountId);
    try {
      const identity = account.provider === "gmail"
        ? await signInWithGoogle(this.oauthConfig, this.openExternal, account.email)
        : await signInWithMicrosoft(
          this.oauthConfig,
          this.openExternal,
          {
            outlookKind: account.outlookKind,
            tenant: account.tenant,
            // Earlier builds requested calendar access when adding every Microsoft account.
            calendarAccess: calendarAccess || (stored.secret.calendarAccess ?? true),
          },
          account.email,
        );
      if (identity.email.toLowerCase() !== account.email.toLowerCase()) {
        throw new Error(`Sign in as ${account.email} to reconnect this account.`);
      }
      if (calendarAccess && account.provider === "outlook" && !identity.tokens.calendarAccess) {
        throw new Error("Microsoft did not grant calendar access. Your mail connection is still available.");
      }
      const secret = this.oauthSecret(identity.tokens);
      await this.verifyAccount(account, secret);
      if (!this.store.updateSecret(accountId, secret)) {
        throw new Error("That account no longer exists.");
      }

      const provider = this.providers.get(accountId);
      this.providers.delete(accountId);
      await provider?.close().catch((error: unknown) => {
        reportError("sync", "Could not close the old connection after reconnecting", `${account.provider}: ${describeError(error)}`, { accountId: account.id });
      });
      if (this.store.get(accountId)) this.startWatching(account);
    } finally {
      this.reconnecting.delete(accountId);
    }
  }

  private checkDuplicate(account: Account): void {
    const duplicate = this.store.list().some(
      (existing) =>
        (existing.provider === account.provider ||
          (existing.provider === "zoho" && account.provider === "imap") ||
          (existing.provider === "imap" && account.provider === "zoho")) &&
        existing.email.toLowerCase() === account.email.toLowerCase(),
    );
    if (duplicate) throw new Error(`${account.email} is already added.`);
  }

  /** Prove the credentials work before saving them. */
  private async verifyAccount(account: Account, secret: AccountSecret): Promise<void> {
    const probe = this.createProvider(account, this.staticCredentials(secret));
    try {
      await probe.verify();
    } finally {
      await probe.close();
    }
  }

  /**
   * Asks every account that can be pushed to for changes, now and for accounts added later.
   * `onChange` runs when any of them reports new, removed or re-flagged mail.
   */
  watch(onChange: () => void): void {
    this.onPushed = onChange;
    for (const account of this.store.list()) this.startWatching(account);
  }

  /** True when every account is being pushed to right now, so none needs to be polled. */
  allPushing(): boolean {
    return this.store.list().every((account) => this.providers.get(account.id)?.watching?.() === true);
  }

  private startWatching(account: Account): void {
    if (this.onPushed) this.providerFor(account).watch?.(this.onPushed);
  }

  /** Renames an account inside MiniMail only; nothing is sent to the provider. Blank clears it. */
  setAlias(accountId: string, alias: string): Account {
    const updated = this.store.setAlias(accountId, normalizeAlias(alias));
    if (!updated) throw new Error("That account no longer exists.");
    return updated;
  }

  /** Sets or removes the picture shown for an account; only real small images are accepted. */
  setAvatar(accountId: string, avatar: string | null): Account {
    if (avatar !== null) {
      const bytes = Buffer.from(avatar.slice(avatar.indexOf(",") + 1), "base64");
      const image = sniffImage(bytes);
      if (!image || !/^image\/(png|jpeg|webp)$/.test(image.mime) || bytes.length > MAX_AVATAR_BYTES) {
        throw new Error("That picture cannot be used. Choose a PNG, JPEG or WebP image under 60 KB.");
      }
    }
    const updated = this.store.setAvatar(accountId, avatar ?? undefined);
    if (!updated) throw new Error("That account no longer exists.");
    return updated;
  }

  async removeAccount(accountId: string): Promise<void> {
    const provider = this.providers.get(accountId);
    this.providers.delete(accountId);
    await provider?.close();
    this.store.remove(accountId);
    this.rows?.dropAccount(accountId);
    this.prefetcher?.forget(accountId);
    this.bodyStore?.dropAccount(accountId);
    this.categorizer.dropAccount(accountId);
    this.links.dropAccount(accountId);
    this.onAccountRemoved(accountId);
    // A whole history is a lot of space: give it back to the disk.
    this.bodyStore?.compact();
  }

  /** Applies a change on the Advanced page: the new limit on the saved text, and a download of what each account already shows. */
  offlineChanged(settings: OfflineSettings): void {
    this.bodyStore?.setLimit(storeLimitBytes(settings));
    for (const account of this.store.list()) this.prefetcher?.scheduleCached(account.id, this.providerFor(account));
  }

  async list(query: ListQuery): Promise<ListResult> {
    const wanted = query.accountIds ?? [];
    const accounts = this.store
      .list()
      .filter((account) => wanted.length === 0 || wanted.includes(account.id));

    if (query.cacheOnly) {
      // No network: whatever each provider last saw, so the page can paint while the live list loads.
      const cachedRows = accounts.flatMap((account) => this.providerFor(account).cached?.(query.folder) ?? []);
      cachedRows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
      perfLog(`list ${query.folder} from cache`, `${cachedRows.length} messages`);
      return { messages: this.categorizer.apply(this.links.relink(cachedRows), query.folder), errors: [] };
    }

    const listStarted = performance.now();
    // The copy kept before this list, read only for the refresh buttons (see `ListQuery.changes`).
    const before = query.changes
      ? accounts.map((account) => this.providerFor(account).cached?.(query.folder) ?? [])
      : null;
    const settled = await Promise.allSettled(
      accounts.map((account) =>
        perfTime(
          `list ${query.folder} ${account.provider}`,
          () => this.providerFor(account).list(query.folder, query.limit ?? DEFAULT_LIMIT),
          (found) => `${found.length} messages`,
        ),
      ),
    );

    const messages: MessageSummary[] = [];
    const errors: AccountError[] = [];
    const changes: ListChange[] = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") {
        messages.push(...outcome.value);
        // New mail (what a push or a refresh just read): download its text in the background, if the folder is one chosen.
        void this.prefetcher?.schedule(accounts[index].id, this.providerFor(accounts[index]), query.folder, outcome.value);
        if (before) changes.push(diffList(accounts[index].id, before[index], outcome.value));
      } else {
        const message = describeError(outcome.reason);
        reportSyncFailure(`Could not sync ${accounts[index].provider} (${query.folder})`, outcome.reason, { accountId: accounts[index].id }, message);
        errors.push({ accountId: accounts[index].id, message, ...(isConnectionError(outcome.reason) ? { transient: true } : {}) });
      }
    });
    messages.sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
    const categorized = this.categorizer.apply(this.links.relink(messages), query.folder);
    perfLog(
      `list ${query.folder} done`,
      `${Math.round(performance.now() - listStarted)}ms for ${accounts.length} accounts, ${messages.length} messages`,
    );
    return { messages: categorized, errors, ...(before ? { changes } : {}) };
  }

  /**
   * Shows conversations as one. Nothing on the server changes: the stored rows keep their thread ids and
   * `links` rewrites them on the way out. A category the person chose by hand for a joined conversation goes
   * to the main one when it has none of its own.
   */
  mergeThreads(request: MergeThreadsRequest): ThreadLinkChange | null {
    const { accountId, main, joining } = request;
    const change = this.links.merge(accountId, main, joining);
    if (!change) return null;
    const adopted = this.categorizer.adoptHandPicked(
      `${accountId}:${this.links.resolve(accountId, main)}`,
      change.after.map((entry) => `${accountId}:${entry.thread}`),
    );
    return adopted ? { ...change, adopted } : change;
  }

  /** Takes conversations out of a merged one, or all of them. */
  splitThreads(request: SplitThreadsRequest): ThreadLinkChange | null {
    return this.links.split(request.accountId, request.main, request.which);
  }

  /** The Undo of a merge or a split. */
  revertThreadLinks(change: ThreadLinkChange): void {
    this.links.revert(change);
    if (change.adopted) this.categorizer.releaseAdopted(change.adopted);
  }

  /** The stored rows of an account's folder inside the range of a sort, newest first. */
  async sortRows(accountId: string, folder: SortFolder, range: SortRange): Promise<MessageSummary[]> {
    const rows = this.rows;
    if (!rows) return [];
    const all = Number.MAX_SAFE_INTEGER;
    if (range.kind !== "recent") return this.links.relink(await rows.between(accountId, folder, rangeStart(range), all));
    const oldest = rows.dates(accountId, folder, all, range.count).at(-1) ?? 0;
    // Messages of the same moment as the oldest one would make it more than asked for.
    return this.links.relink((await rows.between(accountId, folder, oldest, all)).slice(0, range.count));
  }

  /**
   * These stored rows for a sort, downloading the previews that are missing. A row that comes back
   * still `partial` must not be sorted: its preview is asked for again after `PREVIEW_RETRY_MS`.
   */
  async sortPreviews(ids: string[]): Promise<MessageSummary[]> {
    await Promise.all(ids.flatMap((id) => this.previewDownloads.get(id) ?? []));
    const now = Date.now();
    const due = this.storedRows(ids).flatMap((row) => {
      if (!row.partial || this.downloads.limited(row.accountId)) return [];
      const failure = this.previewFailure(row.id);
      if (failure && (failure.attempts > PREVIEW_FAILURES || now - failure.at < PREVIEW_RETRY_MS)) return [];
      return [{ row, failed: Boolean(failure) }];
    });
    // One that failed before is asked for on its own, so it cannot take others down with it.
    const together = due.filter(({ failed }) => !failed).map(({ row }) => row);
    for (const batch of [together, ...due.filter(({ failed }) => failed).map(({ row }) => [row])]) {
      await this.fillPreviews(batch, false, true);
      this.countPreviewFailures(batch);
    }
    const found = this.storedRows(ids);
    for (const row of found) {
      const ref = parseMessageId(row.id);
      if (ref && !row.partial) this.rows?.clearPreviewFailure(ref.accountId, ref.folder, ref.nativeId);
    }
    return found;
  }

  /** Whether a sort has stopped asking for this message's preview. */
  previewGivenUp(id: string): boolean {
    return (this.previewFailure(id)?.attempts ?? 0) > PREVIEW_FAILURES;
  }

  /** A new sort tries every preview afresh. */
  forgetPreviewFailures(): void {
    this.rows?.clearPreviewFailures();
  }

  private previewFailure(id: string): PreviewFailure | undefined {
    const ref = parseMessageId(id);
    return ref ? this.rows?.previewFailure(ref.accountId, ref.folder, ref.nativeId) : undefined;
  }

  /** Counts the previews that were asked for and did not come, and logs those given up on. */
  private countPreviewFailures(asked: readonly MessageSummary[]): void {
    // Offline, asleep or over the server's download limit: that is not the message failing.
    if (!this.downloads.online()) return;
    for (const row of this.storedRows(asked.map(({ id }) => id))) {
      const ref = parseMessageId(row.id);
      if (!ref || !row.partial || this.downloads.limited(row.accountId)) continue;
      const attempts = this.rows?.addPreviewFailure(ref.accountId, ref.folder, ref.nativeId, Date.now());
      if (attempts !== PREVIEW_FAILURES + 1) continue;
      reportError("sorting", "Could not download an email's preview, so it was not sorted", `It failed ${attempts} times.`, {
        context: `${row.subject || "(no subject)"} — ${row.from.name || row.from.email}`,
        accountId: row.accountId,
      });
    }
  }

  /**
   * The conversations a sort of `range` would send, at most, per folder. A folder whose mail in that
   * range is stored is counted from it; for any other the server is asked how many messages it holds,
   * which is never fewer than its conversations. Nothing is downloaded.
   */
  async sortCount(range: SortRange, folders: readonly SortFolder[], redo: boolean): Promise<SortCount> {
    const accounts = this.store.list();
    const redoBefore = redo ? Number.MAX_SAFE_INTEGER : null;
    const byFolder: Partial<Record<SortFolder, number>> = {};
    for (const folder of folders) {
      let total = 0;
      for (const account of accounts) {
        const inWindow = range.kind === "recent" && range.count <= MAIL_WINDOW;
        const stored = this.rows?.mark(account.id, folder)?.complete || (inWindow && this.rows?.listed(account.id, folder));
        if (stored) {
          const keys = new Set<string>();
          let seen = 0;
          for (const row of await this.sortRows(account.id, folder, range)) {
            const key = this.links.key(row);
            if (!keys.has(key) && this.categorizer.needsSorting(key, redoBefore)) keys.add(key);
            if (++seen % SHAPE_BATCH === 0) await new Promise<void>((resolve) => setImmediate(resolve));
          }
          total += keys.size;
        } else {
          total += await this.serverCount(account, folder, range);
        }
      }
      byFolder[folder] = total;
    }
    return { accounts: accounts.length, byFolder };
  }

  private async serverCount(account: Account, folder: SortFolder, range: SortRange): Promise<number> {
    const count = this.providerFor(account).count?.bind(this.providerFor(account));
    if (range.kind === "recent") {
      try {
        return Math.min(range.count, count ? await count(folder) : range.count);
      } catch (error) {
        // The most it can be is what was asked for, so there is still an estimate.
        reportSyncFailure("Could not count the messages of a folder", error, { accountId: account.id });
        return range.count;
      }
    }
    if (!count) throw new Error(`The mail of ${account.email} could not be counted.`);
    return count(folder, range.kind === "since" ? new Date(range.since) : undefined);
  }

  /** Lists these folders so a running "sort again" meets their mail (listing queues it). */
  async sortFolders(folders: readonly SortFolder[]): Promise<void> {
    await Promise.allSettled(folders.map((folder) => this.list({ folder })));
  }

  /** One batch of already matched messages. Providers use the background lane and skip saved text. */
  async prefetchText(ids: string[], ready: () => boolean): Promise<void> {
    for (const { accountId, folder, nativeIds } of this.groupByProviderFolder(ids).values()) {
      if (!ready()) return;
      try {
        await this.providerForId(accountId).prefetch?.(folder, nativeIds);
      } catch (error) {
        // Keep the rest of the batch going if only one account is unavailable.
        if (ready()) reportSyncFailure("Could not download message text for a sidebar tab", error, { accountId });
      }
    }
  }

  async get(ids: string[]): Promise<MessageDetail[]> {
    const byProvider = this.groupByProviderFolder(ids);
    const fetched = new Map<string, MessageDetail>();
    await Promise.all(
      [...byProvider.values()].map(async ({ accountId, folder, nativeIds }) => {
        const details = await perfTime(
          `get ${folder} ${nativeIds.length} message(s)`,
          () => this.providerForId(accountId).get(folder, nativeIds),
          (found) => `${found.length} returned`,
        );
        const own = this.store.list().map((account) => account.email);
        for (const detail of details) fetched.set(detail.id, verifyOwnCopy(this.withAnswer(detail), own));
      }),
    );
    // A provider cannot know the category, so it comes from the stored answer: the CLI withholds sign-in mail by it.
    return this.categorizer.label(
      this.links.relink(
        ids.flatMap((id) => {
          const detail = fetched.get(id);
          return detail ? [detail] : [];
        }),
      ),
    );
  }

  /** Fills in the user's answer to an invitation when the account's server does not report one. */
  private withAnswer(detail: MessageDetail): MessageDetail {
    const invitation = detail.invitation;
    if (!invitation || invitation.response || invitation.method !== "REQUEST") return detail;
    const answer = this.invitationAnswers?.get(detail.accountId, invitation.uid) ?? null;
    return answer ? { ...detail, invitation: { ...invitation, response: answer } } : detail;
  }

  /** Share simultaneous reads, but never keep attachment bytes after a transfer or across a reconnect. */
  async attachment(id: string, attachmentId: string): Promise<AttachmentFile> {
    const ref = parseMessageId(id);
    if (!ref) throw new Error("That message no longer exists.");
    const provider = this.providerForId(ref.accountId);
    const key = JSON.stringify([id, attachmentId]);
    const pending = this.attachmentDownloads.get(key);
    if (pending?.provider === provider) return pending.download;

    const download = perfTime(
      "download attachment",
      () => provider.attachment(ref.folder, ref.nativeId, attachmentId),
      (file) => `${file.data.length} bytes`,
    );
    this.attachmentDownloads.set(key, { provider, download });
    try {
      return await download;
    } finally {
      if (this.attachmentDownloads.get(key)?.download === download) this.attachmentDownloads.delete(key);
    }
  }

  /** Answers the invitation in a message, and remembers the answer where the server will not. */
  async respondToInvitation(id: string, response: InvitationResponse): Promise<void> {
    const ref = parseMessageId(id);
    if (!ref) throw new Error("That message no longer exists.");
    const provider = this.providerForId(ref.accountId);
    const [detail] = await provider.get(ref.folder, [ref.nativeId]);
    const invitation = detail?.invitation;
    if (!invitation || invitation.method !== "REQUEST") throw new Error("This message has no invitation to answer.");
    await provider.respondToInvitation(ref.folder, ref.nativeId, response);
    this.invitationAnswers?.set(ref.accountId, invitation.uid, response);
  }

  async act(action: MailAction, ids: string[]): Promise<MailActionResult[]> {
    const destination = MOVE_DESTINATION[action];
    const groups = this.groupByProviderFolder([...new Set(ids)]);
    const batches = await Promise.all([...groups.values()].map(async ({ accountId, folder, nativeIds }) => {
      const source = folder === "pinned" ? "inbox" : folder;
      try {
        const results: MailActionResult[] = destination === source
          ? nativeIds.map((id) => ({ id, status: "applied", nextId: id }))
          : await this.providerForId(accountId).act(action, folder, nativeIds);
        return results.map((result): MailActionResult => {
          const id = makeMessageId({ accountId, folder, nativeId: result.id });
          if (result.status !== "applied") return { ...result, id };
          const nextId = destination && result.nextId
            ? makeMessageId({ accountId, folder: destination, nativeId: result.nextId })
            : undefined;
          return { id, status: "applied", nextId };
        });
      } catch (error) {
        // expected: returned as a per-message result, which the page records with the subject.
        return nativeIds.map((nativeId): MailActionResult => ({
          id: makeMessageId({ accountId, folder, nativeId }),
          status: "unknown",
          error: describeError(error),
        }));
      }
    }));
    return batches.flat();
  }

  /**
   * Unsubscribes from the list behind each message. The sender's address is read again from the
   * message on the server, never taken from the window. Each message stands alone: one that cannot
   * be read, or whose sender refuses, does not stop the others, and each failure is written to the
   * log (the sender's host and the reason, never the full address, which carries a personal token).
   */
  async unsubscribe(ids: string[]): Promise<UnsubscribeResult[]> {
    const wanted = [...new Set(ids)];
    const found = new Map<string, MessageDetail>();
    const unreadable = new Map<string, string>();
    await Promise.all(
      [...this.groupByProviderFolder(wanted).values()].map(async ({ accountId, folder, nativeIds }) => {
        try {
          for (const detail of await this.providerForId(accountId).get(folder, nativeIds)) found.set(detail.id, detail);
        } catch (error) {
          // expected: reported below, per message, with the reason (see `unreadable`).
          const reason = describeError(error);
          for (const nativeId of nativeIds) unreadable.set(makeMessageId({ accountId, folder, nativeId }), reason);
        }
      }),
    );
    return Promise.all(
      wanted.map(async (id): Promise<UnsubscribeResult> => {
        const detail = found.get(id);
        if (!detail) {
          const reason = unreadable.get(id);
          reportError("unsubscribe", "Could not unsubscribe: the message could not be read", reason ?? "the server did not return it");
          return {
            id,
            status: "failed",
            error: reason
              ? `The mail server could not give MiniMail this message (${reason}).`
              : "The mail server no longer has this message.",
          };
        }
        const result = await unsubscribeFrom(detail);
        if (result.status === "failed") {
          let host = "unknown host";
          try {
            host = new URL(detail.unsubscribe?.url ?? "").host || host;
          } catch {
            // expected: no usable address; the reason in the error below says why.
          }
          reportError("unsubscribe", "Could not unsubscribe", `${host}: ${result.error}`, {
            context: detail.subject,
            accountId: detail.accountId,
          });
        } else if (result.status === "done") {
          recordAction("unsubscribe", "Unsubscribed from a mailing list", "", { context: detail.subject, accountId: detail.accountId });
        } else {
          recordInfo("unsubscribe", "The sender needs the unsubscribe finished on its web page", "", { context: detail.subject, accountId: detail.accountId });
        }
        return result;
      }),
    );
  }

  /** Clean up after delivery. A failure here can leave a draft behind, but cannot fail the send. */
  async removeServerDraft(id: string | undefined, how: "sent" | "discarded"): Promise<void> {
    if (!id) return;
    try {
      const [result] = await this.act(how === "sent" ? "deleteForever" : "trash", [id]);
      if (result?.status !== "applied") throw new Error(result?.error ?? "The server did not confirm the change.");
    } catch (error) {
      reportError("drafts", "Could not remove the server's copy of the draft", error);
    }
  }

  async send(draft: Draft): Promise<void> {
    const context = draft.subject || "(no subject)";
    try {
      await this.providerForId(draft.accountId).send(draft);
    } catch (error) {
      reportError("send", "Could not send the message", error, { context, accountId: draft.accountId });
      throw error;
    }
    recordAction("send", "Sent a message", "", { context, accountId: draft.accountId });
  }

  /**
   * The address book behind recipient suggestions: who we sent mail to and who wrote to us, read from
   * the stored rows of every account (Sent, Inbox and Archive, however old). Nothing is asked of a server.
   */
  contacts(): Promise<ContactEntry[]> {
    const accounts = this.store.list();
    const key = accounts.map((account) => account.id).join();
    const held = this.contactIndex;
    if (held && held.accounts === key && Date.now() - held.at < CONTACTS_FRESH_MS) return held.entries;
    const entries = this.buildContacts(accounts);
    this.contactIndex = { at: Date.now(), accounts: key, entries };
    // expected: the failure reaches the caller; this only keeps it from being answered again.
    entries.catch(() => (this.contactIndex = null));
    return entries;
  }

  private async buildContacts(accounts: readonly Account[]): Promise<ContactEntry[]> {
    const found: ContactSource[] = [];
    const keep = ({ from, to, date, signal }: MessageSummary): void => void found.push({ from, to, date, signal });
    if (this.rows) {
      await this.rows.scan(accounts.map((account) => account.id), CONTACT_FOLDERS, keep);
    } else {
      for (const account of accounts) {
        for (const folder of CONTACT_FOLDERS) this.providerFor(account).cached?.(folder)?.forEach(keep);
      }
    }
    return buildContactIndex(found, new Set(accounts.map((account) => account.email.toLowerCase())));
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.providers.values()].map((provider) => provider.close()));
    this.providers.clear();
  }

  /** Turns user input into an account record plus its secret, running OAuth when needed. */
  private async authenticate(
    input: AddAccountInput,
  ): Promise<{ account: Account; secret: AccountSecret }> {
    const hue = ACCOUNT_HUES[this.store.list().length % ACCOUNT_HUES.length];

    if (input.kind === "password") {
      const email = input.email.trim();
      return {
        account: {
          id: randomUUID(),
          provider: input.provider,
          email,
          displayName: (input.provider !== "imap" && input.displayName?.trim()) || email.split("@")[0],
          auth: "password",
          hue,
          zohoRegion: input.provider === "zoho" ? (input.zohoRegion ?? "com") : undefined,
          zohoWorkplace: input.provider === "zoho" ? Boolean(input.zohoWorkplace) : undefined,
          imapSettings: input.provider === "imap" ? input.imapSettings : undefined,
        },
        secret: { kind: "password", password: input.password },
      };
    }

    if (input.provider === "gmail") {
      const identity = await signInWithGoogle(this.oauthConfig, this.openExternal, input.email);
      return {
        account: this.oauthAccount("gmail", identity, hue),
        secret: this.oauthSecret(identity.tokens),
      };
    }

    const identity = await signInWithMicrosoft(
      this.oauthConfig,
      this.openExternal,
      { outlookKind: input.outlookKind, tenant: input.tenant },
      input.email,
    );
    return {
      account: {
        ...this.oauthAccount("outlook", identity, hue),
        outlookKind: input.outlookKind,
        tenant: input.outlookKind === "personal" ? undefined : input.tenant,
      },
      secret: this.oauthSecret(identity.tokens),
    };
  }

  private oauthAccount(provider: "gmail" | "outlook", identity: OAuthIdentity, hue: number): Account {
    return {
      id: randomUUID(),
      provider,
      email: identity.email,
      displayName: identity.name,
      auth: "oauth",
      hue,
    };
  }

  private oauthSecret(tokens: OAuthTokens): Extract<AccountSecret, { kind: "oauth" }> {
    return {
      kind: "oauth",
      refreshToken: tokens.refreshToken,
      accessToken: tokens.accessToken,
      expiresAt: tokens.expiresAt,
      calendarAccess: tokens.calendarAccess,
    };
  }

  private providerForId(accountId: string): MailProvider {
    const account = this.store.list().find((candidate) => candidate.id === accountId);
    if (!account) throw new Error("That account no longer exists.");
    return this.providerFor(account);
  }

  private providerFor(account: Account): MailProvider {
    let provider = this.providers.get(account.id);
    if (!provider) {
      provider = this.createProvider(
        account,
        this.storedCredentials(account),
        this.rows?.forAccount(account.id),
        this.bodyStore?.forAccount(account.id),
      );
      if (provider instanceof ImapProvider) provider.onImport = (progress) => this.downloads.importing?.(account.id, progress);
      this.providers.set(account.id, provider);
    }
    return provider;
  }

  private createProvider(
    account: Account,
    credentials: CredentialSource,
    persist?: SummaryStore,
    bodies?: BodyView,
  ): MailProvider {
    return account.provider === "outlook"
      ? new GraphProvider(account, () => credentials.accessToken(), persist, undefined, bodies)
      : new ImapProvider(account, () => credentials.auth(), persist, bodies);
  }

  /** Credentials that are fixed for the duration of the sign-in probe. */
  private staticCredentials(secret: AccountSecret): CredentialSource {
    return {
      auth: async () =>
        secret.kind === "password"
          ? { pass: secret.password }
          : { accessToken: secret.accessToken },
      accessToken: async () => {
        if (secret.kind !== "oauth" || !secret.accessToken) {
          throw new Error("This account does not use an access token.");
        }
        return secret.accessToken;
      },
    };
  }

  /** Credentials read from the store on demand, refreshing OAuth tokens as they expire. */
  private storedCredentials(account: Account): CredentialSource {
    const accessToken = async (): Promise<string> => {
      const stored = this.store.get(account.id);
      if (!stored || stored.secret.kind !== "oauth") {
        throw new Error("This account does not use an access token.");
      }
      const { secret } = stored;
      if (secret.accessToken && secret.expiresAt && secret.expiresAt - TOKEN_SKEW_MS > Date.now()) {
        return secret.accessToken;
      }

      let pending = this.refreshing.get(account.id);
      if (!pending) {
        pending = refreshAccessToken(this.oauthConfig, account, secret.refreshToken)
          .then((tokens) => {
            // A browser reconnect may have replaced this token during the refresh.
            if (this.store.get(account.id)?.secret === secret) {
              this.store.updateSecret(account.id, {
                ...this.oauthSecret(tokens),
                calendarAccess: secret.calendarAccess,
              });
            }
            return tokens;
          })
          .finally(() => this.refreshing.delete(account.id));
        this.refreshing.set(account.id, pending);
      }
      return (await pending).accessToken;
    };

    return {
      accessToken,
      auth: async () => {
        const stored = this.store.get(account.id);
        if (!stored) throw new Error("That account no longer exists.");
        return stored.secret.kind === "password"
          ? { pass: stored.secret.password }
          : { accessToken: await accessToken() };
      },
    };
  }

  private groupByProviderFolder(
    ids: string[],
  ): Map<string, { accountId: string; folder: MailFolder; nativeIds: string[] }> {
    const groups = new Map<string, { accountId: string; folder: MailFolder; nativeIds: string[] }>();
    for (const id of ids) {
      const ref = parseMessageId(id);
      if (!ref) throw new Error(`Invalid message id: ${id}`);
      const key = `${ref.accountId}|${ref.folder}`;
      const group = groups.get(key);
      if (group) group.nativeIds.push(ref.nativeId);
      else groups.set(key, { accountId: ref.accountId, folder: ref.folder, nativeIds: [ref.nativeId] });
    }
    return groups;
  }
}
