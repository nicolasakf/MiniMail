import {
  BURST_SIZE,
  FRESH_MS,
  messageNotifies,
  NOTIFY_FOLDERS,
  settingsForAccount,
  type AccountNotificationSettings,
  type NotificationSettings,
  type NotificationTestResult,
  type NotifyFolder,
  type OpenConversationRequest,
} from "@shared/notifications";
import type { ListResult, MessageSummary } from "@shared/types";
import { reportError } from "./events";

export interface ShownNotification {
  title: string;
  body: string;
  silent: boolean;
  /** The conversation to open when the notification is clicked; absent for a group or a sample. */
  open?: OpenConversationRequest;
  /** A one-time sign-in code found in the message, for in-app toasts when full content is shown. */
  code?: string;
}

export interface NotifierDeps {
  settings: () => NotificationSettings;
  /** Lists a folder across every account, live. */
  list: (folder: NotifyFolder) => Promise<ListResult>;
  accountIds: () => string[];
  /** Whether the message is priority mail (its conversation, sender or domain is on the priority list): it notifies despite mutes and the category filter. */
  isPriority?: (message: MessageSummary) => boolean;
  /** MiniMail is the window in front. */
  focused: () => boolean;
  /** False while the computer sleeps: nothing is listed then. Always awake when not given. */
  awake?: () => boolean;
  /** Shows a system notification. The promise, when given, says how it ended (only the sample waits for it). */
  show: (notification: ShownNotification) => void | Promise<NotificationTestResult>;
  /**
   * Shows a toast in the window instead of a system notification. False when there is no page to
   * show it in, and the notification is used instead.
   */
  toast: (notification: ShownNotification) => boolean;
  /** Sets the Dock badge; 0 clears it. */
  setBadge: (count: number) => void;
  /** Looks up a one-time sign-in code for an in-app toast when full content is shown. */
  code?: (message: MessageSummary) => Promise<string | null>;
  /** Whether the message's conversation is snoozed: it is out of the list, so the Dock badge leaves it out too. */
  snoozed?: (message: MessageSummary) => boolean;
  /** The person's own addresses, lower case: a reminder about their own message names who it went to. */
  own?: () => ReadonlySet<string>;
  now?: () => Date;
}

/** A snoozed conversation whose time came, with its newest message. */
export interface Reminder {
  message: MessageSummary;
  /** Nobody replied to what the person wrote. */
  awaiting: boolean;
}

/**
 * The longest a new message waits for the AI sorter before it is judged by the category it has.
 * Normally the sorter answers within a second or two and asks for a check, so this is only the limit.
 */
const SORT_GRACE_MS = 30_000;
/** Checks closer together than this are postponed to the end of the gap: one push often fires several events. */
const MIN_GAP_MS = 4_000;
/** Most separate notifications for one check when grouping is off; the rest fold into one. */
const MAX_INDIVIDUAL = 6;

const FOLDER_NAMES: Record<NotifyFolder, string> = {
  inbox: "Inbox",
  archive: "Archive",
  spam: "Spam",
  trash: "Trash",
};

function senderName(message: MessageSummary): string {
  return message.from.name.trim() || message.from.email;
}

/**
 * Turns "a message appeared in a folder" into operating-system notifications. It remembers what
 * each account's folder held at the last check, so only mail that is new since then can notify:
 * the first look at an account or folder only learns what is already there.
 */
export class Notifier {
  /** `${accountId}|${folder}` → ids that folder held at the last check. */
  private known = new Map<string, Set<string>>();
  /** When a message first waited for the AI sorter. */
  private waiting = new Map<string, number>();
  private running = false;
  private rerun = false;
  private lastRun = 0;
  /** The check that is due later (the end of the gap, or when a message's wait for the sorter runs out). */
  private timer: { handle: ReturnType<typeof setTimeout>; at: number } | null = null;
  /** The user moved mail themselves, so what shows up in Archive, Spam or Trash is not "arriving". */
  private userMovedMail = false;

  constructor(private readonly deps: NotifierDeps) {}

  /** The user archived, trashed or otherwise moved mail: the next check learns the other folders silently. */
  userMoved(): void {
    this.userMovedMail = true;
  }

  /**
   * Shows a sample so the user can see how notifications look and that the system allows them.
   * Clicking it opens the newest Inbox conversation, so that click can be tried out too.
   */
  async test(): Promise<NotificationTestResult> {
    const { content, sound } = this.deps.settings();
    let open: OpenConversationRequest | undefined;
    try {
      const newest = (await this.deps.list("inbox")).messages.reduce<MessageSummary | undefined>(
        (best, message) => (!best || Date.parse(message.date) > Date.parse(best.date) ? message : best),
        undefined,
      );
      if (newest) open = { accountId: newest.accountId, threadId: newest.threadId, folder: "inbox" };
    } catch (error) {
      reportError("notifications", "Could not find a conversation for the sample notification to open", error);
    }
    const outcome = this.deps.show({
      title: content === "hidden" ? "New mail" : "MiniMail",
      body: "This is how a notification will look.",
      silent: !sound,
      ...(open ? { open } : {}),
    });
    return (await outcome) ?? { status: "shown" };
  }

  /**
   * Announces snoozed conversations that came back. The person asked for each one, so mutes, categories and folders do not
   * hold them back; an account with notifications off stays silent, and its mail is on top of the list all the same. With
   * MiniMail in front, the choice to stay quiet about new mail turns into a toast: a reminder nobody sees is none.
   */
  remind(reminders: readonly Reminder[]): void {
    const settings = this.deps.settings();
    const wanted = reminders.filter(({ message }) => settingsForAccount(settings, message.accountId).enabled);
    if (wanted.length === 0) return;
    const inFront = this.deps.focused();
    const asToast = (message: MessageSummary) => inFront && settingsForAccount(settings, message.accountId).whenOpen !== "notification";
    for (const toast of [true, false]) {
      const batch = wanted.filter(({ message }) => asToast(message) === toast);
      if (batch.length === 0) continue;
      const notification = this.describeReminders(batch, settings);
      if (!toast || !this.deps.toast(notification)) void this.deps.show(notification);
    }
  }

  private describeReminders(batch: readonly Reminder[], settings: NotificationSettings): ShownNotification {
    const own = this.deps.own?.() ?? new Set<string>();
    const contentOf = ({ message }: Reminder) => settingsForAccount(settings, message.accountId).content;
    const silent = !batch.some(({ message }) => settingsForAccount(settings, message.accountId).sound);
    /** Who the conversation is with: the sender, or for the person's own message who it went to. */
    const nameOf = ({ message }: Reminder): string => {
      const mine = own.has(message.from.email.trim().toLowerCase());
      const other = mine ? message.to.find((contact) => !own.has(contact.email.trim().toLowerCase())) : undefined;
      return other ? other.name.trim() || other.email : senderName(message);
    };
    const hidden = batch.some((reminder) => contentOf(reminder) === "hidden");
    if (batch.length > 1) {
      const names = [...new Set(batch.map(nameOf))];
      const more = names.length - 2;
      const named = `${names.slice(0, 2).join(", ")}${more > 0 ? ` and ${more} other${more === 1 ? "" : "s"}` : ""}`;
      return { title: `${batch.length} conversations are back from snooze`, body: hidden ? "" : named, silent };
    }
    const reminder = batch[0]!;
    const { message, awaiting } = reminder;
    const open: OpenConversationRequest = {
      accountId: message.accountId,
      threadId: message.threadId,
      folder: message.folder as NotifyFolder | "sent",
      messageId: message.id,
    };
    const what = awaiting ? "No reply yet" : "Back from snooze";
    if (hidden) return { title: what, body: "", silent, open };
    const body = contentOf(reminder) === "sender" ? "" : message.subject.trim() || "(no subject)";
    return { title: `${what}: ${nameOf(reminder)}`, body, silent, open };
  }

  /** Looks for new mail and notifies. Safe to call as often as you like. */
  async check(force = false): Promise<void> {
    if (this.deps.awake?.() === false) return; // The refresh after waking checks again.
    if (this.running) {
      this.rerun = true;
      return;
    }
    const clock = this.deps.now ?? (() => new Date());
    const sinceLast = clock().getTime() - this.lastRun;
    if (!force && sinceLast < MIN_GAP_MS) {
      // Not dropped: the sorter often answers inside the gap, and that check must still happen.
      this.schedule(MIN_GAP_MS - sinceLast);
      return;
    }
    this.running = true;
    try {
      do {
        this.rerun = false;
        this.lastRun = clock().getTime();
        await this.run();
      } while (this.rerun);
    } catch (error) {
      reportError("notifications", "Checking for new mail to notify about failed", error);
    } finally {
      this.running = false;
    }
  }

  private async run(): Promise<void> {
    const settings = this.deps.settings();
    const now = (this.deps.now ?? (() => new Date()))();

    const accountIds = this.deps.accountIds();
    const own = new Map(accountIds.map((id) => [id, settingsForAccount(settings, id)]));
    if (![...own.values()].some((account) => account.enabled)) {
      this.deps.setBadge(0);
      this.known.clear(); // Turning it back on must not announce what arrived meanwhile.
      this.waiting.clear();
      return;
    }

    const wantsFolder = (accountId: string, folder: NotifyFolder) => {
      const account = own.get(accountId);
      return !!account?.enabled && account.folders.includes(folder);
    };
    const folders = new Set<NotifyFolder>(
      NOTIFY_FOLDERS.filter((folder) => accountIds.some((id) => wantsFolder(id, folder))),
    );
    if (settings.dockBadge) folders.add("inbox");
    const fresh: MessageSummary[] = [];
    const movedByUser = this.userMovedMail;
    this.userMovedMail = false;
    let unread: number | null = null;

    for (const folder of NOTIFY_FOLDERS) {
      if (!folders.has(folder)) {
        for (const key of [...this.known.keys()]) if (key.endsWith(`|${folder}`)) this.known.delete(key);
        continue;
      }
      const result = await this.deps.list(folder);
      const failed = new Set(result.errors.map((error) => error.accountId));
      for (const accountId of accountIds) {
        if (failed.has(accountId)) continue; // Offline: keep what we knew rather than think it all vanished.
        const key = `${accountId}|${folder}`;
        if (!wantsFolder(accountId, folder)) {
          this.known.delete(key); // Turning it on later must not announce what is already there.
          continue;
        }
        const messages = result.messages.filter((message) => message.accountId === accountId);
        const before = this.known.get(key);
        const silent = !before || (movedByUser && folder !== "inbox");
        const arrived: MessageSummary[] = [];
        const nowKnown = new Set<string>();
        for (const message of messages) {
          const isNew = !silent && !before?.has(message.id);
          if (isNew && !this.sortedOrWaited(message, own.get(accountId)!, now)) continue; // Looked at again next check.
          if (isNew) arrived.push(message);
          nowKnown.add(message.id);
        }
        this.known.set(key, nowKnown);
        fresh.push(...arrived);
      }
      if (folder === "inbox" && settings.dockBadge) {
        unread = result.messages.filter(
          (message) => message.unread && own.get(message.accountId)?.enabled === true && this.deps.snoozed?.(message) !== true,
        ).length;
      }
    }

    this.deps.setBadge(settings.dockBadge ? (unread ?? 0) : 0);

    const recent = fresh.filter((message) => now.getTime() - Date.parse(message.date) <= FRESH_MS);
    for (const message of fresh) this.waiting.delete(message.id);
    const wanted = recent
      .filter((message) => messageNotifies(message, settings, this.deps.isPriority?.(message) === true))
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    const focused = this.deps.focused();
    const toasts: MessageSummary[] = [];
    const system = wanted.filter((message) => {
      if (!focused) return true;
      const { whenOpen } = settingsForAccount(settings, message.accountId);
      if (whenOpen === "toast") toasts.push(message);
      return whenOpen === "notification";
    });
    if (toasts.length > 0) await this.deliver(toasts, settings, (notification) => this.deps.toast(notification));
    if (system.length > 0) await this.deliver(system, settings);
  }

  /**
   * False while this message should wait for the AI sorter (only when a category filter makes that
   * matter). The sorter asks for a check when it answers; the check at the end of the wait is the limit.
   */
  private sortedOrWaited(message: MessageSummary, settings: AccountNotificationSettings, now: Date): boolean {
    if (settings.categories.mode === "all" || !message.sorting) return true;
    if (this.deps.isPriority?.(message)) return true; // Priority mail ignores the category, so it need not wait for it.
    const since = this.waiting.get(message.id) ?? now.getTime();
    this.waiting.set(message.id, since);
    const left = SORT_GRACE_MS - (now.getTime() - since);
    if (left <= 0) return true;
    this.schedule(left);
    return false;
  }

  /** Checks again in `ms`, unless a check is already due sooner. */
  private schedule(ms: number): void {
    const at = (this.deps.now ?? (() => new Date()))().getTime() + ms;
    if (this.timer && this.timer.at <= at) return;
    if (this.timer) clearTimeout(this.timer.handle);
    const handle = setTimeout(() => {
      this.timer = null;
      void this.check();
    }, ms);
    handle.unref?.();
    this.timer = { handle, at };
  }

  /** Shows the messages as system notifications, or through `present` when it is given and takes them. */
  private async deliver(
    messages: MessageSummary[],
    settings: NotificationSettings,
    present?: (notification: ShownNotification) => boolean,
  ): Promise<void> {
    const show = (notification: ShownNotification): void => {
      if (!present?.(notification)) this.deps.show(notification);
    };
    const sounds = (batch: MessageSummary[]) =>
      batch.some((message) => settingsForAccount(settings, message.accountId).sound);
    const codeFor = async (message: MessageSummary): Promise<string | null> => {
      if (!present || !this.deps.code) return null;
      if (settingsForAccount(settings, message.accountId).content !== "full") return null;
      try {
        return await this.deps.code(message);
      } catch (error) {
        reportError("notifications", "Could not read a verification code for a toast", error);
        return null;
      }
    };
    const showEach = async (batch: MessageSummary[]): Promise<void> => {
      const codes = await Promise.all(batch.map(codeFor));
      for (const [index, message] of batch.entries()) {
        const code = codes[index];
        show({
          ...this.describe(message, settings),
          silent: !sounds([message]),
          ...(code ? { code } : {}),
        });
      }
    };
    const grouped = settings.groupBursts ? messages.length >= BURST_SIZE : messages.length > MAX_INDIVIDUAL;
    if (!grouped) {
      await showEach(messages);
      return;
    }
    const showBurst = (batch: MessageSummary[]) => {
      const names = [...new Set(batch.map(senderName))];
      const shown = names.slice(0, 2).join(", ");
      const more = names.length - 2;
      show({
        title: `${batch.length} new messages`,
        body:
          batch.some((message) => settingsForAccount(settings, message.accountId).content === "hidden")
            ? ""
            : `From ${shown}${more > 0 ? ` and ${more} other${more === 1 ? "" : "s"}` : ""}`,
        silent: !sounds(batch),
      });
    };
    if (settings.groupBursts) return showBurst(messages);
    await showEach(messages.slice(-MAX_INDIVIDUAL));
    showBurst(messages.slice(0, -MAX_INDIVIDUAL));
  }

  private describe(message: MessageSummary, settings: NotificationSettings): Omit<ShownNotification, "silent"> {
    const { content } = settingsForAccount(settings, message.accountId);
    const open: OpenConversationRequest = {
      accountId: message.accountId,
      threadId: message.threadId,
      folder: message.folder as NotifyFolder,
    };
    const place = message.folder === "inbox" ? "" : `${FOLDER_NAMES[message.folder as NotifyFolder]} · `;
    if (content === "hidden") return { title: `${place}New mail`, body: "", open };
    const title = `${place}${senderName(message)}`;
    if (content === "sender") return { title, body: "New message", open };
    const subject = message.subject.trim() || "(no subject)";
    const preview = message.snippet.trim();
    return { title, body: preview ? `${subject}\n${preview}` : subject, open };
  }
}
