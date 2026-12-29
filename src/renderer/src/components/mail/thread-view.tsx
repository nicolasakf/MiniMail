import { Fragment, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type CSSProperties, type ComponentProps, type ReactNode } from "react";

import { ArrowLeft, Ban, BellOff, Check, ChevronDown, Forward, FolderInput, ListX, Loader2, MessagesSquare, Pencil, Reply, ReplyAll, ShieldBan, Split, User, Zap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { toast } from "@/lib/toast";

import { isBlockedAddress, type BlockKind } from "@shared/blocklist";
import { unsubscribeCommand } from "@shared/unsubscribe";
import { isMerged, originalConversations, SPLIT_LABEL } from "@shared/thread-links";
import { accountLabel, CALENDAR_ACCESS_REQUIRED } from "@shared/accounts";
import { iconFor } from "@shared/categories";
import { isPriorityEntry, isPriorityThread, type PriorityKind } from "@shared/priority";
import { parseMessageId } from "@shared/ids";
import { logoRequestFor, type LogoRequest } from "@shared/logos";
import { matchesShortcut, shortcutHint, shortcutOfPress } from "@shared/shortcuts";
import { canSnooze, snoozeState } from "@shared/snooze";
import type { Thread } from "@shared/threads";
import type { Account, Category, Contact, InvitationResponse, MailAction, MailFolder, MessageDetail } from "@shared/types";

import { FLAT_KEY } from "@/components/ui/keys";
import { Button } from "@/components/ui/button";
import { ConfirmPopover } from "@/components/ui/confirm-popover";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { ShortcutHint } from "@/components/ui/keyboard-shortcut-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { collectArtifacts, withAnswer, type ThreadAttachment, type ThreadInvitation } from "@/lib/artifacts";
import { EMAIL_WIDTH_REM, useAppearance } from "@/lib/appearance";
import { earlierMessages } from "@/lib/completion";
import { listOutgoing, outgoingInThread, useOutgoing } from "@/lib/outgoing";
import { buildReplySeed, newMessageSeed, withForwardFiles, type ComposeSeed } from "@/lib/compose";
import { accountFor, contactLabel, formatFullDate, normalizeSubject } from "@/lib/format";
import { isTypingTarget } from "@/lib/keyboard";
import { useIsMac } from "@/hooks/use-platform";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { useThreadFind } from "@/hooks/use-thread-find";
import { composerEditor, onCloseFind } from "@/lib/composer-find";
import { containsText } from "@shared/find-text";
import { messageText } from "@/lib/thread-find";
import { quotedText } from "@/lib/quoted-history";
import { blockSections, muteMenuLabel, muteSections, priorityChoiceSections, useBlockList, type BlockChoice, type BlockSection, type MuteKind } from "@/lib/blocklist";
import { mutedCheck } from "@/lib/mute";
import { useNotificationSettings } from "@/hooks/use-notification-settings";
import { BLOCKED_TEXT, MUTED_TEXT } from "@/lib/highlight";
import { prioritySections, togglePriority, usePriority } from "@/lib/priority";
import { targetsAsk, type TargetsAsk, type TargetsCommand } from "@/lib/targets-confirm";
import { TargetsDialog } from "@/components/mail/targets-dialog";
import type { MailActions } from "@/lib/mail-actions";
import { actionsForThread } from "@/lib/row-actions";
import { DELETE_FOREVER_CONFIRM } from "@/lib/delete-confirm";
import { useSnooze } from "@/lib/snooze";
import { unsubscribeButton, unsubscribeConfirm } from "@/lib/unsubscribe-confirm";
import { useUnsubscribed } from "@/lib/unsubscribed";
import { withTimeout } from "@/lib/timeout";
import { cn } from "@/lib/utils";

import { DraftVersionsButton, restoreFromMenu } from "./draft-versions";
import { categoryMenuIcon } from "./category-icon";
import { ContactCard } from "./contact-card";
import { MentionButton } from "./mention-button";
import { MessageBody } from "./message-body";
import { FindBar } from "./find-bar";
import { ForwardCard } from "./forward-card";
import { FolderBadge } from "./folder-badge";
import { OutgoingCard } from "./outgoing-card";
import { SnoozeBar, SnoozeMenuButton, type SnoozeActions } from "./snooze-controls";
import { MessageAttachmentList, MessageAttachments, ThreadCard } from "./thread-card";
import { AccountMark } from "./account-mark";
import { SenderAvatar } from "./sender-avatar";
import { noteShownError } from "@/lib/events";
import { seedFromDraft, useDraftVersions, useDrafts, type SavedDraft } from "@/lib/drafts";
import { draftIdOf, draftsForThread, initiallyExpanded, isLocalDraftId } from "@/lib/local-drafts";
import { scrollToCenter, type ComposeOptions } from "@/lib/composer-host";

interface ThreadViewProps {
  /** Snoozes the conversation, for the toolbar's button and the bar of a snoozed one; left out where it cannot be snoozed. */
  snoozing?: SnoozeActions;
  /** Opening found that the server no longer has these messages. */
  onGone?: (ids: string[]) => void;
  mailActions: MailActions;
  thread: Thread;
  folder: MailFolder;
  accounts: readonly Account[];
  onBack: () => void;
  onAction: (action: MailAction) => void;
  /** Opens a composer; a reply passes `inline` so it opens at the end of this conversation (see `onInlineSlot`). */
  onCompose: (seed: ComposeSeed, options?: ComposeOptions) => void;
  /**
   * The element at the end of the conversation where an inline composer is drawn (null when this view goes away).
   * The app owns the composer and moves its panel in here; this view only keeps room for it.
   */
  onInlineSlot?: (slot: HTMLElement | null) => void;
  /** The composer drawn in the slot now, if any: the view scrolls to each one that appears. */
  inlineComposeId?: number | null;
  /** Saved drafts that are open as the inline composer, so they are not also listed as a draft card. */
  inlineDraftIds?: ReadonlySet<string>;
  /**
   * Set when the conversation is opened from the Drafts list: the message id of that row's draft, which is
   * then the one shown open, not the newest message.
   */
  openedDraftId?: string;
  /** From the Drafts list, when the open draft belongs to a thread: goes to that thread in its own folder. */
  onOpenThread?: () => void;
  /** The categories the conversation can be moved to; without them (or in Sent and Drafts) there is no category menu. */
  categories?: readonly Category[];
  /** Files the conversation under a category, or under none (`null`). */
  onMoveToCategory?: (categoryId: string | null) => void;
  /** Opens the settings dialog on the categories page. */
  onEditCategories?: () => void;
  /** Blocks (or unblocks) the conversation's sender or domain; its mail goes to the Trash. */
  onBlock?: (kind: BlockKind, values: string[]) => void;
  /** Mutes (or unmutes) the conversation, its sender or domain: no notifications for the new mail. */
  onMute?: (kind: MuteKind, values: string[]) => void;
  /** Unsubscribes from the list the conversation came from; the button shows only when its mail offers a way. */
  onUnsubscribe?: () => void;
  /**
   * Splits a conversation that was merged by hand back into the ones it was made of: the ones named (the thread
   * ids the server gave them), or all. The button shows only for a merged conversation.
   */
  onSplit?: (which?: string[]) => void;
  /** Shows every message from a person: leaves the conversation and searches for their address. */
  onSearch?: (contact: Contact) => void;
  /** True while the composer or a dialog is open, so R / E / F do not fire behind it. */
  shortcutsDisabled?: boolean;
  /** True while a dialog is open. ⌘F otherwise stays on with a reply open here, and searches it too. */
  findDisabled?: boolean;
  /**
   * Shown beside the list (split view) rather than in place of it: the toolbar sits under the
   * window's own toolbar instead of reserving room for the window controls.
   */
  embedded?: boolean;
}

function ToolbarButton({
  label,
  hint,
  onClick,
  confirm,
  disabled = false,
  tip,
  children,
}: {
  label: string;
  hint?: string;
  onClick: () => void;
  /** Greyed out and not pressable; `tip` then says why. */
  disabled?: boolean;
  /** What the tooltip says when it is not just the label. */
  tip?: string;
  /** Asks first: the button opens this card, and `onClick` runs only when it is confirmed. */
  confirm?: { title: string; description: string; confirmLabel: string; confirmVariant?: ComponentProps<typeof ConfirmPopover>["confirmVariant"] };
  children: React.ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={confirm ? undefined : onClick}
      className={`electron-no-drag flex size-9 items-center justify-center rounded-xl disabled:opacity-40 ${FLAT_KEY}`}
    >
      {children}
    </button>
  );
  const trigger = (
    <TooltipTrigger asChild>
      {/* A greyed-out button gets no pointer events, so the span is what shows the tooltip. */}
      {disabled ? <span className="flex">{button}</span> : button}
    </TooltipTrigger>
  );
  return (
    <Tooltip>
      {confirm && !disabled ? (
        <ConfirmPopover {...confirm} onConfirm={onClick} side="bottom" align="start">
          {trigger}
        </ConfirmPopover>
      ) : (
        trigger
      )}
      <TooltipContent side="bottom">
        {tip ?? label}
        {hint ? <ShortcutHint hint={hint} /> : null}
      </TooltipContent>
    </Tooltip>
  );
}

/** The toolbar's "Move to category" dropdown: the same choices as the conversation's context menu. */
export function CategoryMenuButton({
  categories,
  currentId,
  onMove,
  onEdit,
  placement = "toolbar",
}: {
  categories: readonly Category[];
  /** The category the conversation is in; leave out when the move applies to several conversations. */
  currentId?: string | null;
  onMove: (categoryId: string | null) => void;
  /** Opens the settings dialog on the categories page. */
  onEdit?: () => void;
  /** "bar" is the bulk action bar's: opens upward, sized like its icon buttons. */
  placement?: "toolbar" | "bar";
}) {
  const [open, setOpen] = useState(false);
  const inBar = placement === "bar";
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Move to category"
              className={cn(
                "corner-squircle electron-no-drag flex items-center gap-0.5",
                FLAT_KEY,
                // The bar's trigger matches its ghost buttons: inherited color, accent on hover.
                inBar
                  ? "h-8 rounded-[10px] px-1.5"
                  : "h-9 rounded-xl pl-2 pr-1.5 text-foreground",
              )}
            >
              <FolderInput className={inBar ? "size-4" : "size-[18px]"} />
              <ChevronDown className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={inBar ? "top" : "bottom"}>Move to category</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align={inBar ? "center" : "start"} side={inBar ? "top" : "bottom"} className="min-w-48">
        {categories.map((category) => {
          const Icon = categoryMenuIcon(iconFor(category));
          return (
            <DropdownMenuItem key={category.id} onSelect={() => onMove(category.id)}>
              <Icon />
              <span className="truncate">{category.name}</span>
              {currentId === category.id && <Check className="ml-auto text-muted-foreground" />}
            </DropdownMenuItem>
          );
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onMove(null)}>
          <Ban />
          No category
          {currentId === null && <Check className="ml-auto text-muted-foreground" />}
        </DropdownMenuItem>
        {onEdit && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onEdit}>
              <Pencil />
              Edit categories
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The toolbar's "Priority" dropdown, beside the category menu: marks this conversation, a sender or
 * a sender's domain as priority, with the same choices as the conversation's context menu. A
 * conversation with several people lists each of them with their own address and domain.
 */
function PriorityMenuButton({ thread, own }: { thread: Thread; own: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const list = usePriority();
  const on = isPriorityThread(list, thread);
  const sections = prioritySections(thread, own);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Priority"
              className={cn(
                "corner-squircle electron-no-drag flex h-9 items-center gap-0.5 rounded-xl pl-2 pr-1.5",
                FLAT_KEY,
                on ? "key-on text-amber" : "text-foreground",
              )}
            >
              <Zap className={cn("size-[18px]", on && "fill-current")} />
              <ChevronDown className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">Priority</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" className="min-w-48">
        {sections.map((section) => {
          const items = section.choices.map((choice) => (
            <DropdownMenuItem
              key={`${choice.kind}:${choice.value}`}
              onSelect={(event) => {
                // Stays open, so the conversation and a sender or domain can be ticked in one go.
                event.preventDefault();
                togglePriority(choice.kind, choice.value);
              }}
            >
              <Zap />
              <span className="truncate">{choice.label}</span>
              {isPriorityEntry(list, choice.kind, choice.value) && <Check className="ml-auto text-muted-foreground" />}
            </DropdownMenuItem>
          ));
          // With several people, each opens a menu of their own address and domain.
          if (!section.contact) return <Fragment key="conversation">{items}</Fragment>;
          return (
            <DropdownMenuSub key={section.contact.email}>
              <DropdownMenuSubTrigger>
                <User />
                <span className="truncate">{contactLabel(section.contact)}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-48">{items}</DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The dropdown behind the Block and Mute commands: one choice per sender or domain, the same
 * wherever it is shown (the open conversation's toolbar, the selection bar). One conversation with
 * several people lists each of them with their own address and domain.
 */
function FilterMenuButton<K extends string>({
  label,
  command,
  icon: Icon,
  sections,
  onChoose,
  activeClass,
  placement,
  choiceLabel,
}: {
  label: string;
  /** Which command this is, for the dialog that asks before it acts on several senders or domains. */
  command: TargetsCommand;
  icon: LucideIcon;
  sections: BlockSection<K>[];
  onChoose: (kind: K, values: string[]) => void;
  /** The trigger's color while something is already blocked / muted. */
  activeClass: string;
  placement: "toolbar" | "bar";
  /**
   * Words each choice without a verb and shows a check beside the ones that are on, keeping the menu
   * open after a pick, as the Priority menu does. Without it a choice reads "Block x" / "Unblock x" and closes the menu.
   */
  choiceLabel?: (choice: BlockChoice<K>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [ask, setAsk] = useState<TargetsAsk | null>(null);
  const inBar = placement === "bar";
  if (sections.length === 0) return null;
  const on = sections.some((section) => section.choices.some((choice) => choice.on));
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={label}
              className={cn(
                "corner-squircle electron-no-drag flex items-center gap-0.5",
                FLAT_KEY,
                inBar ? "h-8 rounded-[10px] px-1.5" : "h-9 rounded-xl pl-2 pr-1.5",
                on ? ["key-on", activeClass] : !inBar && "text-foreground",
              )}
            >
              <Icon className={inBar ? "size-4" : "size-[18px]"} />
              <ChevronDown className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={inBar ? "top" : "bottom"}>{label}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align={inBar ? "center" : "start"} side={inBar ? "top" : "bottom"} className="min-w-48">
        {sections.map((section) => {
          const items = section.choices.map((choice) => (
            <DropdownMenuItem
              key={choice.kind}
              onSelect={(event) => {
                // Several senders or domains ask first, in a dialog that lists them.
                const many = targetsAsk(command, choice, (values) => onChoose(choice.kind, values));
                if (many) {
                  setAsk(many);
                  return;
                }
                // Stays open, so the conversation and a sender or domain can be ticked in one go.
                if (choiceLabel) event.preventDefault();
                onChoose(choice.kind, choice.values);
              }}
            >
              <Icon />
              <span className="truncate">{choiceLabel ? choiceLabel(choice) : choice.label}</span>
              {choiceLabel && choice.on && <Check className="ml-auto text-muted-foreground" />}
            </DropdownMenuItem>
          ));
          // With several people, each opens a menu of their own address and domain.
          if (!section.contact) return <Fragment key="all">{items}</Fragment>;
          return (
            <DropdownMenuSub key={section.contact.email}>
              <DropdownMenuSubTrigger>
                <User />
                <span className="truncate">{contactLabel(section.contact)}</span>
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-48">{items}</DropdownMenuSubContent>
            </DropdownMenuSub>
          );
        })}
      </DropdownMenuContent>
      {/* A portal of its own: it stays open after the menu closes. */}
      <TargetsDialog ask={ask} onClose={() => setAsk(null)} />
    </DropdownMenu>
  );
}

/**
 * The "Block" dropdown: blocks the sender or the sender's domain, whose mail then goes to the Trash.
 * One component for the open conversation's toolbar and the selection bar; `threads` are the
 * conversations it applies to.
 */
export function BlockMenuButton({
  threads,
  own,
  onBlock,
  placement = "toolbar",
}: {
  threads: readonly Thread[];
  /** The user's own addresses, never offered for blocking. */
  own: readonly string[];
  onBlock: (kind: BlockKind, values: string[]) => void;
  /** "bar" is the bulk action bar's: opens upward, sized like its icon buttons. */
  placement?: "toolbar" | "bar";
}) {
  const list = useBlockList();
  return (
    <FilterMenuButton
      label="Block"
      command="Block"
      icon={ShieldBan}
      sections={blockSections(list, threads, own)}
      onChoose={onBlock}
      activeClass={BLOCKED_TEXT}
      placement={placement}
    />
  );
}

/**
 * The "Mute" dropdown: stops notifications for the conversation, the sender or the sender's domain.
 * The mail still arrives where it always did. Same choices in every place it is shown.
 */
export function MuteMenuButton({
  threads,
  own,
  onMute,
  placement = "toolbar",
}: {
  threads: readonly Thread[];
  /** The user's own addresses, never offered for muting. */
  own: readonly string[];
  onMute: (kind: MuteKind, values: string[]) => void;
  placement?: "toolbar" | "bar";
}) {
  const { settings } = useNotificationSettings();
  const isMuted = mutedCheck(settings, threads.map((thread) => thread.accountId));
  return (
    <FilterMenuButton
      label="Mute"
      command="Mute"
      icon={BellOff}
      sections={muteSections(isMuted, threads, own)}
      onChoose={onMute}
      activeClass={MUTED_TEXT}
      choiceLabel={muteMenuLabel}
      placement={placement}
    />
  );
}

/**
 * The "Priority" dropdown of the selection bar: the same choices as the open conversation's, over
 * every selected conversation (the conversations themselves, their senders, their domains).
 */
export function PrioritySelectionMenuButton({
  threads,
  own,
  onChoose,
}: {
  threads: readonly Thread[];
  /** The user's own addresses, never offered for marking. */
  own: readonly string[];
  onChoose: (kind: PriorityKind, values: string[], on: boolean) => void;
}) {
  const list = usePriority();
  return (
    <FilterMenuButton
      label="Priority"
      command="Priority"
      icon={Zap}
      sections={priorityChoiceSections((kind, value) => isPriorityEntry(list, kind, value), threads, own)}
      onChoose={(kind, values) => onChoose(kind, values, !values.every((value) => isPriorityEntry(list, kind, value)))}
      activeClass="text-amber"
      choiceLabel={muteMenuLabel}
      placement="bar"
    />
  );
}

/**
 * "Split": takes a conversation that was merged by hand apart again. One button when one conversation joined the
 * main one; a menu naming each of them (and "Split all") when several did.
 */
function SplitButton({ thread, onSplit }: { thread: Thread; onSplit: (which?: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const joined = originalConversations(thread).filter((conversation) => !conversation.main);
  if (joined.length <= 1) {
    return (
      <ToolbarButton label="Split" tip={SPLIT_LABEL} onClick={() => onSplit()}>
        <Split className="size-[18px]" />
      </ToolbarButton>
    );
  }
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label="Split"
              className={cn("corner-squircle electron-no-drag flex h-9 items-center gap-0.5 rounded-xl pl-2 pr-1.5 text-foreground", FLAT_KEY)}
            >
              <Split className="size-[18px]" />
              <ChevronDown className="size-3.5" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom">{SPLIT_LABEL}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" className="min-w-48 max-w-80">
        <DropdownMenuItem onSelect={() => onSplit()}>
          <Split />
          <span className="truncate">Split all</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {joined.map((conversation) => (
          <DropdownMenuItem key={conversation.threadId} onSelect={() => onSplit([conversation.threadId])}>
            <Split />
            <span className="truncate">{conversation.subject.trim() || "(no subject)"}</span>
            <span className="ml-auto pl-2 text-xs text-muted-foreground">{conversation.count}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The toolbar buttons that file a conversation away. */
const DISCARDING_ACTIONS: ReadonlySet<MailAction> = new Set(["archive", "trash", "spam", "deleteForever"]);
/** Every move to a folder: the first of them is preceded by the category and priority menus and a divider. */
const MOVE_ACTIONS: ReadonlySet<MailAction> = new Set(["unarchive", ...DISCARDING_ACTIONS]);

/** After this long the view says the server is slow instead of just spinning. */
const SLOW_AFTER_MS = 5_000;
/** After this long the view stops waiting and offers a retry (the download carries on behind it). */
const GIVE_UP_AFTER_MS = 60_000;

/** Stands in for a message body that has not downloaded yet; the header above it comes from the list. */
function BodySkeleton() {
  return (
    <div className="space-y-2 px-4 pb-4" aria-hidden="true">
      <Skeleton className="h-3.5 w-full" />
      <Skeleton className="h-3.5 w-[92%]" />
      <Skeleton className="h-3.5 w-[96%]" />
      <Skeleton className="h-3.5 w-[60%]" />
    </div>
  );
}

/** Under the messages while older ones are still downloading. */
function LoadingNote({ slow }: { slow: boolean }) {
  return (
    <p className="text-xs text-muted-foreground" role="status">
      {slow ? (
        <span className="flex items-center gap-2">
          <Loader2 className="size-3.5 animate-spin" />
          The mail server is slow to respond. Still waiting for the rest of the conversation…
        </span>
      ) : (
        <span className="sr-only">Loading the rest of the conversation…</span>
      )}
    </p>
  );
}

/** In a long conversation, only this many of the newest messages are listed; the rest fold into one row. */
const FOLD_KEEP = 5;

/** How many of the oldest messages are folded into the "Show earlier" row. */
function foldedCountFor(total: number, showEarlier: boolean): number {
  return showEarlier ? 0 : Math.max(0, total - FOLD_KEEP);
}

/**
 * A draft written for the conversation, as one of its cards: one line of it, or all of it when it is
 * what was opened from the Drafts list. A click continues it in the composer either way.
 */
function DraftCard({ draft, open, embedded, onContinue }: {
  draft: SavedDraft;
  open: boolean;
  embedded: boolean;
  onContinue: () => void;
}) {
  const text = (draft.body.trim() || draft.forwarded?.text || "").trim();
  const recipients = [...draft.to, ...draft.cc, ...(draft.bcc ?? [])].map(contactLabel).join(", ");
  const files = draft.attachments?.map((file) => file.filename).join(", ");
  const label = (
    <>
      <Pencil className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="shrink-0 font-semibold">Draft</span>
    </>
  );
  const saved = <span className="shrink-0 text-xs text-muted-foreground">{formatFullDate(draft.savedAt)}</span>;
  return (
    <button
      type="button"
      onClick={onContinue}
      data-opened-draft={open || undefined}
      className={cn(
        "corner-squircle flex w-full cursor-pointer rounded-2xl p-4 text-left",
        open
          ? cn("flex-col gap-3", embedded ? "plate-2" : "plate-1")
          : "items-center gap-3 shadow-raise-3 hover:plate-1 hover:shadow-raise-1",
      )}
    >
      {open ? (
        <>
          <span className="flex w-full items-center gap-3">
            {label}
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{recipients && `to ${recipients}`}</span>
            {saved}
          </span>
          <span className="whitespace-pre-wrap break-words text-sm">{text || "Empty"}</span>
          {files && <span className="break-words text-xs text-muted-foreground">Attached: {files}</span>}
        </>
      ) : (
        <>
          {label}
          <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{text.replace(/\s+/g, " ") || "Empty"}</span>
          {saved}
        </>
      )}
    </button>
  );
}

/** Full conversation: toolbar, subject, and each message (older ones collapsed). */
export function ThreadView({
  mailActions,
  thread,
  folder,
  accounts,
  onBack,
  onAction,
  onCompose,
  onInlineSlot,
  inlineComposeId = null,
  inlineDraftIds,
  openedDraftId,
  onOpenThread,
  categories,
  onMoveToCategory,
  onEditCategories,
  onBlock,
  onMute,
  onUnsubscribe,
  onSplit,
  snoozing,
  onSearch,
  onGone,
  shortcutsDisabled = false,
  findDisabled = false,
  embedded = false,
}: ThreadViewProps) {
  /** The messages downloaded so far, by id: the newest arrives first, then each older one. */
  const [loaded, setLoaded] = useState<ReadonlyMap<string, MessageDetail>>(() => new Map());
  /** True once every message has been asked for (a failure leaves it false and sets `error`). */
  const [finished, setFinished] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Messages the server answered it no longer has. */
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const goneRef = useRef(onGone);
  goneRef.current = onGone;
  const [slow, setSlow] = useState(false);
  /** Bumped by "Try again" to run the download again. */
  const [attempt, setAttempt] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** The messages whose quoted history is unfolded; every other one shows only what its sender wrote. */
  const [quotesShown, setQuotesShown] = useState<ReadonlySet<string>>(() => new Set());
  const toggleQuotes = useCallback(
    (id: string) =>
      setQuotesShown((previous) => {
        const next = new Set(previous);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  /** Whether the messages before the last `FOLD_KEEP` are listed, or folded into one row. */
  const [showEarlier, setShowEarlier] = useState(false);
  const markedRead = useRef(false);
  /** The scrolling column and the list of messages inside it, to keep the newest message centered. */
  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /** The end of the conversation, where an inline composer is drawn (see `onInlineSlot`). */
  const slotRef = useRef<HTMLDivElement>(null);
  const slotCallback = useRef(onInlineSlot);
  slotCallback.current = onInlineSlot;
  /** Hands the element up once when this view mounts and once when it goes (a stable callback, so never twice in a row). */
  const registerSlot = useCallback((element: HTMLDivElement | null) => {
    slotRef.current = element;
    slotCallback.current?.(element);
  }, []);
  /** Set once the reader scrolls or clicks: from then on the view is theirs and is not moved again. */
  const userMoved = useRef(false);
  const openedAt = useRef(mailActions.manualVersion);
  const isMac = useIsMac();
  /** ⌘F: the bar that finds words in this conversation, and what it looks for. */
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const findInput = useRef<HTMLInputElement>(null);
  /** Whether the bar was opened from the reply being written, where closing it goes back to. */
  const foundFromReply = useRef(false);

  /** The messages that are on a mail server: a draft written here is shown as the draft row instead, never fetched. */
  const mailMessages = useMemo(() => thread.messages.filter((message) => !isLocalDraftId(message.id)), [thread.messages]);
  const idsKey = mailMessages.map((message) => message.id).join(",");

  useEffect(() => {
    let cancelled = false;
    // What has arrived stays on screen while the list of messages is read again.
    setLoaded((known) => new Map([...known].filter(([id]) => mailMessages.some((message) => message.id === id))));
    setFinished(false);
    setError(null);
    setGone(new Set());
    setQuotesShown(new Set());
    // Open the newest message (from Drafts, the draft) and anything unread; keep the rest collapsed.
    const opened = initiallyExpanded(mailMessages, openedDraftId);
    // A reply sent from here coming back as a message is not a new conversation: what was open stays open.
    const replied = outgoingInThread(listOutgoing(), mailMessages).some(({ arrivedAs }) => arrivedAs !== null);
    setExpanded((previous) => (replied ? new Set([...previous, ...opened]) : opened));
    // Older messages stay folded, unless one of them is to be open: that one must not be hidden.
    setShowEarlier(mailMessages.slice(0, -FOLD_KEEP).some((message) => opened.has(message.id)));
    // The "slow" notice counts from the last arrival, so it only shows while the server is stuck.
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    const waitForServer = () => {
      clearTimeout(slowTimer);
      setSlow(false);
      slowTimer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    };
    waitForServer();
    const asked = performance.now();
    if (import.meta.env.DEV) console.log(`[perf] open conversation: asking for ${mailMessages.length} message(s), newest first`);
    void (async () => {
      const missing: string[] = [];
      try {
        // One message at a time, newest first: each shows as soon as it arrives, the older ones follow.
        for (const { id } of [...mailMessages].reverse()) {
          const [detail] = await withTimeout(
            api.mail.get([id]),
            GIVE_UP_AFTER_MS,
            "The mail server took too long to send this conversation.",
          );
          if (cancelled) return;
          waitForServer();
          if (import.meta.env.DEV) {
            console.log(`[perf] open conversation: ${detail ? "got" : "no"} message ${Math.round(performance.now() - asked)}ms in`);
          }
          if (!detail) {
            // Nothing and no error: the server was asked and no longer has it.
            missing.push(id);
            setGone((known) => new Set(known).add(id));
            continue;
          }
          setLoaded((known) => new Map(known).set(detail.id, detail));
        }
        clearTimeout(slowTimer);
        setSlow(false);
        setFinished(true);
        if (missing.length > 0) goneRef.current?.(missing);
      } catch (reason: unknown) {
        if (cancelled) return;
        clearTimeout(slowTimer);
        setSlow(false);
        if (import.meta.env.DEV) console.log(`[perf] open conversation: failed after ${Math.round(performance.now() - asked)}ms`);
        setError(reason instanceof Error ? reason.message : String(reason));
        noteShownError("Could not open the conversation", reason);
      }
    })();
    return () => {
      cancelled = true;
      clearTimeout(slowTimer);
    };
    // idsKey captures the message list; thread identity alone would miss new replies.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, attempt]);

  // Opening a conversation puts the newest message (from Drafts, the draft) in the middle of the screen. Older messages arrive
  // above it and images load, which pushes it around, so the view is re-centered on every size change
  // until the reader scrolls or clicks.
  useEffect(() => {
    const scroller = scrollRef.current;
    const list = listRef.current;
    if (!scroller || !list) return;
    userMoved.current = false;
    const center = () => {
      // A composer written in the conversation is the last card; before it, the newest message.
      const last = slotRef.current?.firstElementChild
        ? slotRef.current
        : (list.querySelector("[data-opened-draft]") ?? list.lastElementChild);
      if (userMoved.current || !last) return;
      const box = scroller.getBoundingClientRect();
      const rect = last.getBoundingClientRect();
      const top = rect.top - box.top + scroller.scrollTop;
      // A message taller than the screen starts at the top instead: its beginning must stay visible.
      const offset = rect.height < box.height ? (box.height - rect.height) / 2 : 16;
      scroller.scrollTop = Math.max(0, top - offset);
    };
    const observer = new ResizeObserver(center);
    observer.observe(list);
    observer.observe(scroller);
    if (slotRef.current) observer.observe(slotRef.current);
    const stop = () => {
      userMoved.current = true;
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const name of events) scroller.addEventListener(name, stop, { passive: true });
    return () => {
      observer.disconnect();
      for (const name of events) scroller.removeEventListener(name, stop);
    };
    // idsKey stands for the message list: a new conversation is centered again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey]);

  // Scrolling to a match is the reader's own move: the view stops re-centering the newest message.
  const stopCentering = useCallback(() => {
    userMoved.current = true;
  }, []);
  // A reply opened in this conversation appears after the last message: scroll so it is in the middle of the
  // screen. The view is the reader's from then on, so the newest message is not centered again over it. The
  // card is measured again a moment later: a message above it may still be changing height, and the browser may
  // have moved the view to the caret in the meantime. Anything the reader does ends this.
  useEffect(() => {
    if (inlineComposeId === null) return;
    userMoved.current = true;
    const scroller = scrollRef.current;
    if (!scroller) return;
    let settled = false;
    const center = (behavior: ScrollBehavior) => {
      const slot = slotRef.current;
      if (settled || !slot) return;
      const top = scrollToCenter(slot.getBoundingClientRect(), scroller.getBoundingClientRect(), scroller.scrollTop);
      if (Math.abs(top - scroller.scrollTop) > 4) scroller.scrollTo({ top, behavior });
    };
    const stop = () => {
      settled = true;
    };
    const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const name of events) scroller.addEventListener(name, stop, { passive: true });
    const frame = requestAnimationFrame(() => center("smooth"));
    const later = [250, 600].map((delay) => setTimeout(() => center("smooth"), delay));
    return () => {
      cancelAnimationFrame(frame);
      for (const timer of later) clearTimeout(timer);
      for (const name of events) scroller.removeEventListener(name, stop);
    };
  }, [inlineComposeId]);
  const { count: findCount, index: findIndex, step, replyMatch } = useThreadFind({
    open: findOpen,
    query: findQuery,
    listRef,
    replyRef: slotRef,
    scrollRef,
    contentKey: `${loaded.size}:${[...expanded].join(",")}:${showEarlier}:${[...quotesShown].join(",")}`,
    onReveal: stopCentering,
  });

  // A conversation has its own search: opening another one closes the bar.
  useEffect(() => {
    setFindOpen(false);
  }, [thread.id]);

  // The find shortcut (⌘F) opens the bar, or puts the cursor back in it; ⌘G / ⇧⌘G step through the matches.
  const shortcuts = useShortcuts();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A reply written here is searched with the conversation, so ⌘F pressed in it, or beside it, arrives here.
      if (findDisabled || (shortcutsDisabled && inlineComposeId === null)) return;
      const press = shortcutOfPress(event, isMac);
      if (!press) return;
      // Without ⌘ / Ctrl it is a character being typed when it goes into a field.
      if (matchesShortcut(shortcuts.find, press) && (press.mod || !isTypingTarget(event.target))) {
        event.preventDefault();
        if (document.activeElement !== findInput.current) {
          foundFromReply.current = Boolean(slotRef.current?.contains(document.activeElement));
        }
        if (findOpen) {
          findInput.current?.focus();
          findInput.current?.select();
        } else setFindOpen(true);
      } else if (press.mod && press.key === "g" && findOpen) {
        event.preventDefault();
        step(press.shift ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMac, shortcuts, shortcutsDisabled, findDisabled, inlineComposeId, findOpen, step]);

  // Looking for a word opens the messages that hold it, so there is something to find.
  useEffect(() => {
    if (!findOpen || findQuery.trim() === "") return;
    const holding = [...loaded.values()].filter((message) => containsText(messageText(message), findQuery)).map((message) => message.id);
    setExpanded((previous) => (holding.every((id) => previous.has(id)) ? previous : new Set([...previous, ...holding])));
    // So does a word that is only in the quoted history of a message: its history is unfolded.
    const inHistory = [...loaded.values()].filter((message) => containsText(quotedText(message), findQuery)).map((message) => message.id);
    setQuotesShown((previous) => (inHistory.every((id) => previous.has(id)) ? previous : new Set([...previous, ...inHistory])));
    // Folded-away older messages are shown too when one of them holds the word.
    if (holding.some((id) => mailMessages.findIndex((message) => message.id === id) < foldedCountFor(mailMessages.length, showEarlier))) {
      setShowEarlier(true);
    }
  }, [findOpen, findQuery, loaded, showEarlier, mailMessages]);

  const closeFind = () => {
    setFindOpen(false);
    setFindQuery("");
    // On a match in the reply, the cursor is put there; opened from the reply, the focus goes back to it.
    const reply = composerEditor(slotRef.current);
    if (!reply || !(replyMatch || foundFromReply.current)) return;
    if (replyMatch) reply.commands.setTextSelection(replyMatch.to);
    reply.commands.focus(null, { scrollIntoView: false });
  };

  // Esc in the reply closes the bar before it closes the reply.
  const closeFindFromReply = useEffectEvent(closeFind);
  useEffect(() => {
    const slot = slotRef.current;
    if (!findOpen || !slot) return;
    return onCloseFind(slot, () => closeFindFromReply());
  }, [findOpen]);

  /** What has arrived, in conversation order (oldest first). */
  const details = useMemo(
    () => mailMessages.flatMap((message) => loaded.get(message.id) ?? []),
    // idsKey stands for the message list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [idsKey, loaded],
  );

  // Replies sent from here show at the end until their own message is on screen with its text.
  const outgoing = useOutgoing();
  const pending = useMemo(
    () => outgoingInThread(outgoing, mailMessages).filter(
      ({ arrivedAs }) => arrivedAs === null || (!loaded.has(arrivedAs) && !gone.has(arrivedAs) && !error),
    ),
    // idsKey stands for the message list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [outgoing, idsKey, loaded, gone, error],
  );
  const awaited = new Set(pending.flatMap(({ arrivedAs }) => arrivedAs ?? []));
  const notListed = pending.filter(({ arrivedAs }) => arrivedAs === null).length;
  // One sent while the conversation is on screen is brought into view, again once its text has its height.
  const lastOutgoing = useRef<HTMLElement>(null);
  const openedSince = useRef(Date.now());
  const newestSend = pending.at(-1)?.reply.startedAt ?? 0;
  useEffect(() => {
    if (newestSend < openedSince.current) return;
    const show = () => lastOutgoing.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    show();
    const later = setTimeout(show, 250);
    return () => clearTimeout(later);
  }, [newestSend]);

  // Opening a conversation reads it, once per thread.
  useEffect(() => {
    // The newest message is the one that counts as opened; the older ones follow within moments.
    if (details.length === 0 || markedRead.current) return;
    markedRead.current = true;
    if (thread.unread && !mailActions.manuallyUnreadSince(thread.id, openedAt.current)) onAction("markRead");
  }, [details, thread.id, thread.unread, onAction, mailActions]);

  /** How many of the oldest messages are folded into the "Show earlier" row. */
  const foldedCount = foldedCountFor(mailMessages.length, showEarlier);
  const latest = details[details.length - 1];
  const actions = useMemo(() => actionsForThread(folder, thread, shortcuts), [folder, thread, shortcuts]);
  const owner = accountFor(accounts, thread.accountId);
  const blockList = useBlockList();
  const ownAddresses = useMemo(() => accounts.map((account) => account.email), [accounts]);
  // A message sent from one of the user's own addresses shows that account's picture, not a sender avatar.
  const accountByAddress = useMemo(
    () => new Map(accounts.map((account) => [account.email.toLowerCase(), account])),
    [accounts],
  );
  const threadList = useMemo(() => [thread], [thread]);
  const unsubscribedLists = useUnsubscribed();
  const unsubscribeCmd = useMemo(() => unsubscribeCommand(threadList, unsubscribedLists), [threadList, unsubscribedLists]);
  const unsubscribeAction = unsubscribeButton(unsubscribeCmd, false);
  // The category, priority, mute and block menus sit after Pin and read, then a divider and the moves (Inbox, Archive, ...).
  /** Sent and Drafts hold the user's own mail, which is never priority mail and is never blocked. */
  const savedDrafts = useDrafts();
  const draftsHere = useMemo(() => {
    const replies = draftsForThread(savedDrafts, thread);
    // A draft that is the open conversation itself (a new message, or one opened from the Drafts list).
    const own = thread.messages.flatMap((message) => {
      const id = draftIdOf(message.id);
      const draft = id === null ? undefined : savedDrafts.find((item) => item.id === id);
      return draft && !replies.some((item) => item.id === draft.id) ? [draft] : [];
    });
    return [...replies, ...own].sort((a, b) => a.savedAt.localeCompare(b.savedAt));
  }, [savedDrafts, thread]);
  /** The draft this view is about, when it is one written here: its earlier versions are in the toolbar. */
  const ownDraftId = folder === "drafts" ? (thread.messages.map((message) => draftIdOf(message.id)).find((id) => id !== null) ?? null) : null;
  const versions = useDraftVersions()[ownDraftId ?? ""];
  // Priority is offered in Sent too (the people it was sent to); Mute, Block and Unsubscribe are not.
  const priorityShown = folder !== "drafts";
  const filterShown = folder !== "sent" && folder !== "drafts";
  const categoryMenuBefore = useMemo(
    () => actions.find(({ action }) => MOVE_ACTIONS.has(action))?.action ?? null,
    [actions],
  );
  const filterMenus = filterShown ? (
    <>
      {onMute && <MuteMenuButton threads={threadList} own={ownAddresses} onMute={onMute} />}
      {onBlock && <BlockMenuButton threads={threadList} own={ownAddresses} onBlock={onBlock} />}
      {onUnsubscribe && unsubscribeCmd.shown && (
        <ToolbarButton
          label="Unsubscribe"
          tip={unsubscribeAction.label}
          disabled={unsubscribeAction.disabled}
          onClick={onUnsubscribe}
          confirm={unsubscribeConfirm(1)}
        >
          <ListX className="size-[18px]" />
        </ToolbarButton>
      )}
      {onSplit && isMerged(thread) && <SplitButton thread={thread} onSplit={onSplit} />}
    </>
  ) : null;
  // Mention to AI closes the group of commands for other tools, in Sent too but not in Drafts.
  const snooze = useSnooze(thread.id);
  const snoozeMenu = snoozing && canSnooze(folder) && (
    <SnoozeMenuButton snoozed={snooze !== undefined && snoozeState(snooze) === "waiting"} {...snoozing} />
  );
  const toolMenus = (
    <>
      {filterMenus}
      {folder !== "drafts" && <MentionButton threads={threadList} />}
      {ownDraftId !== null && versions && (
        <DraftVersionsButton versions={versions} placement="toolbar" onRestore={(versionId) => restoreFromMenu(ownDraftId, versionId)} />
      )}
    </>
  );

  const toggle = (id: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  /** A name or address in a message header that opens the card with that person's actions. */
  const card = (contact: Contact, label: ReactNode, logo?: LogoRequest | null, className?: string) => (
    <ContactCard
      contact={contact}
      className={className}
      logo={logo}
      own={ownAddresses}
      hideFiltering={!priorityShown}
      onCompose={(to) => onCompose({ ...newMessageSeed(thread.accountId), to: [to] })}
      onSearch={(from) => onSearch?.(from)}
      onBlock={onBlock}
      onMute={onMute}
      accountId={thread.accountId}
    >
      {label}
    </ContactCard>
  );
  const recipients = (contacts: readonly Contact[]) =>
    contacts.map((contact, index) => (
      <Fragment key={`${contact.email}:${index}`}>
        {card(contact, contactLabel(contact))}
        {index < contacts.length - 1 && <span className="-ml-1">,</span>}
      </Fragment>
    ));

  /** A reply, with the conversation before it so the text suggestions can read it. */
  const replySeed = (message: MessageDetail, mode: "reply" | "replyAll" | "forward"): ComposeSeed => ({
    ...buildReplySeed(message, mode, accounts),
    earlier: earlierMessages(mailMessages, details, message.id),
  });
  /** The message whose forward is waiting for the answer about its files. */
  const [forwardAsking, setForwardAsking] = useState<string | null>(null);
  const forwardAsk = latest && forwardAsking === latest.id ? latest : null;
  // Moving to another message drops the question, so it does not come back on returning.
  if (forwardAsking && latest && latest.id !== forwardAsking) setForwardAsking(null);
  const startCompose = (mode: "reply" | "replyAll" | "forward") => {
    if (!latest) return;
    if (mode === "forward" && latest.attachments.length > 0) setForwardAsking(latest.id);
    else onCompose(replySeed(latest, mode), { inline: true });
  };

  // Reply, Reply all and Forward by their shortcuts (once the full message has loaded).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      // While the forward card is open, its buttons are what the keyboard is for.
      if (shortcutsDisabled || forwardAsk || !latest || isTypingTarget(event.target)) return;
      const press = shortcutOfPress(event, isMac);
      const mode = (["reply", "replyAll", "forward"] as const).find((candidate) => matchesShortcut(shortcuts[candidate], press));
      if (!mode) return;
      event.preventDefault();
      startCompose(mode);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
    // startCompose only reads what these already list, or what changes with them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accounts, details, forwardAsk, isMac, latest, onCompose, shortcuts, shortcutsDisabled]);

  // What the conversation holds, listed in the dropdown left of Reply.
  // Listed once the whole conversation is here, so the list does not grow while older messages arrive.
  const artifacts = useMemo(() => (finished ? collectArtifacts(details) : null), [finished, details]);
  const expecting = {
    attachments: !error && mailMessages.some((message) => message.hasAttachments),
    invitations: !error && mailMessages.some((message) => message.signal === "invitation"),
  };
  const { emailWidth } = useAppearance();

  const openAttachment = async (attachment: ThreadAttachment) => {
    try {
      await api.mail.openAttachment(attachment.messageId, attachment.id);
    } catch (failure) {
      toast.error(`Couldn't open ${attachment.filename}`, { description: failure instanceof Error ? failure.message : String(failure) });
    }
  };
  const saveAttachment = async (attachment: ThreadAttachment) => {
    try {
      await api.mail.saveAttachment(attachment.messageId, attachment.id, attachment.filename);
    } catch (failure) {
      toast.error(`Couldn't save ${attachment.filename}`, { description: failure instanceof Error ? failure.message : String(failure) });
    }
  };
  const openLink = (url: string) => {
    void api.system.openExternal(url).catch(() => undefined); // expected: recorded by the main process
  };
  const respond = async (entry: ThreadInvitation, response: InvitationResponse) => {
    try {
      await api.mail.respondToInvitation(entry.messageId, response);
      setLoaded((known) => new Map(withAnswer([...known.values()], entry.invitation.uid, response).map((message) => [message.id, message])));
      toast.success({ accepted: "You accepted the invitation", tentative: "You answered maybe", declined: "You declined the invitation" }[response]);
    } catch (failure) {
      const description = failure instanceof Error ? failure.message : String(failure);
      const ref = parseMessageId(entry.messageId);
      if (description === CALENDAR_ACCESS_REQUIRED && ref) {
        toast.error("Calendar access required", {
          description,
          action: {
            label: "Allow access",
            onClick: async () => {
              try {
                await api.accounts.reconnect(ref.accountId, true);
                toast.success("Calendar access enabled. Choose your answer again to send it.");
              } catch (error) {
                toast.error(error instanceof Error ? error.message : String(error));
              }
            },
          },
        });
        return;
      }
      toast.error("Couldn't send your answer", { description });
    }
  };

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <header
        className={cn(
          "flex shrink-0 items-center justify-between [container-type:inline-size]",
          embedded
            ? "h-12 px-3"
            : "electron-window-drag h-16 items-end px-6 pb-3 pt-3",
        )}
      >
        <div className="flex items-center gap-1">
          {!embedded && (
            <>
              <ToolbarButton label="Back" hint="Esc" onClick={onBack}>
                <ArrowLeft className="size-[18px]" />
              </ToolbarButton>
              <span className="groove-v mx-1.5 h-5" />
            </>
          )}
          {actions.map(({ action, label, icon: Icon, hint }) => (
            <Fragment key={action}>
              {action === categoryMenuBefore && snoozeMenu}
              {/* The category and priority menus close the everyday buttons; a divider sets the moves to a folder apart. */}
              {action === categoryMenuBefore && categories && onMoveToCategory && (
                <CategoryMenuButton
                  categories={categories}
                  currentId={thread.categoryId}
                  onMove={onMoveToCategory}
                  onEdit={onEditCategories}
                />
              )}
              {action === categoryMenuBefore && priorityShown && <PriorityMenuButton thread={thread} own={ownAddresses} />}
              {action === categoryMenuBefore && toolMenus}
              {action === categoryMenuBefore && <span className="groove-v mx-1.5 h-5" />}
              <ToolbarButton
                label={label}
                hint={hint}
                onClick={() => onAction(action)}
                confirm={action === "deleteForever" ? DELETE_FOREVER_CONFIRM : undefined}
              >
                <Icon className="size-[18px]" />
              </ToolbarButton>
            </Fragment>
          ))}
          {onOpenThread && (
            <ToolbarButton label="Open thread" onClick={onOpenThread}>
              <MessagesSquare className="size-[18px]" />
            </ToolbarButton>
          )}
          {categoryMenuBefore === null && snoozeMenu}
          {categories && onMoveToCategory && categoryMenuBefore === null && (
            <CategoryMenuButton
              categories={categories}
              currentId={thread.categoryId}
              onMove={onMoveToCategory}
              onEdit={onEditCategories}
            />
          )}
          {categoryMenuBefore === null && priorityShown && <PriorityMenuButton thread={thread} own={ownAddresses} />}
          {categoryMenuBefore === null && toolMenus}
          <FolderBadge folder={folder} />
        </div>
        <div className="flex items-center gap-1">
          <ThreadCard
            artifacts={artifacts}
            expecting={expecting}
            onOpenAttachment={openAttachment}
            onSaveAttachment={saveAttachment}
            onOpenLink={openLink}
            onRespond={respond}
          />
          <ToolbarButton label="Reply" hint={shortcutHint(shortcuts.reply)} onClick={() => startCompose("reply")}>
            <Reply className="size-[18px]" />
          </ToolbarButton>
          <ToolbarButton label="Reply all" hint={shortcutHint(shortcuts.replyAll)} onClick={() => startCompose("replyAll")}>
            <ReplyAll className="size-[18px]" />
          </ToolbarButton>
          <ForwardCard
            message={forwardAsk}
            onDismiss={() => setForwardAsking(null)}
            onForward={(files) => {
              setForwardAsking(null);
              if (forwardAsk) onCompose(withForwardFiles(replySeed(forwardAsk, "forward"), files), { inline: true });
            }}
          >
            <ToolbarButton label="Forward" hint={shortcutHint(shortcuts.forward)} onClick={() => startCompose("forward")}>
              <Forward className="size-[18px]" />
            </ToolbarButton>
          </ForwardCard>
        </div>
      </header>

      {snooze && snoozing && canSnooze(folder) && <SnoozeBar snooze={snooze} className={embedded ? "mx-4 mb-1 mt-1" : "mx-6 mb-1"} {...snoozing} />}

      {/* Floats over the conversation, so opening it does not move the page. */}
      {findOpen && (
        <FindBar
          inputRef={findInput}
          query={findQuery}
          onQueryChange={setFindQuery}
          count={findCount}
          index={findIndex}
          onStep={step}
          onClose={closeFind}
          className={cn("absolute right-6 z-20", embedded ? "top-12" : "top-[4.25rem]")}
        />
      )}

      <div ref={scrollRef} className={cn("min-h-0 flex-1 overflow-y-auto pb-[45vh]", embedded ? "px-6 pt-4" : "px-8 pt-6")}>
        <div
          className={cn(
            "gap-8",
            embedded
              ? "mx-auto flex max-w-3xl flex-col"
              : "mx-auto flex max-w-[var(--reading-width)] items-start",
          )}
          style={{ "--reading-width": `${EMAIL_WIDTH_REM[emailWidth]}rem` } as CSSProperties}
        >
          <div className="min-w-0 flex-1">
            <h1 className="mb-1 text-2xl font-semibold leading-tight">
              {normalizeSubject(thread.latest.subject)}
            </h1>
            <p className="mb-6 text-sm text-muted-foreground">
              {mailMessages.length === 0 ? "Draft" : `${thread.count + notListed} ${thread.count + notListed === 1 ? "message" : "messages"}`}
              {accounts.length > 1 && owner ? ` · ${accountLabel(owner)}` : ""}
            </p>

            {error && (
              <div className="corner-squircle flex items-center gap-3 rounded-lg bg-destructive/10 p-3 text-sm">
                <span className="min-w-0 flex-1">Could not load this conversation: {error}</span>
                <Button size="sm" variant="outline" onClick={() => setAttempt((count) => count + 1)}>
                  Try again
                </Button>
              </div>
            )}

            <div ref={listRef} className="space-y-3" aria-busy={!finished && !error}>
              {foldedCount > 0 && (
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center justify-center gap-2 py-1 text-sm text-muted-foreground hover:text-foreground"
                  onClick={() => setShowEarlier(true)}
                >
                  <ChevronDown className="size-4" />
                  Show {foldedCount} earlier {foldedCount === 1 ? "message" : "messages"}
                </button>
              )}
              {mailMessages.map((summary, index) => {
                if (index < foldedCount || awaited.has(summary.id)) return null;
                // The header comes from the list, so it is there at once; the body and the cc line arrive with the download.
                const message = loaded.get(summary.id);
                const header = message ?? summary;
                const copied = message?.cc ?? [];
                const open = expanded.has(summary.id);
                const files = message?.attachments.map((attachment) => ({ ...attachment, messageId: message.id, from: message.from, date: message.date }));
                return (
                  <article
                    key={summary.id}
                    data-opened-draft={summary.id === openedDraftId || undefined}
                    className={cn(
                      "corner-squircle rounded-2xl",
                      // In the split view the pane is itself a plate, so the messages sit one level higher.
                      embedded
                        ? open ? "plate-2" : "shadow-raise-3 hover:plate-2 hover:shadow-raise-2"
                        : open ? "plate-1" : "shadow-raise-3 hover:plate-1 hover:shadow-raise-1",
                    )}
                  >
                    {/* A div, not a button: the names and addresses inside it open their own cards. */}
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={open}
                      className="flex w-full cursor-pointer items-center gap-3 p-4 text-left"
                      onClick={() => toggle(summary.id)}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                        event.preventDefault();
                        toggle(summary.id);
                      }}
                    >
                      {(() => {
                        const own = accountByAddress.get(header.from.email.toLowerCase());
                        return own ? (
                          <AccountMark account={own} size={36} />
                        ) : (
                          <SenderAvatar contact={header.from} size={36} logo={logoRequestFor(header)} />
                        );
                      })()}
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline gap-2">
                          {card(header.from, contactLabel(header.from), logoRequestFor(header), "min-w-0 truncate font-semibold")}
                          {isBlockedAddress(blockList, header.from.email) && (
                            <span title="Blocked" className="flex shrink-0 self-center">
                              <ShieldBan aria-label="Blocked" className="size-3.5 text-destructive" />
                            </span>
                          )}
                          {card(header.from, header.from.email, logoRequestFor(header), "min-w-0 truncate text-xs text-muted-foreground")}
                        </div>
                        <div className="flex flex-wrap items-baseline gap-x-1 text-xs text-muted-foreground">
                          <span>to</span>
                          {header.to.length === 0 && <span>me</span>}
                          {recipients(header.to)}
                          {copied.length > 0 && <span>, cc</span>}
                          {recipients(copied)}
                        </div>
                      </div>
                      {/* Open, the message lists its files under its text; the dropdown is for a folded one. */}
                      {!open && (files ? files.length > 0 : summary.hasAttachments) && (
                        <MessageAttachments attachments={files ?? null} onOpenAttachment={openAttachment} onSaveAttachment={saveAttachment} />
                      )}
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {formatFullDate(header.date)}
                      </span>
                    </div>

                    {gone.has(summary.id) ? (
                      <p role="status" className="px-4 pb-4 text-sm text-muted-foreground">
                        This message was moved or deleted in another app.
                      </p>
                    ) : open &&
                      (message ? (
                        <div className="space-y-4 px-4 pb-4">
                          <MessageBody message={message} quotes={{ shown: quotesShown.has(message.id), onToggle: () => toggleQuotes(message.id) }} />
                          <MessageAttachmentList attachments={files ?? []} onOpenAttachment={openAttachment} onSaveAttachment={saveAttachment} />
                        </div>
                      ) : (
                        !finished && !error && <BodySkeleton />
                      ))}
                  </article>
                );
              })}
              {pending.map(({ reply }) => (
                <OutgoingCard
                  key={reply.id}
                  ref={lastOutgoing}
                  reply={reply}
                  account={accountByAddress.get(reply.from.email.toLowerCase())}
                  embedded={embedded}
                />
              ))}
              {/* A draft written for this conversation closes it, as the next thing to say. */}
              {draftsHere.filter((draft) => !inlineDraftIds?.has(draft.id) && !pending.some(({ reply }) => reply.id === draft.id)).map((draft) => (
                <DraftCard
                  key={draft.id}
                  draft={draft}
                  open={openedDraftId !== undefined && draft.id === draftIdOf(openedDraftId)}
                  embedded={embedded}
                  onContinue={() => onCompose(seedFromDraft(draft), { inline: true })}
                />
              ))}
            </div>
            {/* Where a reply is written: the composer's own panel is moved in here, as one more card of the conversation. */}
            <div ref={registerSlot} className="scroll-mt-4 empty:hidden mt-3" data-inline-composer />
            {!finished && !error && <LoadingNote slow={slow} />}
          </div>
        </div>
      </div>
    </div>
  );
}
