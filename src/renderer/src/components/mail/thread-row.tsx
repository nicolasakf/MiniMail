import { memo, useRef, useState, type CSSProperties } from "react";

import { AlarmClock, Archive, BellOff, Inbox, ListX, Paperclip, ShieldAlert, ShieldBan, Zap, Trash2, type LucideIcon } from "lucide-react";

import { accountDetail } from "@shared/accounts";
import { isBlockedThread } from "@shared/blocklist";
import { isMutedThread } from "@shared/notifications";
import { unsubscribeCommand } from "@shared/unsubscribe";
import { logoRequestFor } from "@shared/logos";
import { shortcutHint } from "@shared/shortcuts";
import { canSnooze, snoozeState } from "@shared/snooze";
import { conversationFolder, MOVE_FOLDERS, type MoveFolder, type Thread } from "@shared/threads";
import type { Account, MailAction, MailFolder } from "@shared/types";

import { ShortcutHint } from "@/components/ui/keyboard-shortcut-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useAppearance } from "@/lib/appearance";
import { accountFor, formatListTime, normalizeSubject, threadSenderLabel } from "@/lib/format";
import { folderStyle } from "@/lib/folder-style";
import { useBlockList } from "@/lib/blocklist";
import { usePriority } from "@/lib/priority";
import { isLocalDraftThread } from "@/lib/local-drafts";
import { rowHoverActions } from "@/lib/row-actions";
import { useSnooze } from "@/lib/snooze";
import { NO_REPLY_LABEL, SNOOZE_LABEL, snoozeTimeLabel } from "@/lib/snooze-times";
import { unsubscribeButton } from "@/lib/unsubscribe-confirm";
import { useUnsubscribed } from "@/lib/unsubscribed";
import { FLAT_KEY } from "@/components/ui/keys";
import { MUTED_ICON } from "@/lib/highlight";
import { useNotificationSettings } from "@/hooks/use-notification-settings";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { cn } from "@/lib/utils";

import { AccountMark } from "./account-mark";
import { CodeChip } from "./code-chip";
import { ReadToggle } from "./read-toggle";
import { SenderAvatar } from "./sender-avatar";

/** Keys held during a click on a row. */
export interface SelectModifiers {
  range: boolean;
  toggle: boolean;
}

interface ThreadRowProps {
  thread: Thread;
  /** The date shown at the right edge, when it is not the latest message's: where the list puts a reminder. */
  at?: string;
  folder: MailFolder;
  accounts: readonly Account[];
  /** The row with the cursor (keyboard focus, last click). */
  selected: boolean;
  /** Part of a multi-selection (shift-click, shift+arrows, ⌘-click). */
  checked: boolean;
  /** The row above / below is highlighted too: the corners between them stay square. */
  joinTop?: boolean;
  joinBottom?: boolean;
  /** Show a dot for the owning account (only useful with several accounts). */
  showAccountDot: boolean;
  /**
   * For lists that mix folders (opened from the Dashboard): instead of the hover actions, a
   * button names the folder the conversation is in and moves it to another.
   */
  showFolder?: boolean;
  /**
   * The list is too narrow for one line per conversation (see `COMPACT_BELOW` in the list): the
   * subject goes on its own line under the sender's name, in a lighter weight, and the preview is dropped.
   */
  compact?: boolean;
  /** Double-click: opens the conversation. */
  onOpen: (thread: Thread) => void;
  /** Click: selects the row; shift extends from the anchor, ⌘/Ctrl adds or removes it. */
  onSelect: (key: string, modifiers?: SelectModifiers) => void;
  rowKey: string;
  onAction: (action: MailAction, thread: Thread) => void;
  /**
   * Asks to unsubscribe from the list behind the conversation; `point` is where the button is, so
   * the confirmation card can open beside it. The button shows only when its mail offers a way.
   */
  onUnsubscribe?: (thread: Thread, point: { x: number; y: number }) => void;
  /** Opens the snooze choices at `point`, under the hover button. */
  onSnooze?: (thread: Thread, point: { x: number; y: number }) => void;
  /** Right-click: opens the row's menu at the pointer. */
  onMenu: (key: string, x: number, y: number) => void;
}

const FOLDER_INFO: Record<MoveFolder, { icon: LucideIcon; label: string }> = {
  inbox: { icon: Inbox, label: "Inbox" },
  archive: { icon: Archive, label: "Archive" },
  spam: { icon: ShieldAlert, label: "Spam" },
  trash: { icon: Trash2, label: "Trash" },
};

function isMoveFolder(folder: MailFolder): folder is MoveFolder {
  return (MOVE_FOLDERS as readonly MailFolder[]).includes(folder);
}

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Names the folder a conversation is in (lists that mix folders). */
function FolderBadge({ folder }: { folder: MailFolder }) {
  const info = isMoveFolder(folder) ? FOLDER_INFO[folder] : null;
  const Icon = info?.icon ?? Inbox;
  return (
    <span className="flex h-6 items-center gap-1 px-1.5 text-[11px] font-medium text-muted-foreground">
      <Icon className="size-3.5" />
      {info?.label ?? folder}
    </span>
  );
}

/** One conversation in the list: avatar, sender, subject, preview and time. */
export const ThreadRow = memo(function ThreadRow({
  thread,
  at,
  folder,
  accounts,
  selected,
  checked,
  joinTop = false,
  joinBottom = false,
  showAccountDot,
  showFolder = false,
  compact = false,
  onOpen,
  onSelect,
  rowKey,
  onAction,
  onUnsubscribe,
  onSnooze,
  onMenu,
}: ThreadRowProps) {
  const [hovered, setHovered] = useState(false);
  const { showPreviews } = useAppearance();
  // The bolt marks the conversation itself; a priority sender or domain in it does not show one.
  const priority = usePriority().threads.includes(thread.id);
  // A muted conversation, or one from a muted sender or domain, is marked with a bell-off icon (Sent and Drafts show recipients).
  const { settings: notifySettings } = useNotificationSettings();
  const muted = notifySettings !== null && isMutedThread(notifySettings, thread) && folder !== "sent" && folder !== "drafts";
  // Mail from a blocked sender or domain is marked with a block icon beside the sender (Sent and Drafts show recipients).
  const blocked = isBlockedThread(useBlockList(), thread) && folder !== "sent" && folder !== "drafts";
  /**
   * A press that started on this row. Picking from the Move menu closes it under the pointer,
   * and the browser then delivers that click to whichever row is below: only a click whose
   * press began on the row itself opens it.
   */
  const pressed = useRef(false);
  // A snoozed conversation carries a clock, and while it is put away its time is when it comes back.
  const snooze = useSnooze(thread.id);
  const waiting = snooze !== undefined && snoozeState(snooze) === "waiting";
  const time = waiting ? capitalized(snoozeTimeLabel(snooze.until)) : formatListTime(at ?? thread.latest.date);
  const { latest } = thread;
  // The Inbox list can also show Archive, Trash and Spam mail: each conversation then acts and
  // is marked by the folder it is actually in.
  const rowFolder = folder === "inbox" || folder === "pinned" ? conversationFolder(thread) : folder;
  const rowStyle = folder === "inbox" && !showFolder ? folderStyle(rowFolder) : undefined;
  const account = accountFor(accounts, thread.accountId);
  const shortcuts = useShortcuts();
  const actions = hovered ? rowHoverActions(rowFolder, thread, shortcuts) : [];
  // Unsubscribe comes first, before Pin, and only for mail that offers a way to.
  const unsubscribedLists = useUnsubscribed();
  const unsubscribeCmd = hovered && onUnsubscribe !== undefined ? unsubscribeCommand([thread], unsubscribedLists) : null;
  const unsubscribable = unsubscribeCmd?.shown === true;
  const snoozable = hovered && onSnooze !== undefined && canSnooze(rowFolder) && !isLocalDraftThread(thread);
  // Each action button is 24px wide with a 2px gap; the fade starts 20px before the first one.
  const actionsWidth = (actions.length + (unsubscribable ? 1 : 0) + (snoozable ? 1 : 0)) * 26 + 4;
  const hoverFade: CSSProperties | undefined = hovered
    ? (() => {
        const mask = `linear-gradient(to right, black calc(100% - ${actionsWidth + 20}px), transparent calc(100% - ${actionsWidth}px))`;
        return { maskImage: mask, WebkitMaskImage: mask };
      })()
    : undefined;
  const avatarContact =
    folder === "sent" || folder === "drafts" ? (latest.to[0] ?? latest.from) : latest.from;

  /** The row's own commands, shown while it is hovered. */
  const unsubscribeAction = unsubscribable && unsubscribeCmd ? unsubscribeButton(unsubscribeCmd, false) : null;
  const unsubscribeIconButton = unsubscribeAction ? (
    <Tooltip key="unsubscribe">
      <TooltipTrigger asChild>
        {/* A greyed-out button gets no pointer events, so the span is what shows the tooltip. */}
        <span className="flex">
          <button
            type="button"
            aria-label="Unsubscribe"
            disabled={unsubscribeAction.disabled}
            className={cn("flex size-6 items-center justify-center rounded-lg disabled:opacity-40", FLAT_KEY, "hover:plate-2")}
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              onUnsubscribe?.(thread, { x: box.left, y: box.bottom });
            }}
          >
            <ListX className="size-3.5" />
          </button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom">{unsubscribeAction.label}</TooltipContent>
    </Tooltip>
  ) : null;
  const snoozeButton = snoozable ? (
    <Tooltip key="snooze">
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={SNOOZE_LABEL}
          className={cn("flex size-6 items-center justify-center rounded-lg", FLAT_KEY, "hover:plate-2")}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            onSnooze?.(thread, { x: box.left, y: box.bottom });
          }}
        >
          <AlarmClock className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {SNOOZE_LABEL}
        {shortcutHint(shortcuts.snooze) ? <ShortcutHint hint={shortcutHint(shortcuts.snooze)!} /> : null}
      </TooltipContent>
    </Tooltip>
  ) : null;
  const moveButtons = actions.map(({ action, label, icon: Icon, hint }) => (
    <Tooltip key={action}>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          className={cn("flex size-6 items-center justify-center rounded-lg", FLAT_KEY, "hover:plate-2")}
          onClick={() => onAction(action, thread)}
        >
          <Icon className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {hint ? <ShortcutHint hint={hint} /> : null}
      </TooltipContent>
    </Tooltip>
  ));
  // Pin, Snooze, then the moves: the order of the toolbar.
  const actionButtons = [...moveButtons.slice(0, 1), snoozeButton, ...moveButtons.slice(1)];
  const senderIcon = (
    <>
      {snooze && (
        <span title={waiting ? "Snoozed" : "Back from snooze"} className="flex shrink-0">
          <AlarmClock aria-label={waiting ? "Snoozed" : "Back from snooze"} className={cn("size-3.5", waiting ? "text-muted-foreground" : "text-sidebar-primary")} />
        </span>
      )}
      {priority && (
        <span title="Priority" className="flex shrink-0">
          <Zap aria-label="Priority" className="size-3.5 fill-amber text-amber" />
        </span>
      )}
      {muted && (
        <span title="Muted" className="flex shrink-0">
          <BellOff aria-label="Muted" className={cn("size-3.5", MUTED_ICON)} />
        </span>
      )}
      {blocked && (
        <span title="Blocked" className="flex shrink-0">
          <ShieldBan aria-label="Blocked" className="size-3.5 text-destructive" />
        </span>
      )}
      {rowStyle && (
        <span title={`In ${rowStyle.label}`} className="flex shrink-0">
          <rowStyle.icon aria-label={`In ${rowStyle.label}`} className={cn("size-3.5", rowStyle.text)} />
        </span>
      )}
    </>
  );
  /** Why it came back: the person wrote last and nobody answered. */
  const noReply =
    snooze && !waiting && snooze.awaiting ? (
      <span className="plate-3 shrink-0 rounded-[7px] px-1.5 text-[11px] font-medium leading-4 text-sidebar-primary">{NO_REPLY_LABEL}</span>
    ) : null;
  const accountMark =
    showAccountDot && account ? (
      <span title={accountDetail(account)} className="flex">
        <AccountMark account={account} size={16} />
      </span>
    ) : null;
  const subjectText = normalizeSubject(latest.subject);

  return (
    <div
      role="row"
      data-row-key={rowKey}
      data-thread-row=""
      aria-selected={selected}
      data-tinted={selected || checked || undefined}
      className={cn(
        "group lift-host corner-squircle relative mx-2 flex select-none cursor-default gap-2.5 rounded-xl px-3 text-[13px] transition-shadow",
        compact ? "items-center py-2" : "h-10 items-center",
        // A row rises when pointed at; a checked or selected one is shaded in the highlight color, and the cursor row (where the arrows are) has an outline.
        selected || checked
          ? cn(
              "grain sel-tint",
              // A run of rows is raised as one block, not item by item.
              joinTop && joinBottom ? "run-mid" : joinTop ? "run-bottom" : joinBottom ? "run-top" : "shadow-raise-1",
            )
          : "hover:plate-1",
        // A run of highlighted rows reads as one block: only its first and last rows are rounded. (`!` because the squircle rule is not in a layer and would win.)
        (selected || checked) && joinTop && "!rounded-t-none",
        (selected || checked) && joinBottom && "!rounded-b-none",
        // The cursor row (where the arrows are) gets an outline, like the focused sender.
        // It stays inside a run of highlighted rows, to show where the cursor is. An outline, not a ring: a ring is a
        // box shadow and would replace the raise the run draws.
        selected && "outline outline-1 -outline-offset-1 outline-sidebar-primary/60",
      )}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(rowKey, event.clientX, event.clientY);
      }}
      onPointerDown={() => {
        pressed.current = true;
      }}
      onClick={(event) => {
        const started = pressed.current;
        pressed.current = false;
        if (showFolder && !started) return;
        onSelect(rowKey, { range: event.shiftKey, toggle: event.metaKey || event.ctrlKey });
      }}
      onDoubleClick={(event) => {
        // A double-click on a button (read dot, hover actions, Move menu) is not a request to open.
        if ((event.target as HTMLElement).closest("button, [role=menuitem]")) return;
        onOpen(thread);
      }}
    >
      <span className="-mx-1 flex size-6 shrink-0 items-center justify-center">
        {/* A draft is never read or unread, so its slot stays empty. */}
        {folder !== "drafts" && !isLocalDraftThread(thread) && (
          <ReadToggle
            unread={thread.unread}
            noun="conversation"
            hint={shortcutHint(shortcuts.toggleRead)}
            onToggle={() => onAction(thread.unread ? "markRead" : "markUnread", thread)}
          />
        )}
      </span>

      {/* In the stacked layout the logo is larger and centered between the sender and the subject. */}
      <SenderAvatar
        contact={avatarContact}
        size={compact ? 36 : 26}
        logo={folder === "sent" || folder === "drafts" ? null : logoRequestFor(latest)}
      />

      {compact ? (
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <div className="flex h-6 items-center gap-2">
            <span className="flex min-w-0 flex-1 items-center gap-1.5">
              <span className={cn("truncate", thread.unread ? "font-semibold" : "font-medium")}>
                {threadSenderLabel(thread, folder)}
              </span>
              {senderIcon}
            </span>
            {hovered ? (
              // The commands take the place of the folder, account and time, which would not all fit beside them.
              <div className="flex shrink-0 items-center gap-0.5" onClick={(event) => event.stopPropagation()}>
                {unsubscribeIconButton}
                {actionButtons}
              </div>
            ) : (
              <>
                {showFolder && <FolderBadge folder={rowFolder} />}
                {accountMark}
                <span className="shrink-0 whitespace-nowrap text-[11px] font-semibold text-muted-foreground">
                  {time}
                </span>
              </>
            )}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate font-normal">{subjectText}</span>
            {noReply}
            <CodeChip messageId={latest.id} date={latest.date} categoryId={latest.categoryId} />
            {thread.count > 1 && (
              <span className="plate-3 shrink-0 rounded-[7px] px-1.5 text-[11px] font-medium leading-4 text-muted-foreground">
                {thread.count}
              </span>
            )}
            {latest.hasAttachments && <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />}
          </div>
        </div>
      ) : (
      <>
      <span className="flex w-[clamp(110px,18cqw,260px)] shrink-0 items-center gap-1.5">
        <span className={cn("truncate", thread.unread ? "font-semibold" : "font-medium")}>
          {threadSenderLabel(thread, folder)}
        </span>
        {senderIcon}
      </span>

      <div
        className="flex min-w-0 flex-1 items-center gap-2"
        // Under the hover actions the text fades out instead of running behind the buttons.
        style={hoverFade}
      >
        <span className={cn("shrink truncate", thread.unread ? "font-semibold" : "font-medium")}>
          {subjectText}
        </span>
        {noReply}
        <CodeChip messageId={latest.id} date={latest.date} categoryId={latest.categoryId} />
        {thread.count > 1 && (
          <span className="plate-3 shrink-0 rounded-[7px] px-1.5 text-[11px] font-medium leading-4 text-muted-foreground">
            {thread.count}
          </span>
        )}
        {latest.hasAttachments && <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />}
        {showPreviews ? (
          <span className="min-w-0 flex-1 truncate text-muted-foreground">{latest.snippet}</span>
        ) : (
          <span className="flex-1" />
        )}
      </div>

      <div className="relative flex h-full shrink-0 items-center justify-end">
        {/* Hover actions sit just left of the time / account mark, over the end of the preview. */}
        {hovered && (
          <div
            className="absolute right-full top-0 flex h-full items-center gap-0.5 pr-1"
            onClick={(event) => event.stopPropagation()}
          >
            {unsubscribeIconButton}
            {actionButtons}
          </div>
        )}
        <div className="flex items-center gap-2">
          {showFolder && <FolderBadge folder={rowFolder} />}
          {accountMark}
          <span className="shrink-0 whitespace-nowrap text-[11px] font-semibold text-muted-foreground">
            {time}
          </span>
        </div>
      </div>
      </>
      )}
    </div>
  );
});
