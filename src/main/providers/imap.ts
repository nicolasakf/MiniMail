import { ImapFlow, type FetchMessageObject, type MessageAddressObject, type MessageStructureObject } from "imapflow";
import { simpleParser, type AddressObject, type ParsedMail } from "mailparser";
import nodemailer, { type SendMailOptions } from "nodemailer";
import MailComposer from "nodemailer/lib/mail-composer";

import { classifyMessage } from "@shared/classify";
import {
  buildReplyIcs,
  invitationFromIcs,
  parseIcs,
  replyAddresses,
  replyRecipient,
  replyWording,
  type IcsEvent,
} from "@shared/ics";
import { firstHeader, isAuthenticated } from "@shared/logos";
import { parseUnsubscribe } from "@shared/unsubscribe";
import { makeMessageId } from "@shared/ids";
import { MOVE_DESTINATION } from "@shared/threads";
import { zohoSettings, type ImapSettings, type MailServer } from "@shared/imap-settings";
import { MAIL_WINDOW } from "@shared/mail-window";
import { MAX_ATTACHMENT_BYTES, MAX_INLINE_IMAGE_BYTES } from "@shared/types";
import type {
  Account,
  Contact,
  Draft,
  Invitation,
  InvitationResponse,
  MailAction,
  MailActionResult,
  MailFolder,
  MessageDetail,
  MessageSummary,
} from "@shared/types";

import { withDeadline } from "../deadline";
import { perfLog } from "../perf";
import { extraMailboxes, extraNativeId, parseNativeId, type ExtraMailbox } from "./imap-folders";
import { decodeBinary, decodeText, embedImages, MAX_TEXT_PART_BYTES, planBody, usesCidImages } from "./imap-parts";
import { nativeIdOf, patchSummaries, type SummaryStore } from "./summary-cache";
import {
  describeError,
  detailFrom,
  junkVerdict,
  makeSnippet,
  OWN_SCOPE,
  type AttachmentFile,
  type BodyView,
  type HistoryControl,
  type InlineRef,
  type MailAuth,
  type MailProvider,
  type StoredBody,
} from "./types";
import { recordInfo, reportError, reportWarning } from "../events";
import { isNetworkOnline } from "../network";
import { SAFETY_POLL_MS } from "../polling";
import { reportSyncFailure } from "../sync-failures";
import { RequestGate, type Lane } from "./request-gate";

/** Bytes of each message fetched for the list view (enough for headers + a preview). */
const PREVIEW_BYTES = 24 * 1024;
/** Each chunk costs one round trip. Larger reads still stream one part, with no limit on the number of reads. */
const ATTACHMENT_CHUNK_BYTES = 4 * 1024 * 1024;
/**
 * Previews are downloaded in batches, with the mailbox lock released in between so opening a
 * message never waits for a whole refresh. Each batch is sized to take about this long, from
 * how fast the server just answered: a quick server gets big batches, a slow one small ones.
 */
const BATCH_TARGET_MS = 2500;
const BATCH_MIN = 3;
const BATCH_MAX = 25;
const BATCH_FIRST = 5;

/** How many previews to ask for next, given how long the last batch took per message. */
export function nextBatchSize(msPerMessage: number): number {
  const size = Math.round(BATCH_TARGET_MS / Math.max(msPerMessage, 1));
  return Math.min(BATCH_MAX, Math.max(BATCH_MIN, size));
}
/** Opened messages kept in memory so reopening a conversation is instant. */
const MAX_REMEMBERED = 60;
/** Messages per header-only command when backfilling sender authentication. */
const HEADER_BATCH = 50;
/** Rows of older mail downloaded per command; the mailbox lock is released in between. */
const HISTORY_BATCH = 200;
/** The connection for older mail logs out once it has had nothing to download this long. */
export const OLDER_IDLE_CLOSE_MS = 60_000;
/** A server that refused the connection for older mail is not asked for it again this soon. */
const OLDER_RETRY_MS = 5 * 60_000;
/** What a row of older mail is made from: no message text at all. */
const ROW_HEADERS = [
  "references",
  "authentication-results",
  "list-unsubscribe",
  "list-unsubscribe-post",
  "list-id",
  "precedence",
  "auto-submitted",
];

/** The calendar event in a message, if it has a `text/calendar` part. */
function calendarEventOf(parsed: ParsedMail): IcsEvent | null {
  for (const attachment of parsed.attachments) {
    if (!/^text\/calendar/i.test(attachment.contentType)) continue;
    const event = parseIcs(attachment.content.toString("utf8"));
    if (event) return event;
  }
  return null;
}

const byNewest = (rows: Iterable<MessageSummary>): MessageSummary[] =>
  [...rows].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
const detailKey = (folder: MailFolder, nativeId: string): string => `${folder}|${nativeId}`;
/** The mailbox a stored row came from: "" for the folder's own. */
const keyOf = (row: MessageSummary): string => parseNativeId(nativeIdOf(row) ?? "")?.key ?? "";
/** The id, within its folder, of a message of the folder's own mailbox (no `extra`) or of an extra one. */
const idIn = (extra: ExtraMailbox | null, uidValidity: string, uid: number): string =>
  extra ? extraNativeId(extra.key, uidValidity, uid) : String(uid);

/** The messages asked about that are in one mailbox. */
interface Place {
  path: string;
  /** "" for the folder's own mailbox. */
  key: string;
  /** Extra mailboxes only: the numbering these ids belong to. */
  uidValidity?: string;
  messages: { nativeId: string; uid: number }[];
}

/** How far a download of newly found folders has got. */
export interface ImportProgress {
  done: number;
  total: number;
}

interface Endpoints {
  imapHost: string;
  smtpHost: string;
}

/** Server hosts per provider. Zoho custom-domain (paid) orgs use the `*pro` hosts. */
export function endpointsFor(account: Account): Endpoints {
  if (account.provider === "gmail") {
    return { imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com" };
  }
  if (account.provider === "zoho") {
    const { incoming, outgoing } = zohoSettings(account.email, account.zohoRegion ?? "com", account.zohoWorkplace ?? false);
    return { imapHost: incoming.host, smtpHost: outgoing.host };
  }
  throw new Error(`${account.provider} is not an IMAP provider.`);
}

/**
 * How long a command may go without a single byte from the server before the connection counts as
 * dead (imapflow's own default is five minutes). Only the connection that runs commands uses it:
 * the watcher sits idle on purpose.
 */
const COMMAND_STALL_MS = 30_000;

/** The longest one list may take in all, retries included, before it fails instead of spinning on. */
export const LIST_DEADLINE_MS = 5 * 60_000;

function imapOptions(server: MailServer, auth: MailAuth, extra: { socketTimeout?: number } = {}) {
  return {
    ...extra,
    host: server.host,
    port: server.port,
    secure: server.security === "tls",
    doSTARTTLS: server.security === "starttls",
    auth: { user: server.username, ...auth },
    logger: false as const,
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
  };
}

type FolderPaths = Partial<Record<Exclude<MailFolder, "pinned">, string>>;

const SPECIAL_USE: Record<string, Exclude<MailFolder, "pinned" | "inbox">> = {
  "\\Sent": "sent",
  "\\Drafts": "drafts",
  "\\Trash": "trash",
  "\\Junk": "spam",
  "\\Archive": "archive",
};

/**
 * Marks mail entering Spam with the `$Junk` keyword, and mail rescued from it (Inbox or Archive)
 * with `$NotJunk`, for servers and other apps that read them. Trashing spam says neither.
 * A server that keeps no such keywords is left alone, and a refused tag never stops the move.
 */
async function tagJunk(client: ImapFlow, uids: string, action: MailAction, folder: MailFolder): Promise<void> {
  const verdict = junkVerdict(action, folder);
  if (!verdict) return;
  const rescued = verdict === "notJunk";
  const [add, remove] = rescued ? ["$NotJunk", "$Junk"] : ["$Junk", "$NotJunk"];
  const kept = client.mailbox ? client.mailbox.permanentFlags : undefined;
  if (kept && !kept.has("\\*") && !kept.has(add)) return;
  const removed = await client.messageFlagsRemove(uids, [remove], { uid: true });
  const added = await client.messageFlagsAdd(uids, [add], { uid: true });
  if (removed === false || added === false) {
    reportWarning("sync", `Could not tag mail as ${rescued ? "not spam" : "spam"}`, "The server refused the tag. The mail is still moved.");
  }
}

function contactsFrom(field: AddressObject | AddressObject[] | undefined): Contact[] {
  if (!field) return [];
  const groups = Array.isArray(field) ? field : [field];
  return groups.flatMap((group) =>
    group.value
      .filter((entry) => Boolean(entry.address))
      .map((entry) => ({ name: entry.name ?? "", email: entry.address ?? "" })),
  );
}

function contactsFromEnvelope(entries: MessageAddressObject[] | undefined): Contact[] {
  return (entries ?? [])
    .filter((entry) => Boolean(entry.address))
    .map((entry) => ({ name: entry.name ?? "", email: entry.address ?? "" }));
}

/** First `text/calendar` part's content-type line (with method), if the message has one. */
function findCalendarContentType(node: MessageStructureObject | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type?.toLowerCase() === "text/calendar") {
    const method = (node.parameters as Record<string, string> | undefined)?.method;
    return method ? `text/calendar; method=${method}` : "text/calendar";
  }
  for (const child of node.childNodes ?? []) {
    const found = findCalendarContentType(child);
    if (found) return found;
  }
  return undefined;
}

/** True if any non-calendar part is an attachment. */
function hasAttachmentPart(node: MessageStructureObject | undefined): boolean {
  if (!node) return false;
  const isCalendar = node.type?.toLowerCase() === "text/calendar";
  if (!isCalendar && node.disposition?.toLowerCase() === "attachment") return true;
  return (node.childNodes ?? []).some(hasAttachmentPart);
}

function normalizeReferences(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return (Array.isArray(value) ? value : value.split(/\s+/)).filter(Boolean);
}

function headerString(parsed: ParsedMail, name: string): string | undefined {
  const value = parsed.headers.get(name);
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "text" in value) {
    return String((value as { text: unknown }).text);
  }
  return undefined;
}

/** True for the errors imapflow raises when the socket is gone (the server closed it, or it timed out). */
function isDroppedConnection(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return code === "NoConnection" || code === "ECONNRESET" || code === "EPIPE" || code === "ETIMEDOUT";
}

/** A connection reset while connecting fails at once, so asking again is cheap (a timeout is not retried: it already waited). */
function isResetWhileConnecting(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
  return code === "ECONNRESET" || code === "EPIPE" || (error instanceof Error && /Unexpected close/i.test(error.message));
}

/**
 * Pauses before each new attempt of one operation whose connection dropped: at once, then a little
 * later, then later still. A network that has just come back (after sleep, or a Wi-Fi change) is
 * often not ready for the first attempt, and the last pause gives it a few seconds.
 */
const RECONNECT_PAUSES_MS = [0, 1_500, 4_000];

/**
 * Owns one long-lived IMAP connection and reconnects (with a fresh token) when it drops. Operations go
 * through `use`, one at a time: what the person is waiting for (the "foreground" lane: opening a message,
 * an attachment, a move) goes before every refresh and download that is waiting. Each operation is tried
 * again on a new connection when one drops.
 */
class ImapConnection {
  private client: ImapFlow | null = null;
  private connecting: Promise<ImapFlow> | null = null;
  /** The server answers one command at a time, so the order of the queue is the order of everything. */
  private readonly gate = new RequestGate(1);
  private busy = 0;
  private idle: NodeJS.Timeout | null = null;

  constructor(
    private readonly server: MailServer,
    private readonly getAuth: () => Promise<MailAuth>,
    /** Logs out once there has been nothing to do for this long; omit to stay connected. */
    private readonly idleCloseMs?: number,
  ) {}

  private async connect(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const auth = await this.getAuth();
      const client = new ImapFlow(imapOptions(this.server, auth, { socketTimeout: COMMAND_STALL_MS }));
      // Errors surface on the next command; without a listener Node would crash the app.
      client.on("error", () => {
        if (this.client === client) this.client = null;
      });
      client.on("close", () => {
        if (this.client === client) this.client = null;
      });
      await client.connect();
      this.client = client;
      return client;
    })();

    try {
      return await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  /** Connects ahead of a task; rejects when the server will not have this connection. */
  async open(): Promise<void> {
    await this.connect();
  }

  async use<T>(lane: Lane, task: (client: ImapFlow) => Promise<T>, retry = true): Promise<T> {
    this.busy += 1;
    if (this.idle) clearTimeout(this.idle);
    try {
      return await this.gate.run(lane, () => this.attempts(task, retry));
    } finally {
      this.busy -= 1;
      if (this.busy === 0 && this.idleCloseMs !== undefined) this.idle = setTimeout(() => void this.close(), this.idleCloseMs);
    }
  }

  private async attempts<T>(task: (client: ImapFlow) => Promise<T>, retry: boolean): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      let used: ImapFlow | null = null;
      try {
        used = await this.connect();
        return await task(used);
      } catch (error) {
        // A connection the server closed while we were idle, or that died with the network, is
        // replaced and the operation run again. The close listener clears `this.client` as soon as
        // the socket drops, so judge the client this call used, not the field: otherwise the retry
        // never runs and "Connection not available" surfaces.
        const dropped = used ? isDroppedConnection(error) || !used.usable : isResetWhileConnecting(error);
        if (!retry || !dropped || attempt >= RECONNECT_PAUSES_MS.length) throw error;
        if (used) {
          if (this.client === used) this.client = null;
          // The server counts a half-dead socket against its limit on connections until it times out.
          this.discard(used);
        }
        const pause = RECONNECT_PAUSES_MS[attempt];
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }
  }

  /** Closes a connection that has failed, so it cannot linger on the server. */
  private discard(client: ImapFlow): void {
    try {
      client.close();
    } catch {
      // expected: the connection is already gone, which is what closing it was for.
    }
  }

  /** Drops the connection now, so a command stuck on it fails at once and the next one starts on a new one. */
  abort(): void {
    const client = this.client;
    this.client = null;
    if (client) this.discard(client);
  }

  async close(): Promise<void> {
    if (this.idle) clearTimeout(this.idle);
    const client = this.client;
    this.client = null;
    if (client?.usable) await client.logout().catch(() => undefined); // expected: closing a connection that already dropped can fail harmlessly
  }
}

/** Waits before reconnecting a dropped watcher, growing with each failure in a row. */
const WATCH_BACKOFF_MS = [2_000, 10_000, 30_000, 120_000];
/**
 * The attempt to reconnect from which a failure is an error. Before that it is recorded as
 * information: the first tries after a drop often fail only because the network is still
 * settling (after sleep, or a Wi-Fi change), and the next one answers. A connection that stays
 * down past the first pauses is a failure.
 */
const WATCH_ERROR_FROM_ATTEMPT = 3;
/**
 * While the computer has no network, how often the watcher asks whether it is back. Nothing is
 * tried or reported meanwhile (the app says once that there is no network), and this short pause
 * keeps the live connection from waiting out a long backoff after the network returns.
 */
const WATCH_OFFLINE_RECHECK_MS = 5_000;
/** Gmail labels of mail that is not archived: still in the Inbox, sent by the user, or a draft. */
const NOT_ARCHIVED_LABELS = new Set(["\\inbox", "\\sent", "\\draft"]);
/** How far back an All Mail scan reads, in multiples of the window, looking for archived mail. */
const ALL_MAIL_SCAN_FACTOR = 4;
/** Messages read per command while scanning All Mail. */
const ALL_MAIL_CHUNK = 500;

/** True when a message in Gmail's All Mail is archived; no labels (not Gmail) counts as archived. */
export function isArchivedInGmail(labels: ReadonlySet<string> | undefined): boolean {
  if (!labels) return true;
  for (const label of labels) {
    if (NOT_ARCHIVED_LABELS.has(label.toLowerCase())) return false;
  }
  return true;
}

/** Rows one folder's copy holds at most: the list window plus older ones kept for the next full list. */
const MAX_KEPT = MAIL_WINDOW + 100;
/** Restarts IDLE this often so a connection a router silently dropped is noticed (limit is 29 min). */
const WATCH_IDLE_RESTART_MS = 5 * 60_000;
/** A burst of events (a batch arriving, many flags changing) is reported once. */
const WATCH_DEBOUNCE_MS = 250;

/**
 * Keeps a second IMAP connection parked in IDLE on the inbox, so the server tells us about new,
 * removed and re-flagged mail the moment it happens. It is separate from `ImapConnection`
 * because that one is busy with fetches and actions, and IDLE holds a connection for itself.
 * Reconnects with a fresh token when the connection drops, and reports a change after every
 * reconnect since anything could have happened in between.
 */
export class ImapWatcher {
  private client: ImapFlow | null = null;
  private live = false;
  private stopped = false;
  private everConnected = false;
  private failures = 0;
  private retry: NodeJS.Timeout | null = null;
  private notify: NodeJS.Timeout | null = null;

  constructor(
    private readonly server: MailServer,
    private readonly getAuth: () => Promise<MailAuth>,
    private readonly onChange: () => void,
    private readonly isOnline: () => boolean = isNetworkOnline,
  ) {}

  /** True while the connection is open on the inbox and the server is able to push to us. */
  get connected(): boolean {
    return this.live;
  }

  start(): void {
    void this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.live = false;
    if (this.retry) clearTimeout(this.retry);
    if (this.notify) clearTimeout(this.notify);
    this.retry = null;
    this.notify = null;
    const client = this.client;
    this.client = null;
    if (client?.usable) await client.logout().catch(() => undefined); // expected: closing a connection that already dropped can fail harmlessly
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    // No network: every try would only fail on the lookup of the server's name. Wait for it instead.
    if (!this.isOnline()) {
      this.retryIn(WATCH_OFFLINE_RECHECK_MS);
      return;
    }
    let client: ImapFlow | null = null;
    try {
      const auth = await this.getAuth();
      client = new ImapFlow({
        ...imapOptions(this.server, auth),
        maxIdleTime: WATCH_IDLE_RESTART_MS,
      });
      const opened = client;
      // Errors surface as a close; without a listener Node would crash the app.
      opened.on("error", () => undefined);
      opened.on("close", () => this.dropped(opened));
      opened.on("exists", () => this.changed());
      opened.on("expunge", () => this.changed());
      opened.on("flags", () => this.changed());
      this.client = opened;
      await opened.connect();
      // Read-only: watching must never mark anything as seen. imapflow idles once nothing is running.
      await opened.mailboxOpen("INBOX", { readOnly: true });
      if (this.stopped) {
        await opened.logout().catch(() => undefined); // expected: closing a connection that already dropped can fail harmlessly
        return;
      }
      this.live = true;
      // An error was shown for the tries before this one, so say that it is over.
      if (this.failures >= WATCH_ERROR_FROM_ATTEMPT) {
        recordInfo("sync", "The live connection to the mail server is back", this.server.host);
      }
      this.failures = 0;
      if (this.everConnected) this.changed();
      this.everConnected = true;
    } catch (error) {
      // The network went away during the try: that is no fault of the server, and it is already told once.
      if (this.isOnline()) {
        const detail = `${this.server.host}: ${describeError(error)}`;
        // `failures` counts the drop that started this too, so the first failed try is already attempt 2 after one.
        if (this.failures + 1 < WATCH_ERROR_FROM_ATTEMPT) {
          recordInfo("sync", "Could not reach the mail server yet; trying again", detail);
        } else {
          reportError("sync", "Could not keep a live connection to the mail server", detail);
        }
      }
      if (client) this.dropped(client);
    }
  }

  /** The connection ended (or never started): forget it and try again after a pause. */
  private dropped(client: ImapFlow): void {
    if (this.client !== client) return;
    this.client = null;
    this.live = false;
    if (client.usable) void client.close();
    if (this.stopped || this.retry) return;
    // A drop with no network is not a failed try: do not grow the backoff or count toward an error.
    if (!this.isOnline()) {
      this.retryIn(WATCH_OFFLINE_RECHECK_MS);
      return;
    }
    const wait = WATCH_BACKOFF_MS[Math.min(this.failures, WATCH_BACKOFF_MS.length - 1)];
    this.failures += 1;
    this.retryIn(wait);
  }

  private retryIn(wait: number): void {
    if (this.stopped || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.connect();
    }, wait);
  }

  private changed(): void {
    if (this.stopped || this.notify) return;
    this.notify = setTimeout(() => {
      this.notify = null;
      if (!this.stopped) this.onChange();
    }, WATCH_DEBOUNCE_MS);
  }
}

/** IMAP + SMTP provider for discovered, manual and previously saved accounts. */
export class ImapProvider implements MailProvider {
  private readonly connection: ImapConnection;
  /** For older mail only, so nothing the person is waiting for is ever behind those downloads. */
  private readonly older: ImapConnection;
  private olderRefusedUntil = 0;
  private watcher: ImapWatcher | null = null;
  private readonly settings: ImapSettings;
  private folderPaths: FolderPaths | null = null;
  /** The Archive tab is Gmail's All Mail, which also holds Inbox, sent and draft mail. */
  private archiveIsAllMail = false;
  /** The server's other mailboxes, each shown inside one of MiniMail's folders (see `imap-folders.ts`). */
  private extras: ExtraMailbox[] = [];
  private foldersReadAt = 0;
  /** folder -> mailbox ("" is the folder's own) -> uid -> summary, so polling only downloads new messages. */
  private readonly cache = new Map<MailFolder, Map<string, Map<number, MessageSummary>>>();
  /** Each extra mailbox as it was last read, so one that has not changed is not opened again. */
  private readonly seen = new Map<string, { signature: string; limit: number; uids: number[]; at: number }>();
  /** Extra mailboxes being downloaded for the first time, which no list waits for. */
  private readonly importing = new Map<string, Promise<void>>();
  private imported: ImportProgress = { done: 0, total: 0 };
  /** Extra mailboxes whose failure was recorded, so it is not recorded again at every refresh. */
  private readonly failing = new Set<string>();
  /** How many times the person changed mail of each extra mailbox, so a read that began before is not trusted after. */
  private readonly touched = new Map<string, number>();
  /** Ids that left an extra mailbox this session (never used again), so a download under way does not bring them back. */
  private readonly left = new Set<string>();
  /** Where mail moved out of an extra mailbox this session was, so moving it back (an Undo) returns it there. */
  private readonly origins = new Map<string, ExtraMailbox>();
  private closed = false;
  /** Told how far the download of newly found folders has got, and `null` when it ends. */
  onImport: (progress: ImportProgress | null) => void = () => undefined;
  /** UIDVALIDITY seen for each folder this session, saved next to the copy. */
  private readonly validity = new Map<MailFolder, string>();
  /** Tail of the list currently running (or last run) for each folder and extra mailbox. */
  private readonly listQueue = new Map<string, Promise<undefined>>();
  /** Recently opened messages, oldest first. */
  private readonly details = new Map<string, MessageDetail>();

  constructor(
    private readonly account: Account,
    private readonly getAuth: () => Promise<MailAuth>,
    /** Keeps the last list between launches; omit for a memory-only cache. */
    private readonly persist?: SummaryStore,
    /** Keeps the text of downloaded messages between launches; omit to download a message each time it is opened. */
    private readonly bodies?: BodyView,
  ) {
    if (account.imapSettings) {
      this.settings = account.imapSettings;
    } else if (account.provider === "zoho") {
      this.settings = zohoSettings(account.email, account.zohoRegion ?? "com", account.zohoWorkplace ?? false);
    } else {
      const { imapHost, smtpHost } = endpointsFor(account);
      this.settings = {
        incoming: { host: imapHost, port: 993, security: "tls", username: account.email },
        outgoing: { host: smtpHost, port: 465, security: "tls", username: account.email },
        serverSavesSent: true,
      };
    }
    this.connection = new ImapConnection(this.settings.incoming, getAuth);
    this.older = new ImapConnection(this.settings.incoming, getAuth, OLDER_IDLE_CLOSE_MS);
  }

  /**
   * Runs a download of older mail on a connection of its own, so nothing the person is waiting for is ever
   * behind it. A server that will not open a second one has it downloaded over the first, in turn.
   */
  private async useOlder<T>(task: (client: ImapFlow) => Promise<T>): Promise<T> {
    if (Date.now() < this.olderRefusedUntil) return this.connection.use("background", task);
    try {
      await this.older.open();
    } catch (error) {
      this.olderRefusedUntil = Date.now() + OLDER_RETRY_MS;
      reportWarning("sync", "Could not open a second connection for older mail; it downloads over the first", describeError(error), {
        accountId: this.account.id,
      });
      return this.connection.use("background", task);
    }
    return this.older.use("background", task);
  }

  async verify(): Promise<void> {
    try {
      await this.connection.use("foreground", async (client) => {
        await this.resolveFolders(client);
      });
    } catch (error) {
      throw new Error(this.account.provider === "imap" ? `Incoming mail: ${describeError(error)}` : this.friendlyAuthError(error));
    }
    if (this.account.provider === "imap") {
      const transport = await this.smtpTransport();
      try {
        await transport.verify();
      } catch (error) {
        throw new Error(`Outgoing mail: ${describeError(error)}`);
      } finally {
        transport.close();
      }
    }
  }

  /** The last list for this folder: this session's, else the copy from a previous launch. */
  cached(folder: MailFolder): MessageSummary[] {
    const held = this.cache.get(folder);
    const rows = [...(held?.values() ?? [])].flatMap((mailbox) => [...mailbox.values()]);
    const everyMailbox = this.folderPaths !== null && ["", ...this.extrasOf(folder).map((extra) => extra.key)].every((key) => held?.has(key));
    if (!everyMailbox) {
      for (const row of this.persist?.load(folder)?.messages ?? []) if (!held?.has(keyOf(row))) rows.push(row);
    }
    return byNewest(rows).slice(0, MAIL_WINDOW);
  }

  /** The extra mailboxes shown in a folder. Pinned is a view of the Inbox, extra mailboxes included. */
  private extrasOf(folder: MailFolder): ExtraMailbox[] {
    const shown = folder === "pinned" ? "inbox" : folder;
    return this.extras.filter((extra) => extra.folder === shown);
  }

  /** Rebuilds the uid-keyed map of one mailbox from stored rows. */
  private fromRows(rows: readonly MessageSummary[], key: string, uidValidity?: string): Map<number, MessageSummary> {
    const map = new Map<number, MessageSummary>();
    for (const row of rows) {
      const ref = parseNativeId(nativeIdOf(row) ?? "");
      if (ref && ref.key === key && (uidValidity === undefined || !key || ref.uidValidity === uidValidity)) map.set(ref.uid, row);
    }
    return map;
  }

  private hold(folder: MailFolder, key: string, rows: Map<number, MessageSummary>): void {
    let held = this.cache.get(folder);
    if (!held) this.cache.set(folder, (held = new Map()));
    held.set(key, rows);
  }

  /** Forgets what this session read of a folder, so the next list asks the server again. */
  private forgetSession(folder: MailFolder): void {
    this.cache.delete(folder);
    for (const name of this.seen.keys()) if (name.startsWith(`${folder}/`)) this.seen.delete(name);
  }

  /**
   * Lists of one mailbox run one after another (as the mailbox lock used to enforce), so a second
   * list sees the first one's results instead of downloading the same previews again.
   */
  private serialized<T>(name: string, task: () => Promise<T>): Promise<T> {
    const previous = this.listQueue.get(name) ?? Promise.resolve();
    const run = previous.then(task, task);
    this.listQueue.set(
      name,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** Resolves once every list that is running or queued has finished, of the folders and of these extra mailboxes. */
  private async listsIdle(folder: MailFolder, nativeIds: readonly string[]): Promise<void> {
    const targeted = new Set(nativeIds.map((nativeId) => parseNativeId(nativeId)?.key));
    // The first downloads of other folders are not waited for: they can take minutes (see `left`).
    const waited = [...this.listQueue].filter(([name]) => {
      if (name === "imports" || this.importing.has(name)) return false;
      const [of, key] = name.split("/");
      return key === undefined || (of === folder && targeted.has(key));
    });
    await Promise.all(waited.map(([, tail]) => tail));
  }

  /** One list that never ends would hold every later list of the mailbox behind it, so each has a deadline. */
  private deadline<T>(work: Promise<T>): Promise<T> {
    return withDeadline(work, LIST_DEADLINE_MS, "The server took too long to answer.", () => this.connection.abort());
  }

  async list(folder: MailFolder, limit: number): Promise<MessageSummary[]> {
    const own = await this.serialized(folder, () => this.deadline(this.listNow(folder, null, limit)));
    const extras = this.extrasOf(folder);
    if (extras.length === 0) return own;
    const rows = [...own];
    for (const extra of extras) rows.push(...(await this.listExtra(folder, extra, limit)));
    // The newest of every mailbox, so together they hold the newest of the folder.
    return byNewest(rows).slice(0, limit);
  }

  /** The window of one extra mailbox. It failing never fails the folder: its stored mail is answered instead. */
  private async listExtra(folder: MailFolder, extra: ExtraMailbox, limit: number): Promise<MessageSummary[]> {
    const name = `${folder}/${extra.key}`;
    const kept = () =>
      byNewest(this.cache.get(folder)?.get(extra.key)?.values() ?? this.fromRows(this.persist?.load(folder)?.messages ?? [], extra.key).values());
    // Never downloaded: that can take minutes, so it happens beside the lists, which show it as it arrives.
    if (folder !== "pinned" && this.persist?.mailbox && !this.persist.mailbox(folder, extra.key) && !this.seen.has(name)) {
      this.importExtra(folder, extra);
      return kept().slice(0, limit);
    }
    try {
      const rows = await this.serialized(name, () => this.deadline(this.syncExtra(folder, extra, limit)));
      this.failing.delete(name);
      return rows;
    } catch (error) {
      // expected: `reportMailbox` records it, once until the folder is read again.
      this.reportMailbox(name, extra, error);
      return kept().slice(0, limit);
    }
  }

  private importExtra(folder: MailFolder, extra: ExtraMailbox): void {
    const name = `${folder}/${extra.key}`;
    if (this.closed || this.importing.has(name) || !isNetworkOnline()) return;
    // One mailbox at a time, so a server with many folders is not asked about all of them at once.
    const run = this.serialized("imports", () =>
      this.serialized(name, async () => {
        if (this.closed || !isNetworkOnline()) return;
        await this.deadline(
          this.syncExtra(folder, extra, MAIL_WINDOW, (done, total) => {
            this.imported = { done: this.imported.done + done, total: this.imported.total + total };
            // An empty folder has nothing to count.
            if (this.imported.total > 0) this.onImport(this.imported);
          }),
        );
        this.failing.delete(name);
      }),
    )
      // expected: `reportMailbox` records it; the next list tries the download again.
      .catch((error) => this.reportMailbox(name, extra, error))
      .finally(() => {
        this.importing.delete(name);
        if (this.importing.size > 0) return;
        this.imported = { done: 0, total: 0 };
        this.onImport(null);
      });
    this.importing.set(name, run);
  }

  /** Resolves once the extra mailboxes being downloaded for the first time are done with. */
  async importsSettled(): Promise<void> {
    await Promise.all(this.importing.values());
  }

  private reportMailbox(name: string, extra: ExtraMailbox, error: unknown): void {
    if (this.closed || this.failing.has(name)) return;
    this.failing.add(name);
    reportSyncFailure("Could not sync a mail folder", error, { accountId: this.account.id, context: extra.path });
  }

  /** Reads an extra mailbox when the server says it changed since the last read. */
  private async syncExtra(
    folder: MailFolder,
    extra: ExtraMailbox,
    limit: number,
    progress?: (done: number, total: number) => void,
  ): Promise<MessageSummary[]> {
    const name = `${folder}/${extra.key}`;
    const status = await this.connection.use("background", (client) =>
      client.status(extra.path, { messages: true, uidNext: true, uidValidity: true, unseen: true, highestModseq: true }),
    );
    if (!status) throw new Error("The server did not say what the folder holds.");
    const mark = this.persist?.mailbox?.(folder, extra.key);
    // Renumbered: all of it is downloaded again, which the next list starts as a first download, with its count.
    if (!progress && folder !== "pinned" && mark && mark.uidValidity !== String(status.uidValidity)) {
      this.persist?.remove?.(folder, this.storedIds(folder, extra.key));
      this.persist?.setMailbox?.(folder, extra.key, null);
      this.cache.get(folder)?.delete(extra.key);
      this.seen.delete(name);
      this.importExtra(folder, extra);
      return [];
    }
    const signature = [status.uidValidity, status.uidNext, status.messages, status.unseen, status.highestModseq].join(":");
    const last = this.seen.get(name);
    const held = this.cache.get(folder)?.get(extra.key);
    // Without a modification counter a star set elsewhere changes none of these, so it is read now and then anyway.
    const trusted = status.highestModseq !== undefined || (last !== undefined && Date.now() - last.at < SAFETY_POLL_MS);
    if (last && held && last.signature === signature && last.limit >= limit && trusted) {
      return byNewest(last.uids.flatMap((uid) => held.get(uid) ?? [])).slice(0, limit);
    }
    const touched = this.touched.get(extra.key);
    const rows = await this.listNow(folder, extra, limit, progress);
    if (this.touched.get(extra.key) === touched) {
      this.seen.set(name, { signature, limit, uids: rows.map((row) => parseNativeId(nativeIdOf(row) ?? "")!.uid), at: Date.now() });
    }
    const before = this.persist?.mailbox?.(folder, extra.key);
    this.persist?.setMailbox?.(folder, extra.key, {
      uidValidity: String(status.uidValidity ?? ""),
      complete: before?.complete ?? false,
      top: before?.top ?? "",
    });
    return rows;
  }

  /** Lists the window of one mailbox of a folder: its own (`extra` null) or an extra one. */
  private async listNow(
    folder: MailFolder,
    extra: ExtraMailbox | null,
    limit: number,
    progress?: (done: number, total: number) => void,
  ): Promise<MessageSummary[]> {
    const started = performance.now();
    const lap = (what: string, extraText = "") =>
      perfLog(
        `imap ${this.account.provider} ${folder}${extra ? ` (extra ${extra.key})` : ""}: ${what}`,
        `${Math.round(performance.now() - started)}ms into list${extraText}`,
      );
    const key = extra?.key ?? "";

    // Step 1: which messages are in the window, with their current flags (cheap, one command).
    const window = await this.connection.use("background", async (client) => {
      const paths = await this.resolveFolders(client);
      lap("connected, folders resolved");
      const path = extra ? extra.path : paths[folder === "pinned" ? "inbox" : folder];
      if (!path) return null;

      const lock = await client.getMailboxLock(path, { readOnly: true });
      try {
        const mailbox = client.mailbox || undefined;
        const exists = mailbox ? mailbox.exists : 0;
        const uidValidity = String(mailbox ? mailbox.uidValidity : "");
        const flags = new Map<number, Set<string>>();
        /** True when the window is everything the mailbox holds. */
        let whole = exists === 0 || (folder !== "pinned" && exists <= limit);
        if (exists > 0 && folder === "pinned") {
          const found = await client.search({ flagged: true }, { uid: true });
          const uids = (found || []).slice(-limit);
          whole = (found || []).length <= limit;
          if (uids.length > 0) {
            for await (const message of client.fetch(uids, { uid: true, flags: true }, { uid: true })) {
              flags.set(message.uid, message.flags ?? new Set());
            }
          }
        } else if (exists > 0 && !extra && folder === "archive" && this.archiveIsAllMail) {
          await this.readArchivedWindow(client, exists, limit, flags);
        } else if (exists > 0) {
          const start = Math.max(1, exists - limit + 1);
          for await (const message of client.fetch(`${start}:*`, { uid: true, flags: true })) {
            flags.set(message.uid, message.flags ?? new Set());
          }
        }
        return { path, uidValidity, flags, whole };
      } finally {
        lock.release();
      }
    });
    if (!window) return [];
    const { path, uidValidity, flags: windowFlags, whole } = window;
    const previousValidity = extra ? this.persist?.mailbox?.(folder, key)?.uidValidity : this.scopeOf(folder);
    // The server renumbered the mailbox: the stored rows belong to other messages now.
    if (previousValidity !== undefined && previousValidity !== uidValidity) {
      this.cache.get(folder)?.delete(key);
      this.persist?.remove?.(folder, this.storedIds(folder, key));
      if (extra) this.persist?.setMailbox?.(folder, key, null);
      else this.persist?.setMark?.(folder, null);
    }
    if (!extra) {
      this.validity.set(folder, uidValidity);
      // The server renumbered the folder: text saved under the old numbers belongs to other messages now.
      this.bodies?.retire(folder, uidValidity);
    }
    const save = (rows: Map<number, MessageSummary>) => {
      if (extra) this.persist?.put?.(folder, byNewest(rows.values()).filter((row) => !this.left.has(nativeIdOf(row) ?? "")));
      else this.persist?.save(folder, { uidValidity, messages: byNewest(rows.values()) });
    };

    // This session's copy, else last launch's if the server still numbers messages the same way.
    let known = this.cache.get(folder)?.get(key);
    if (!known) {
      const stored = this.persist?.load(folder);
      known =
        stored && (extra || stored.uidValidity === uidValidity)
          ? this.fromRows(stored.messages, key, uidValidity)
          : new Map<number, MessageSummary>();
    }
    // The copy loaded holds the newest by date; a message moved in lately can be old and still stored.
    for (const uid of windowFlags.keys()) {
      if (known.has(uid)) continue;
      const row = this.persist?.row?.(folder, idIn(extra, uidValidity, uid));
      if (row) known.set(uid, row);
    }
    if (windowFlags.size === 0) {
      this.hold(folder, key, new Map());
      if (!extra) this.persist?.save(folder, { uidValidity, messages: [] });
      if (whole) this.forgetOutside(folder, key, uidValidity, windowFlags, 0);
      return [];
    }

    // Step 2: download previews only for messages we have not seen, newest first and in small
    // batches. The mailbox lock is released between batches so opening a message never has to
    // wait for a whole refresh; on a slow server a refresh can take a minute.
    // A row saved from headers alone that is now among the newest gets its preview like a new one.
    const fresh = [...windowFlags.keys()].filter((uid) => !known.has(uid) || known.get(uid)?.partial).sort((a, b) => b - a);
    lap("flags read", `, ${windowFlags.size} in window, ${fresh.length} new`);
    progress?.(0, fresh.length);
    const working = new Map(known);

    // Rows saved before sender authentication or the unsubscribe address was recorded get them
    // from their headers alone: one small command per 50 messages instead of downloading every
    // preview again.
    const legacy = [...windowFlags.keys()].filter((uid) => {
      const row = working.get(uid);
      return (
        row !== undefined &&
        (row.authenticated === undefined ||
          row.unsubscribe === undefined ||
          (row.unsubscribe !== null && row.unsubscribe.listId === undefined))
      );
    });
    if (legacy.length > 0) {
      await this.backfillHeaders(path, legacy, working);
      save(working);
      lap("headers backfilled", `, ${legacy.length} messages`);
    }
    let downloaded = 0;
    let batchSize = BATCH_FIRST;
    for (let offset = 0; offset < fresh.length; ) {
      const batch = fresh.slice(offset, offset + batchSize);
      const batchStarted = performance.now();
      await this.connection.use("background", async (client) => {
        const lock = await client.getMailboxLock(path, { readOnly: true });
        try {
          for await (const message of client.fetch(
            batch,
            {
              uid: true,
              flags: true,
              envelope: true,
              internalDate: true,
              bodyStructure: true,
              threadId: true,
              source: { maxLength: PREVIEW_BYTES },
            },
            { uid: true },
          )) {
            downloaded += message.source?.length ?? 0;
            working.set(message.uid, await this.summarize(folder, message, idIn(extra, uidValidity, message.uid)));
          }
        } finally {
          lock.release();
        }
      });
      offset += batch.length;
      batchSize = nextBatchSize((performance.now() - batchStarted) / batch.length);
      lap("previews batch", `, ${offset}/${fresh.length}, next ${batchSize}`);
      progress?.(batch.length, 0);
      // Keep progress: a refresh cut short (quit, dropped connection) resumes from here.
      save(working);
    }
    if (fresh.length > 0) {
      lap("previews downloaded and parsed", `, ${Math.round(downloaded / 1024)} KB`);
    }

    const next = new Map<number, MessageSummary>();
    for (const [uid, flags] of windowFlags) {
      const row = working.get(uid);
      if (row && !this.left.has(nativeIdOf(row) ?? "")) {
        next.set(uid, { ...row, unread: !flags.has("\\Seen"), pinned: flags.has("\\Flagged") });
      }
    }
    // A smaller list (a first page) must not throw away older mail a bigger one already
    // downloaded: rows older than this window stay cached for the next full list to check.
    // Rows inside the window that the server no longer has are gone (moved or deleted).
    // Pinned is a search, not a range, so anything outside its answer is simply unflagged.
    const kept = new Map(next);
    // In Gmail's All Mail the window skips Inbox, sent and draft mail, so an older row's labels
    // are unknown until a scan reaches it: only what the scan vouched for is kept.
    if (folder !== "pinned" && !(folder === "archive" && this.archiveIsAllMail)) {
      const oldestInWindow = Math.min(...windowFlags.keys());
      const older = [...working].filter(([uid]) => uid < oldestInWindow).sort(([a], [b]) => b - a);
      for (const [uid, row] of older.slice(0, Math.max(0, MAX_KEPT - kept.size))) kept.set(uid, row);
    }
    this.hold(folder, key, kept);
    save(kept);
    // Older rows stay stored (the history); what the window covers and no longer lists has left the mailbox.
    this.forgetOutside(folder, key, uidValidity, windowFlags, whole ? 0 : Math.min(...windowFlags.keys()));
    return byNewest(next.values());
  }

  /** Fills `authenticated` and `unsubscribe` on cached rows from their headers alone. */
  private async backfillHeaders(
    path: string,
    uids: readonly number[],
    working: Map<number, MessageSummary>,
  ): Promise<void> {
    for (let offset = 0; offset < uids.length; offset += HEADER_BATCH) {
      const batch = uids.slice(offset, offset + HEADER_BATCH);
      const answered = new Set<number>();
      await this.connection.use("background", async (client) => {
        const lock = await client.getMailboxLock(path, { readOnly: true });
        try {
          for await (const message of client.fetch(
            batch,
            { uid: true, headers: ["authentication-results", "list-unsubscribe", "list-unsubscribe-post", "list-id"] },
            { uid: true },
          )) {
            const row = working.get(message.uid);
            if (!row) continue;
            answered.add(message.uid);
            const raw = message.headers ? message.headers.toString("latin1") : "";
            working.set(message.uid, {
              ...row,
              authenticated: isAuthenticated(firstHeader(raw, "authentication-results"), row.from.email),
              unsubscribe: parseUnsubscribe(
                firstHeader(raw, "list-unsubscribe"),
                firstHeader(raw, "list-unsubscribe-post"),
                firstHeader(raw, "list-id"),
              ),
            });
          }
        } finally {
          lock.release();
        }
      });
      // A message the server did not return (deleted meanwhile) is marked unverified so it is not asked again.
      for (const uid of batch) {
        const row = working.get(uid);
        if (row && !answered.has(uid)) {
          working.set(uid, {
            ...row,
            authenticated: row.authenticated ?? false,
            unsubscribe: row.unsubscribe ? { ...row.unsubscribe, listId: row.unsubscribe.listId ?? null } : (row.unsubscribe ?? null),
          });
        }
      }
    }
  }

  /** The list's row for a message: this session's, else the stored one, however old. */
  private rowOf(folder: MailFolder, nativeId: string): MessageSummary | undefined {
    const ref = parseNativeId(nativeId);
    const remembered = ref ? this.cache.get(folder)?.get(ref.key)?.get(ref.uid) : undefined;
    if (remembered && nativeIdOf(remembered) === nativeId) return remembered;
    return this.persist?.row
      ? this.persist.row(folder, nativeId)
      : this.persist?.load(folder)?.messages.find((row) => nativeIdOf(row) === nativeId);
  }

  /** The ids of the stored rows of one mailbox of a folder. */
  private storedIds(folder: MailFolder, key: string): string[] {
    return (this.persist?.index?.(folder) ?? []).map((entry) => entry.nativeId).filter((nativeId) => parseNativeId(nativeId)?.key === key);
  }

  /** Forgets stored rows of a mailbox numbered `from` or higher that the window just read no longer lists. */
  private forgetOutside(folder: MailFolder, key: string, uidValidity: string, present: ReadonlyMap<number, unknown>, from: number): void {
    const gone = this.storedIds(folder, key).filter((nativeId) => {
      const ref = parseNativeId(nativeId)!;
      return (key !== "" && ref.uidValidity !== uidValidity) || (ref.uid >= from && !present.has(ref.uid));
    });
    this.persist?.remove?.(folder, gone);
    // An extra mailbox has no `retire`, so its saved text goes with the rows (not for Pinned, where a row leaves by losing its star).
    if (key !== "" && folder !== "pinned") this.bodies?.remove(folder, gone);
  }

  /** Forgets what is stored of mailboxes the server no longer has, or that now belong to another folder. */
  private forgetVanished(): void {
    for (const folder of ["inbox", "pinned", "sent", "drafts", "archive", "trash", "spam"] as const) {
      const present = new Set(this.extrasOf(folder).map((extra) => extra.key));
      const gone = (this.persist?.index?.(folder) ?? []).map((entry) => entry.nativeId).filter((nativeId) => {
        const key = parseNativeId(nativeId)?.key;
        return Boolean(key) && !present.has(key!);
      });
      this.persist?.remove?.(folder, gone);
      if (folder !== "pinned") this.bodies?.remove(folder, gone);
      for (const key of this.persist?.mailboxes?.(folder) ?? []) if (!present.has(key)) this.persist?.setMailbox?.(folder, key, null);
      for (const key of this.cache.get(folder)?.keys() ?? []) if (key && !present.has(key)) this.cache.get(folder)!.delete(key);
    }
  }

  /** Forgets messages the server no longer has in this folder (moved or deleted elsewhere). */
  private forgetGone(folder: MailFolder, nativeIds: readonly string[]): void {
    if (nativeIds.length === 0) return;
    const twins: MailFolder[] = folder === "inbox" || folder === "pinned" ? ["inbox", "pinned"] : [folder];
    for (const name of twins) {
      this.persist?.remove?.(name, nativeIds);
      for (const nativeId of nativeIds) {
        const ref = parseNativeId(nativeId);
        const held = ref ? this.cache.get(name)?.get(ref.key) : undefined;
        const row = ref ? held?.get(ref.uid) : undefined;
        if (row && nativeIdOf(row) === nativeId) held!.delete(ref!.uid);
        this.details.delete(detailKey(name, nativeId));
      }
    }
    this.bodies?.remove(folder, nativeIds);
    // Gmail keeps a message's number in All Mail when it is archived, so only a full comparison finds it there.
    if (this.archiveIsAllMail) this.persist?.setMark?.("archive", null);
  }

  /** Sorts messages by the mailbox they are in. Ids of a mailbox this server does not have are left out. */
  private placesOf(paths: FolderPaths, folder: MailFolder, nativeIds: readonly string[]): Place[] {
    const places = new Map<string, Place>();
    const extras = this.extrasOf(folder);
    for (const nativeId of nativeIds) {
      const ref = parseNativeId(nativeId);
      if (!ref) continue;
      const path = ref.key ? extras.find((extra) => extra.key === ref.key)?.path : paths[folder === "pinned" ? "inbox" : folder];
      if (!path) continue;
      const name = `${ref.key}.${ref.uidValidity ?? ""}`;
      let place = places.get(name);
      if (!place) places.set(name, (place = { path, key: ref.key, uidValidity: ref.uidValidity, messages: [] }));
      place.messages.push({ nativeId, uid: ref.uid });
    }
    return [...places.values()];
  }

  /** Whether the mailbox just opened still numbers its messages the way these ids do. */
  private sameNumbering(client: ImapFlow, place: Place): boolean {
    return place.uidValidity === undefined || !client.mailbox || String(client.mailbox.uidValidity) === place.uidValidity;
  }

  /**
   * Downloads the rows of every message of a folder that is not stored: all of it the first time, then
   * what is numbered above the mark. Only headers are read; previews come later (`fillPreviews`).
   */
  async fillHistory(folder: MailFolder, control: HistoryControl): Promise<void> {
    const persist = this.persist;
    if (!persist?.index || !persist.mark || !persist.setMark || !persist.put || folder === "pinned" || folder === "drafts") return;
    // A folder still being downloaded for the first time has no mark yet.
    await this.importsSettled();

    interface Job {
      extra: ExtraMailbox | null;
      path: string;
      scope: string;
      missing: number[];
      top: number;
    }
    const jobs: Job[] = [];
    let have: Set<string> | undefined;
    const paths = await this.useOlder((client) => this.resolveFolders(client));
    const mailboxes: (ExtraMailbox | null)[] = [null, ...this.extrasOf(folder)];
    for (const extra of mailboxes) {
      const stored = extra ? persist.mailbox?.(folder, extra.key) : undefined;
      const scope = extra ? stored?.uidValidity : this.scopeOf(folder);
      const path = extra ? extra.path : paths[folder];
      // Never listed here: the list comes first (it settles the numbering).
      if (scope === undefined || !path) continue;
      const mark = extra ? stored : persist.mark(folder);
      const above = mark?.complete ? Number(mark.top) || 0 : 0;
      if (!control.keepGoing()) return;
      const found = await this.useOlder(async (client) => {
        const lock = await client.getMailboxLock(path, { readOnly: true });
        try {
          const mailbox = client.mailbox || undefined;
          if (!mailbox || String(mailbox.uidValidity) !== scope) return null;
          if (mailbox.exists === 0) return [] as number[];
          // `n:*` always answers with the newest message, even one below n.
          const uids = await client.search(above ? { uid: `${above + 1}:*` } : { all: true }, { uid: true });
          return (uids || []).filter((uid) => uid > above);
        } finally {
          lock.release();
        }
      });
      if (!found) continue;
      const onDisk = (have ??= new Set(persist.index(folder).map((entry) => entry.nativeId)));
      let missing = found.filter((uid) => !onDisk.has(idIn(extra, scope, uid))).sort((a, b) => b - a);
      const top = found.reduce((highest, uid) => Math.max(highest, uid), above);

      // In Gmail's All Mail only the archived mail belongs to Archive; the labels say which, before anything else is read.
      if (!extra && folder === "archive" && this.archiveIsAllMail) {
        const archived: number[] = [];
        for (let offset = 0; offset < missing.length; offset += ALL_MAIL_CHUNK) {
          if (!control.keepGoing()) return;
          await this.useOlder(async (client) => {
            const lock = await client.getMailboxLock(path, { readOnly: true });
            try {
              for await (const message of client.fetch(missing.slice(offset, offset + ALL_MAIL_CHUNK), { uid: true, labels: true }, { uid: true })) {
                if (isArchivedInGmail(message.labels)) archived.push(message.uid);
              }
            } finally {
              lock.release();
            }
          });
        }
        missing = archived.sort((a, b) => b - a);
      }
      jobs.push({ extra, path, scope, missing, top });
    }

    const total = jobs.reduce((sum, job) => sum + job.missing.length, 0);
    let done = 0;
    for (const { extra, path, scope, missing, top } of jobs) {
      for (let offset = 0; offset < missing.length; offset += HISTORY_BATCH) {
        if (!control.keepGoing()) return;
        control.progress(done + offset, total);
        const rows: MessageSummary[] = [];
        await this.useOlder(async (client) => {
          const lock = await client.getMailboxLock(path, { readOnly: true });
          try {
            for await (const message of client.fetch(
              missing.slice(offset, offset + HISTORY_BATCH),
              { uid: true, flags: true, envelope: true, internalDate: true, bodyStructure: true, threadId: true, headers: ROW_HEADERS },
              { uid: true },
            )) {
              rows.push(await this.summarize(folder, message, idIn(extra, scope, message.uid)));
            }
          } finally {
            lock.release();
          }
        });
        // A list may have stored some of these meanwhile, preview and all: those are not overwritten.
        persist.put(folder, persist.row ? rows.filter((row) => !persist.row!(folder, nativeIdOf(row) ?? "")) : rows);
      }
      done += missing.length;
      const mark = { complete: true, top: String(top) };
      if (extra) persist.setMailbox?.(folder, extra.key, { uidValidity: scope, ...mark });
      else persist.setMark(folder, mark);
    }
    control.progress(total, total);
  }

  async count(folder: MailFolder, since?: Date): Promise<number> {
    if (folder === "pinned" || folder === "drafts") return 0;
    return this.connection.use("foreground", async (client) => {
      const own = (await this.resolveFolders(client))[folder];
      let count = 0;
      for (const path of [...(own ? [own] : []), ...this.extrasOf(folder).map((extra) => extra.path)]) {
        if (!since) {
          count += (await client.status(path, { messages: true })).messages ?? 0;
          continue;
        }
        const lock = await client.getMailboxLock(path, { readOnly: true });
        try {
          count += (await client.search({ since }, { uid: true }) || []).length;
        } finally {
          lock.release();
        }
      }
      return count;
    });
  }

  async previewsMissing(folder: MailFolder): Promise<string[]> {
    if (folder === "pinned" || folder === "drafts") return [];
    if (this.scopeOf(folder) === undefined && !this.persist?.mailboxes?.(folder).length) return [];
    return (await this.persist?.partial?.(folder)) ?? [];
  }

  async fillPreviews(folder: MailFolder, nativeIds: string[], bulk = false): Promise<number> {
    const wanted = nativeIds.filter((nativeId) => this.rowOf(folder, nativeId)?.partial);
    if (wanted.length === 0 || !this.persist?.put) return 0;
    const rows: MessageSummary[] = [];
    const task = async (client: ImapFlow) => {
      const paths = await this.resolveFolders(client);
      for (const place of this.placesOf(paths, folder, wanted)) {
        const lock = await client.getMailboxLock(place.path, { readOnly: true });
        try {
          // A renumbered folder: these numbers now name other messages. The next list settles it.
          const mailbox = client.mailbox || undefined;
          const scope = place.key ? place.uidValidity : this.scopeOf(folder);
          if (mailbox && scope !== undefined && String(mailbox.uidValidity) !== scope) continue;
          const ids = new Map(place.messages.map((message) => [message.uid, message.nativeId]));
          for await (const message of client.fetch(
            [...ids.keys()],
            { uid: true, flags: true, envelope: true, internalDate: true, bodyStructure: true, threadId: true, source: { maxLength: PREVIEW_BYTES } },
            { uid: true },
          )) {
            rows.push(await this.summarize(folder, message, ids.get(message.uid) ?? String(message.uid)));
          }
        } finally {
          lock.release();
        }
      }
    };
    await (bulk ? this.useOlder(task) : this.connection.use("background", task));
    // A download of older mail runs beside what the person does: a message moved or deleted meanwhile
    // stays gone, and one read or pinned meanwhile keeps that.
    const kept = rows.flatMap((row) => {
      const current = this.rowOf(folder, nativeIdOf(row) ?? "");
      return current ? [{ ...row, unread: current.unread, pinned: current.pinned }] : [];
    });
    this.persist.put(folder, kept);
    return kept.length;
  }

  /** The numbering the ids of a folder belong to, once this session or an earlier one has seen the folder. */
  private scopeOf(folder: MailFolder): string | undefined {
    return this.validity.get(folder) ?? this.persist?.load(folder)?.uidValidity;
  }

  async get(folder: MailFolder, nativeIds: string[]): Promise<MessageDetail[]> {
    const started = performance.now();
    const lap = (what: string, extra = "") =>
      perfLog(
        `imap ${this.account.provider} get ${folder}: ${what}`,
        `${Math.round(performance.now() - started)}ms into get${extra}`,
      );

    // Messages never change once delivered: one opened recently is served from memory, one downloaded
    // before from the saved text (with the list's row for the parts that do change, like the flags).
    const found = new Map<string, MessageDetail>();
    const needImages = new Map<string, StoredBody>();
    const missing: string[] = [];
    for (const nativeId of nativeIds) {
      const remembered = this.details.get(detailKey(folder, nativeId));
      if (remembered) {
        found.set(nativeId, remembered);
        continue;
      }
      const scope = this.bodyScope(folder, nativeId);
      const row = scope === undefined ? undefined : this.rowOf(folder, nativeId);
      const saved = row && scope !== undefined ? this.bodies?.get(folder, nativeId, scope) : undefined;
      if (row && saved) {
        found.set(nativeId, detailFrom(row, saved));
        if (usesCidImages(saved.html) && saved.inline.length > 0) needImages.set(nativeId, saved);
        else this.remember(folder, nativeId, found.get(nativeId)!);
      } else if (parseNativeId(nativeId)) {
        missing.push(nativeId);
      }
    }
    lap("started", `, ${found.size} remembered or saved, ${missing.length} to download`);

    if (missing.length > 0) {
      const asked = new Set<string>();
      const downloaded = await this.download(folder, missing, true, lap, (ids) => ids.forEach((id) => asked.add(id)));
      // The server was asked and did not have them: they were moved or deleted elsewhere.
      this.forgetGone(folder, [...asked].filter((nativeId) => !downloaded.has(nativeId)));
      for (const [nativeId, detail] of downloaded) {
        found.set(nativeId, detail);
        this.remember(folder, nativeId, detail);
      }
    }

    if (needImages.size > 0) {
      await this.connection.use("foreground", async (client) => {
        const paths = await this.resolveFolders(client);
        for (const place of this.placesOf(paths, folder, [...needImages.keys()])) {
          const lock = await client.getMailboxLock(place.path, { readOnly: true });
          try {
            if (!this.sameNumbering(client, place)) continue;
            for (const { nativeId, uid } of place.messages) {
              const saved = needImages.get(nativeId);
              const detail = found.get(nativeId);
              if (!saved || !detail) continue;
              const html = await this.embeddedImages(client, uid, saved.html ?? "", saved.inline);
              const opened = { ...detail, html };
              found.set(nativeId, opened);
              this.remember(folder, nativeId, opened);
            }
          } finally {
            lock.release();
          }
        }
      });
      lap("embedded images", `, ${needImages.size} message(s)`);
    }
    return nativeIds.flatMap((nativeId) => found.get(nativeId) ?? []);
  }

  /**
   * Downloads the text of these messages and keeps it (never the attachments or the embedded images,
   * which are only listed). Opening a message in the next few seconds waits for the batch at most.
   */
  async prefetch(folder: MailFolder, nativeIds: string[]): Promise<number> {
    if (!this.bodies) return 0;
    const wanted = nativeIds.filter((nativeId) => {
      const scope = parseNativeId(nativeId) ? this.bodyScope(folder, nativeId) : undefined;
      return scope !== undefined && this.bodies!.missing(folder, [nativeId], scope).length > 0;
    });
    if (wanted.length === 0) return 0;
    return (await this.download(folder, wanted, false)).size;
  }

  /** The numbering a message's saved text is kept under; undefined while its folder was never listed. */
  private bodyScope(folder: MailFolder, nativeId: string): string | undefined {
    return parseNativeId(nativeId)?.key ? OWN_SCOPE : this.scopeOf(folder);
  }

  /**
   * One command for the batch (envelope, flags, structure and a preview), then one for the readable parts
   * of each message: its text, its HTML and its invitation. Files and embedded images are never asked for
   * here; with `embed`, the images the text uses are fetched after it, for the message being opened.
   */
  private async download(
    folder: MailFolder,
    nativeIds: string[],
    embed: boolean,
    lap: (what: string, extra?: string) => void = () => undefined,
    /** Called once a mailbox is open and the server is about to be asked for these messages. */
    asking: (nativeIds: string[]) => void = () => undefined,
  ): Promise<Map<string, MessageDetail>> {
    const opened = new Map<string, MessageDetail>();
    await this.connection.use(embed ? "foreground" : "background", async (client) => {
      const paths = await this.resolveFolders(client);
      for (const place of this.placesOf(paths, folder, nativeIds)) {
        const lock = await client.getMailboxLock(place.path, { readOnly: true });
        lap("mailbox lock acquired");
        try {
          const scope = place.key ? OWN_SCOPE : String(client.mailbox ? client.mailbox.uidValidity : "");
          asking(place.messages.map((message) => message.nativeId));
          // A renumbered extra mailbox: these messages are not there any more.
          if (!this.sameNumbering(client, place)) continue;
          const ids = new Map(place.messages.map((message) => [message.uid, message.nativeId]));
          const heads: FetchMessageObject[] = [];
          for await (const message of client.fetch(
            [...ids.keys()],
            {
              uid: true,
              flags: true,
              envelope: true,
              internalDate: true,
              bodyStructure: true,
              threadId: true,
              source: { maxLength: PREVIEW_BYTES },
              headers: ["references"],
            },
            { uid: true },
          )) {
            heads.push(message);
          }
          for (const message of heads) {
            const plan = planBody(message.bodyStructure);
            const readable = [...plan.html, ...plan.text, ...(plan.calendar ? [plan.calendar] : [])];
            const response = readable.length
              ? await client.fetchOne(
                  String(message.uid),
                  { bodyParts: readable.map((part) => ({ key: part.key, maxLength: MAX_TEXT_PART_BYTES })) },
                  { uid: true },
                )
              : undefined;
            // The message left the folder between the two commands.
            if (response === false) continue;
            const parts = response?.bodyParts;
            const read = (list: typeof plan.html): string | null =>
              list.length ? list.map((part) => decodeText(parts?.get(part.key) ?? Buffer.alloc(0), part.encoding, part.charset)).join("\n") : null;

            const nativeId = ids.get(message.uid) ?? String(message.uid);
            const summary = await this.summarize(folder, message, nativeId);
            // A row saved from headers alone gets its preview now that the text is here.
            if (this.persist?.row?.(folder, nativeId)?.partial) this.persist.put?.(folder, [summary]);
            const references = firstHeader(message.headers?.toString("latin1") ?? "", "references");
            const event = plan.calendar
              ? parseIcs(decodeText(parts?.get(plan.calendar.key) ?? Buffer.alloc(0), plan.calendar.encoding, plan.calendar.charset))
              : null;
            const body: StoredBody = {
              cc: contactsFromEnvelope(message.envelope?.cc),
              replyTo: contactsFromEnvelope(message.envelope?.replyTo)[0] ?? null,
              messageId: message.envelope?.messageId ?? null,
              references: normalizeReferences(references),
              html: read(plan.html),
              text: read(plan.text),
              attachments: plan.attachments,
              invitation: event ? invitationFromIcs(event) : null,
              inline: plan.inline.map(({ id, contentType, size, cid, encoding }) => ({ id, contentType, size, cid, encoding })),
            };
            // Mail downloaded ahead of time ranks by its date; pinned mail, like mail being opened, ranks as read now.
            this.bodies?.put(folder, nativeId, scope, body, embed || folder === "pinned" ? undefined : Date.parse(summary.date));
            const html =
              embed && usesCidImages(body.html) && body.inline.length > 0
                ? await this.embeddedImages(client, message.uid, body.html ?? "", body.inline)
                : body.html;
            const detail = detailFrom(summary, body, html);
            if (folder === "drafts") detail.bcc = contactsFromEnvelope(message.envelope?.bcc);
            opened.set(nativeId, detail);
          }
          lap("downloaded", `, ${opened.size} message(s)`);
        } finally {
          lock.release();
        }
      }
    });
    return opened;
  }

  /**
   * The text with the images it embeds by `cid:` put in, for the ones small enough to be worth it. The
   * images are the only parts of a message beyond its text that are ever downloaded for the page, and
   * only when it is opened: a list of them is kept with the text, so nothing of them is fetched ahead of time.
   */
  private async embeddedImages(client: ImapFlow, uid: number, html: string, refs: readonly InlineRef[]): Promise<string> {
    let bytes = 0;
    const chosen = refs
      .filter(
        (ref) =>
          ref.cid !== undefined &&
          html.includes(`cid:${ref.cid}`) &&
          /^image\/(?:png|jpeg|gif|webp|bmp)$/i.test(ref.contentType) &&
          ref.size <= MAX_INLINE_IMAGE_BYTES,
      )
      .slice(0, 25)
      .filter((ref) => {
        bytes += ref.size;
        return bytes <= MAX_ATTACHMENT_BYTES;
      });
    if (chosen.length === 0) return html;
    const response = await client.fetchOne(String(uid), { bodyParts: chosen.map((ref) => ref.id) }, { uid: true });
    const parts = response ? response.bodyParts : undefined;
    if (!parts) return html;
    const images = chosen.flatMap((ref) => {
      const raw = parts.get(ref.id);
      return raw && ref.cid ? [{ cid: ref.cid, contentType: ref.contentType, data: decodeBinary(raw, ref.encoding) }] : [];
    });
    return embedImages(html, images);
  }

  /** Downloads and parses one message in full. */
  private async fetchParsed(folder: MailFolder, nativeId: string): Promise<ParsedMail> {
    const uid = parseNativeId(nativeId)?.uid;
    if (uid === undefined) throw new Error("This message is no longer available.");
    let source: Buffer | undefined;
    await this.connection.use("foreground", async (client) => {
      const paths = await this.resolveFolders(client);
      const [place] = this.placesOf(paths, folder, [nativeId]);
      if (!place) return;
      const lock = await client.getMailboxLock(place.path, { readOnly: true });
      try {
        if (!this.sameNumbering(client, place)) return;
        const message = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (message) source = message.source;
      } finally {
        lock.release();
      }
    });
    if (!source) throw new Error("This message is no longer on the server.");
    return simpleParser(source);
  }

  async attachment(folder: MailFolder, nativeId: string, attachmentId: string): Promise<AttachmentFile> {
    const uid = parseNativeId(nativeId)?.uid;
    if (uid === undefined) throw new Error("This message is no longer available.");
    let file: AttachmentFile | undefined;
    await this.connection.use("foreground", async (client) => {
      const paths = await this.resolveFolders(client);
      const [place] = this.placesOf(paths, folder, [nativeId]);
      if (!place) return;
      const lock = await client.getMailboxLock(place.path, { readOnly: true });
      try {
        if (!this.sameNumbering(client, place)) return;
        // Only this part crosses the network, not the message it came with.
        const { meta, content } = await client.download(String(uid), attachmentId, {
          uid: true,
          chunkSize: ATTACHMENT_CHUNK_BYTES,
        });
        if (!content) return;
        const chunks: Buffer[] = [];
        for await (const chunk of content) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        file = {
          filename: meta?.filename ?? "attachment",
          contentType: meta?.contentType ?? "application/octet-stream",
          data: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks),
        };
      } finally {
        lock.release();
      }
    });
    if (!file) throw new Error("This attachment is no longer in the message.");
    return file;
  }

  async respondToInvitation(folder: MailFolder, nativeId: string, response: InvitationResponse): Promise<void> {
    const parsed = await this.fetchParsed(folder, nativeId);
    const event = calendarEventOf(parsed);
    if (!event) throw new Error("This message has no calendar invitation to answer.");
    const sender = contactsFrom(parsed.from)[0] ?? { name: "", email: "" };
    const recipient = replyRecipient(event, sender);
    if (!recipient.email) throw new Error("The invitation does not say who to reply to.");
    const recipients = [...contactsFrom(parsed.to), ...contactsFrom(parsed.cc)].map((contact) => contact.email);
    const own = replyAddresses(this.account.email, recipients);
    const name = this.account.displayName || this.account.email;
    const invitation = invitationFromIcs(event);
    const wording = replyWording(response, invitation?.title ?? parsed.subject ?? "Invitation", name);
    await this.sendMail({
      to: [{ name: recipient.name, address: recipient.email }],
      subject: wording.subject,
      text: wording.text,
      icalEvent: {
        method: "REPLY",
        content: buildReplyIcs(event, response, own, name),
      },
      // A reply to the invitation's message, so the two can be shown in one conversation.
      ...(parsed.messageId
        ? { inReplyTo: parsed.messageId, references: [...normalizeReferences(parsed.references), parsed.messageId] }
        : {}),
    });
  }

  private remember(folder: MailFolder, nativeId: string, detail: MessageDetail): void {
    const key = detailKey(folder, nativeId);
    this.details.delete(key);
    this.details.set(key, detail);
    // Oldest first: a Map iterates in insertion order.
    while (this.details.size > MAX_REMEMBERED) {
      const oldest = this.details.keys().next().value;
      if (oldest === undefined) break;
      this.details.delete(oldest);
    }
  }

  async act(action: MailAction, folder: MailFolder, nativeIds: string[]): Promise<MailActionResult[]> {
    if (nativeIds.length === 0) return [];
    const results: MailActionResult[] = [];

    // Finish any list already in progress before patching its cached flags.
    await this.listsIdle(folder, nativeIds);
    await this.connection.use("foreground", async (client) => {
      const paths = await this.resolveFolders(client);
      if (!paths[folder === "pinned" ? "inbox" : folder] && nativeIds.some((id) => !parseNativeId(id)?.key)) {
        throw new Error(`This account has no ${folder} folder.`);
      }
      // Each message is changed in the mailbox it is in.
      const places = this.placesOf(paths, folder, nativeIds);
      const placed = new Set(places.flatMap((place) => place.messages.map((message) => message.nativeId)));
      for (const id of nativeIds) {
        if (!placed.has(id)) results.push({ id, status: "failed", error: "The message is no longer in this folder." });
      }
      for (const place of places) {
        if (place.key) {
          this.touched.set(place.key, (this.touched.get(place.key) ?? 0) + 1);
          // A star changes nothing the server counts: read the mailbox again, for this folder and Pinned alike.
          for (const of of [folder, "inbox", "pinned"]) this.seen.delete(`${of}/${place.key}`);
        }
        await this.actIn(client, paths, action, folder, place, results);
      }
    });

    const applied = results.filter((result) => result.status === "applied").map((result) => result.id);
    if (applied.length > 0) {
      // A moved or deleted message has other ids (or none) where it went: what was saved under these is of no use.
      if (action !== "markRead" && action !== "markUnread" && action !== "pin" && action !== "unpin") {
        this.bodies?.remove(folder, applied);
        for (const id of applied) if (parseNativeId(id)?.key) this.left.add(id);
      }
      this.moveRows(action, folder, results);
      this.patchCache(action, folder, applied);
      if (folder === "pinned") this.patchCache(action, "inbox", applied);
      if (folder === "inbox") this.patchCache(action, "pinned", applied);
    }
    return results;
  }

  private async actIn(
    client: ImapFlow,
    paths: FolderPaths,
    action: MailAction,
    folder: MailFolder,
    place: Place,
    results: MailActionResult[],
  ): Promise<void> {
    const lock = await client.getMailboxLock(place.path);
    try {
      // IMAP STORE and MOVE can silently skip UIDs that have already disappeared.
      const present = new Set<number>();
      if (this.sameNumbering(client, place)) {
        for await (const row of client.fetch(place.messages.map((message) => message.uid), { uid: true }, { uid: true })) present.add(row.uid);
      }
      const gone = place.messages.filter((message) => !present.has(message.uid)).map((message) => message.nativeId);
      for (const id of gone) results.push({ id, status: "failed", error: "The message is no longer in this folder." });
      this.forgetGone(folder, gone);
      const found = place.messages.filter((message) => present.has(message.uid));
      if (!found.length) return;

      // A move back goes where the message came from; one batch per destination.
      const to = MOVE_DESTINATION[action];
      const batches = new Map<ExtraMailbox | undefined, typeof found>();
      for (const message of found) {
        const origin = this.origins.get(`${folder}|${message.nativeId}`);
        const back = origin && origin.folder === to && this.extrasOf(to).some((extra) => extra.key === origin.key) ? origin : undefined;
        const batch = batches.get(back);
        if (batch) batch.push(message);
        else batches.set(back, [message]);
      }
      const from = this.extrasOf(folder).find((extra) => extra.key === place.key);

      for (const [back, batch] of batches) {
        const uids = batch.map((message) => message.uid).join(",");
        try {
          const run = async () => {
            switch (action) {
              case "markRead": return client.messageFlagsAdd(uids, ["\\Seen"], { uid: true });
              case "markUnread": return client.messageFlagsRemove(uids, ["\\Seen"], { uid: true });
              case "pin": return client.messageFlagsAdd(uids, ["\\Flagged"], { uid: true });
              case "unpin": return client.messageFlagsRemove(uids, ["\\Flagged"], { uid: true });
              case "deleteForever": return client.messageDelete(uids, { uid: true });
              default: {
                const destination = back?.path ?? paths[action === "unarchive" ? "inbox" : action];
                if (!destination) throw new Error(`This account has no ${action === "unarchive" ? "inbox" : action} folder.`);
                // Before the move: the tags travel with the message, and its number changes after.
                await tagJunk(client, uids, action, folder);
                return client.messageMove(uids, destination, { uid: true });
              }
            }
          };
          const response = await run();
          if (response === false) throw new Error("The server did not confirm the change.");
          for (const { nativeId: id, uid } of batch) {
            const mapping = typeof response === "object" && response ? response.uidMap : undefined;
            const moved = mapping?.get(uid);
            if (mapping?.size && moved === undefined) {
              results.push({ id, status: "unknown", error: "The server did not return a destination for this message." });
              continue;
            }
            const validity = typeof response === "object" && response && "uidValidity" in response ? response.uidValidity : undefined;
            const nextId =
              moved === undefined || (back && validity === undefined) ? undefined : back ? extraNativeId(back.key, String(validity), moved) : String(moved);
            results.push({ id, status: "applied", nextId });
            const origin = this.origins.get(`${folder}|${id}`) ?? from;
            if (to && nextId && origin && !back) this.origins.set(`${to}|${nextId}`, origin);
          }
        } catch (error) {
          // expected: returned as a per-message result, which the page records with the subject.
          for (const { nativeId: id } of batch) results.push({ id, status: "unknown", error: describeError(error) });
        }
      }
    } finally {
      lock.release();
    }
  }

  /**
   * Keeps the row of a moved message under the folder and number it has now: an old message would not
   * be in the newest of its new folder, so no list would ever bring it back.
   */
  private moveRows(action: MailAction, folder: MailFolder, results: readonly MailActionResult[]): void {
    const destination = MOVE_DESTINATION[action];
    if (!destination) return;
    const moved = results.flatMap((result): MessageSummary[] => {
      const row = result.status === "applied" && result.nextId ? this.rowOf(folder, result.id) : undefined;
      return row && result.status === "applied" && result.nextId
        ? [{ ...row, id: makeMessageId({ accountId: this.account.id, folder: destination, nativeId: result.nextId }), folder: destination }]
        : [];
    });
    this.persist?.put?.(destination, moved);
  }

  /** Applies a successful action to the in-memory and saved copies of one folder. */
  private patchCache(action: MailAction, folder: MailFolder, nativeIds: string[]): void {
    const ids = new Set(nativeIds);
    // Opened messages follow along (a moved one is forgotten, a read one stops being unread).
    const remembered = [...this.details].filter(([key]) => key.startsWith(`${folder}|`));
    if (remembered.length > 0) {
      const patched = new Map(
        patchSummaries(
          remembered.map(([, detail]) => detail),
          action,
          folder,
          ids,
        ).map((detail) => [detailKey(folder, nativeIdOf(detail) ?? ""), detail] as const),
      );
      for (const [key] of remembered) this.details.delete(key);
      for (const [key, detail] of patched) this.details.set(key, detail);
    }
    // Stored rows older than the list are changed (or forgotten) one by one, the list's copy below.
    const targeted = nativeIds.flatMap((nativeId) => this.persist?.row?.(folder, nativeId) ?? []);
    const after = patchSummaries(targeted, action, folder, ids);
    this.persist?.put?.(folder, after);
    const kept = new Set(after.map((row) => nativeIdOf(row)));
    this.persist?.remove?.(folder, targeted.map((row) => nativeIdOf(row) ?? "").filter((nativeId) => !kept.has(nativeId)));
    const memory = this.cache.get(folder);
    const stored = this.persist?.load(folder);
    for (const [key, rows] of memory ?? []) {
      memory!.set(key, this.fromRows(patchSummaries([...rows.values()], action, folder, ids), key));
    }
    const own = memory?.get("");
    if (own) {
      const uidValidity = this.validity.get(folder) ?? stored?.uidValidity;
      if (uidValidity !== undefined) this.persist?.save(folder, { uidValidity, messages: [...own.values()] });
    } else if (stored) {
      this.persist?.save(folder, {
        uidValidity: stored.uidValidity,
        messages: patchSummaries(stored.messages, action, folder, ids),
      });
    }
  }

  private async smtpTransport() {
    const auth = await this.getAuth();
    const { host, port, security, username } = this.settings.outgoing;
    return nodemailer.createTransport({
      host,
      port,
      secure: security === "tls",
      requireTLS: security === "starttls",
      connectionTimeout: 12_000,
      greetingTimeout: 12_000,
      auth: auth.accessToken
        ? { type: "OAuth2", user: username, accessToken: auth.accessToken }
        : { user: username, pass: auth.pass },
    });
  }

  /** Sends one message over SMTP and files a copy if the provider does not. */
  private async sendMail(message: SendMailOptions): Promise<void> {
    const transport = await this.smtpTransport();
    const options = { from: { name: this.account.displayName, address: this.account.email }, ...message };
    let sentCopy: Buffer | undefined;
    try {
      if (this.settings.serverSavesSent) {
        await transport.sendMail(options);
      } else {
        const mime = new MailComposer(options).compile();
        const envelope = mime.getEnvelope();
        sentCopy = await mime.build();
        await transport.sendMail({ envelope, raw: sentCopy });
      }
    } catch (error) {
      throw new Error(`Could not send: ${describeError(error)}`);
    } finally {
      transport.close();
    }
    if (sentCopy) {
      // SMTP already accepted the message. A copy failure must never turn into a second send.
      const copy = sentCopy;
      await this.connection.use("foreground", async (client) => {
        const paths = await this.resolveFolders(client);
        if (!paths.sent) {
          await client.mailboxCreate("Sent");
          paths.sent = "Sent";
        }
        if (!await client.append(paths.sent, copy, ["\\Seen"])) {
          throw new Error("IMAP did not accept the sent copy.");
        }
      }, false).catch((error) => reportError("send", "Sent, but could not file a copy in the Sent folder", describeError(error)));
    }
    this.forgetSession("sent");
  }

  async send(draft: Draft): Promise<void> {
    const toAddress = (contact: Contact) => ({ name: contact.name, address: contact.email });
    const mail = {
      to: draft.to.map(toAddress),
      cc: draft.cc.map(toAddress),
      bcc: draft.bcc.map(toAddress),
      subject: draft.subject,
      text: draft.text,
      html: draft.html,
      attachments: (draft.attachments ?? []).map((file) => ({
        filename: file.filename,
        contentType: file.contentType || undefined,
        content: Buffer.from(file.contentBase64, "base64"),
        cid: file.contentId,
      })),
      ...(draft.inReplyTo && draft.inReplyTo.mode !== "forward"
        ? {
            inReplyTo: draft.inReplyTo.messageId,
            references: [...draft.inReplyTo.references, draft.inReplyTo.messageId],
          }
        : {}),
    };

    await this.sendMail(mail);

    if (draft.inReplyTo && draft.inReplyTo.mode !== "forward") {
      await this.markAnswered(draft.inReplyTo.messageId);
    }
  }

  /**
   * SMTP does not tell the mailbox a message was replied to, so set `\Answered` on the original
   * ourselves; that is what the "Replied" filter reads. Best effort: the reply is already sent.
   */
  private async markAnswered(rfcMessageId: string): Promise<void> {
    try {
      await this.connection.use("foreground", async (client) => {
        const paths = await this.resolveFolders(client);
        // The original is in the Inbox, which on this server may be any of the folders shown there.
        for (const path of [...(paths.inbox ? [paths.inbox] : []), ...this.extrasOf("inbox").map((extra) => extra.path)]) {
          const lock = await client.getMailboxLock(path);
          try {
            const uids = await client.search({ header: { "message-id": rfcMessageId } }, { uid: true });
            if (uids && uids.length > 0) {
              await client.messageFlagsAdd(uids, ["\\Answered"], { uid: true });
              return;
            }
          } finally {
            lock.release();
          }
        }
      });
      this.forgetSession("inbox");
    } catch (error) {
      reportError("send", "Sent, but could not mark the original message as answered", describeError(error));
    }
  }

  watch(onChange: () => void): void {
    if (this.watcher) return;
    this.watcher = new ImapWatcher(this.settings.incoming, this.getAuth, onChange);
    this.watcher.start();
  }

  /** The push connection listens to the Inbox alone, so an account with other folders shown there is polled too. */
  watching(): boolean {
    return (this.watcher?.connected ?? false) && this.extrasOf("inbox").length === 0;
  }

  async close(): Promise<void> {
    this.closed = true;
    const watcher = this.watcher;
    this.watcher = null;
    await Promise.all([watcher?.stop(), this.connection.close(), this.older.close()]);
  }

  /**
   * The Archive window when the Archive tab is Gmail's All Mail: the newest `limit` messages that
   * are really archived, read newest first in chunks. An email is in one place at a time, so mail
   * still in the Inbox (and the user's sent mail and drafts) is skipped by its Gmail labels; Spam
   * and Trash are never in All Mail. The scan stops after a bounded number of messages, so a
   * mailbox full of sent mail cannot stall it. A server that sends no labels is not filtered.
   */
  private async readArchivedWindow(
    client: ImapFlow,
    exists: number,
    limit: number,
    flags: Map<number, Set<string>>,
  ): Promise<void> {
    const floor = Math.max(1, exists - limit * ALL_MAIL_SCAN_FACTOR + 1);
    for (let end = exists; end >= floor && flags.size < limit; ) {
      const start = Math.max(floor, end - ALL_MAIL_CHUNK + 1);
      const archived: { uid: number; flags: Set<string> }[] = [];
      for await (const message of client.fetch(`${start}:${end}`, { uid: true, flags: true, labels: true })) {
        if (isArchivedInGmail(message.labels)) {
          archived.push({ uid: message.uid, flags: message.flags ?? new Set() });
        }
      }
      archived.sort((a, b) => b.uid - a.uid);
      for (const message of archived.slice(0, limit - flags.size)) flags.set(message.uid, message.flags);
      end = start - 1;
    }
  }

  /**
   * Maps logical folders to this server's paths using SPECIAL-USE flags, and finds every other mailbox
   * that holds mail. Asked again now and then, so folders made or removed elsewhere are noticed.
   */
  private async resolveFolders(client: ImapFlow): Promise<FolderPaths> {
    if (this.folderPaths && Date.now() - this.foldersReadAt < SAFETY_POLL_MS) return this.folderPaths;
    const mailboxes = await client.list();
    const paths: FolderPaths = { inbox: "INBOX" };
    this.archiveIsAllMail = false;
    for (const mailbox of mailboxes) {
      const folder = mailbox.specialUse ? SPECIAL_USE[mailbox.specialUse] : undefined;
      if (folder && !paths[folder]) paths[folder] = mailbox.path;
      // Gmail has no \Archive; "All Mail" is where archived messages live.
      if (mailbox.specialUse === "\\All" && !paths.archive) {
        paths.archive = mailbox.path;
        this.archiveIsAllMail = true;
      }
    }
    if (this.account.provider === "imap" && !paths.sent) {
      paths.sent = mailboxes.find(({ path }) => /^(sent|sent mail|sent items)$/i.test(path))?.path;
    }
    // Gmail's other mailboxes are labels on mail already in the Inbox or in All Mail, not places mail is kept.
    const labels = this.account.provider === "gmail" || Boolean(client.capabilities?.has("X-GM-EXT-1"));
    this.extras = labels ? [] : extraMailboxes(mailboxes, new Set(Object.values(paths)));
    this.folderPaths = paths;
    this.foldersReadAt = Date.now();
    this.forgetVanished();
    return paths;
  }

  private async summarize(folder: MailFolder, message: FetchMessageObject, nativeId: string): Promise<MessageSummary> {
    const envelope = message.envelope;
    const flags = message.flags ?? new Set<string>();
    let parsed: ParsedMail | null = null;
    if (message.source) {
      // Truncated previews can end mid-MIME; the parser copes, but never let it break the list.
      parsed = await simpleParser(message.source).catch((error) => {
        reportError("sync", "Could not read the text of a message", describeError(error), { accountId: this.account.id });
        return null;
      });
    }

    const from: Contact = {
      name: envelope?.from?.[0]?.name ?? "",
      email: envelope?.from?.[0]?.address ?? "",
    };
    const subject = envelope?.subject ?? "(no subject)";
    // Read from the raw header block, not from `parsed.headers`: mailparser folds every `List-*`
    // header into one `list` entry, so `headers.get("list-unsubscribe")` is always undefined.
    const headerBlock = message.source ?? message.headers;
    const rawHeaders = headerBlock ? headerBlock.toString("latin1", 0, 32 * 1024) : "";
    const headers: Record<string, string | undefined> = {};
    for (const name of ["list-unsubscribe", "list-unsubscribe-post", "list-id", "precedence", "auto-submitted"]) {
      headers[name] = firstHeader(rawHeaders, name) ?? (parsed ? headerString(parsed, name) : undefined);
    }

    const references = normalizeReferences(parsed ? parsed.references : firstHeader(rawHeaders, "references"));
    const root = references[0] ?? envelope?.inReplyTo ?? envelope?.messageId;
    const threadId = message.threadId ?? (root ? `m:${root}` : `u:${nativeId}`);

    const date = message.internalDate ?? envelope?.date ?? new Date(0);

    return {
      id: makeMessageId({
        accountId: this.account.id,
        folder,
        nativeId,
      }),
      accountId: this.account.id,
      folder,
      threadId,
      internetId: envelope?.messageId ?? parsed?.messageId ?? undefined,
      from,
      to: (envelope?.to ?? [])
        .filter((entry) => Boolean(entry.address))
        .map((entry) => ({ name: entry.name ?? "", email: entry.address ?? "" })),
      subject,
      snippet: makeSnippet(parsed?.text),
      date: new Date(date).toISOString(),
      unread: !flags.has("\\Seen"),
      pinned: flags.has("\\Flagged"),
      answered: flags.has("\\Answered"),
      hasAttachments: hasAttachmentPart(message.bodyStructure),
      authenticated: headerBlock ? isAuthenticated(firstHeader(rawHeaders, "authentication-results"), from.email) : undefined,
      unsubscribe: headerBlock ? parseUnsubscribe(headers["list-unsubscribe"], headers["list-unsubscribe-post"], headers["list-id"]) : undefined,
      // Without the start of the message there is no preview yet.
      ...(message.source ? {} : { partial: true }),
      categoryId: null,
      signal: classifyMessage({
        fromEmail: from.email,
        fromName: from.name,
        subject,
        headers,
        contentType: findCalendarContentType(message.bodyStructure),
      }),
    };
  }

  /** Rewrites the cryptic server replies users actually hit when adding an account. */
  private friendlyAuthError(error: unknown): string {
    const detail = describeError(error);
    const lower = detail.toLowerCase();
    if (this.account.provider === "zoho" && /auth|login|credential|invalid/.test(lower)) {
      return `Zoho rejected the login (${detail}). Enable IMAP in Zoho Mail settings, use an application-specific password if 2FA is on, and check the region and Workplace options.`;
    }
    if (this.account.provider === "gmail" && /auth|login|credential|invalid|application-specific/.test(lower)) {
      return `Gmail rejected the login (${detail}). Use an app password (needs 2-Step Verification) or sign in with Google.`;
    }
    return detail;
  }
}
