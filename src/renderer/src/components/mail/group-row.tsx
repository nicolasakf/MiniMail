import { memo } from "react";

import { BellOff, Check, ChevronRight, Mail, ShieldBan, Zap } from "lucide-react";

import { isBlockedAddress } from "@shared/blocklist";
import { isSenderMuted, settingsForAccount } from "@shared/notifications";
import {
  countText,
  type GroupDef,
  type GroupKind,
  type ListItem,
  type SenderChip,
} from "@shared/focus-list";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { FLAT_KEY_IN } from "@/components/ui/keys";
import { useNotificationSettings } from "@/hooks/use-notification-settings";
import { useBlockList } from "@/lib/blocklist";
import { folderStyle } from "@/lib/folder-style";
import { MUTED_ICON } from "@/lib/highlight";
import { usePriority } from "@/lib/priority";
import { cn } from "@/lib/utils";

import { CategoryIcon } from "./category-icon";
import { canShowCode, CodeChip } from "./code-chip";
import { ReadToggle } from "./read-toggle";
import { SenderAvatar } from "./sender-avatar";

type GroupItem = Extract<ListItem, { type: "group" }>;

/** Tint standing in for Spark's colored tiles: the category hue, or Orion's chart color without one. */
function groupStyle(group: GroupDef): { color: string; tint: string } {
  if (group.hue === null) {
    return { color: "hsl(var(--chart-3))", tint: "hsl(var(--chart-3) / 0.16)" };
  }
  return { color: `hsl(${group.hue} 70% 62%)`, tint: `hsl(${group.hue} 70% 55% / 0.16)` };
}

/** The round colored tile with a category's icon; `compact` is the smaller one on a vertical card, `small` the one on a slim row or the Minimized heading. */
export function GroupTile({
  group,
  compact = false,
  small = false,
}: {
  group: GroupDef;
  compact?: boolean;
  small?: boolean;
}) {
  const { color, tint } = groupStyle(group);
  return (
    <span
      className={cn(
        "flex shrink-0 items-center justify-center rounded-full",
        small ? "size-6" : compact ? "size-8" : "size-9",
      )}
      style={{ background: tint, color }}
    >
      <CategoryIcon icon={group.icon} className={small ? "size-3.5" : compact ? "size-4" : "size-[18px]"} />
    </span>
  );
}

/** "12 · 3": how many conversations a category holds and how many of them are unread. */
function GroupCount({ group }: { group: GroupItem }) {
  return (
    <>
      {countText(group.count, group.more)}
      {group.unreadCount > 0 && (
        <>
          {" · "}
          <span className="text-unread">{countText(group.unreadCount, group.more)}</span>
        </>
      )}
    </>
  );
}

/** Chips rendered per row; they sit on one clipped line, so the last one that half fits is cropped at the edge. */
const MAX_CHIPS = 24;

/** The small avatar on a sender chip: the company logo when there is one, else initials. */
function ChipAvatar({ chip }: { chip: SenderChip }) {
  return <SenderAvatar contact={{ name: chip.name, email: chip.email }} size={18} logo={chip.logo} />;
}

/**
 * The marks a sender chip carries, the same as on a conversation row: priority (the conversation itself),
 * muted, blocked, and Archive, Trash or Spam when its latest conversation is there.
 */
function ChipMarks({ chip }: { chip: SenderChip }) {
  const priority = usePriority().threads.includes(chip.threadId);
  const { settings } = useNotificationSettings();
  const muted =
    settings !== null &&
    (settings.mutedThreads.includes(chip.threadId) ||
      isSenderMuted(chip.email, settingsForAccount(settings, chip.accountId).mutedSenders));
  const blocked = isBlockedAddress(useBlockList(), chip.email);
  const folder = folderStyle(chip.folder);
  if (!priority && !muted && !blocked && !folder) return null;
  return (
    <>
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
      {folder && (
        <span title={`In ${folder.label}`} className="flex shrink-0">
          <folder.icon aria-label={`In ${folder.label}`} className={cn("size-3.5", folder.text)} />
        </span>
      )}
    </>
  );
}

interface GroupRowProps {
  group: GroupItem;
  selected: boolean;
  /** Opens the group's own list. */
  onOpen: (kind: GroupKind) => void;
  /** Opens one conversation straight from a sender chip, without opening the group's list. */
  onOpenThread: (threadId: string) => void;
  onSelect: (key: string) => void;
  /** Marks every conversation in the group read (when it has unread ones) or unread. */
  onToggleRead: (kind: GroupKind, unread: boolean) => void;
  /** Right-click: opens the row's menu at the pointer. */
  onMenu: (key: string, x: number, y: number) => void;
  className?: string;
}

/** A bucket (Notifications, Newsletters, ...) shown as one row of sender chips; click to open its list. */
export const GroupRow = memo(function GroupRow({
  group,
  selected,
  onOpen,
  onOpenThread,
  onSelect,
  onToggleRead,
  onMenu,
  className,
}: GroupRowProps) {
  if (group.slim) {
    return (
      <div
        role="row"
        data-row-key={group.key}
        data-drop-category={group.kind}
        aria-selected={selected}
        data-tinted={selected || undefined}
        className={cn(
          "group lift-host corner-squircle relative mx-2 flex h-9 select-none cursor-pointer items-center gap-2.5 rounded-xl px-3 text-[13px] transition-shadow",
          selected ? "bg-sidebar-primary/[0.12] dark:bg-sidebar-primary/25" : "hover:plate-1",
          className,
        )}
        onContextMenu={(event) => {
          event.preventDefault();
          onMenu(group.key, event.clientX, event.clientY);
        }}
        onClick={() => {
          onSelect(group.key);
          onOpen(group.kind);
        }}
      >
        <span className="-mx-1 flex size-6 shrink-0 items-center justify-center">
          <ReadToggle
            unread={group.hasUnread}
            noun={group.label.toLowerCase()}
            all
            onToggle={() => onToggleRead(group.kind, group.hasUnread)}
          />
        </span>
        <GroupTile group={group} small />
        <span className="min-w-0 flex-1 truncate font-medium">
          {group.label}
          <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
            <GroupCount group={group} />
          </span>
        </span>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
      </div>
    );
  }
  const shown = group.chips.slice(0, MAX_CHIPS);
  // A verification sender gets a small key button beside it that copies its code.
  const codeFor = (chip: SenderChip) => canShowCode(group.kind, chip.date);

  return (
    <div
      role="row"
      data-row-key={group.key}
      data-drop-category={group.kind}
      aria-selected={selected}
      data-tinted={selected || undefined}
      className={cn(
        "group lift-host corner-squircle relative mx-2 flex h-[52px] select-none cursor-pointer items-center gap-3 rounded-2xl px-3 text-sm transition-[box-shadow,background-color]",
        selected ? "grain bg-sidebar-primary/[0.12] shadow-raise-1 dark:bg-sidebar-primary/25" : "shadow-raise-3 hover:plate-1 hover:bg-[var(--face-hover-soft)] hover:shadow-raise-1",
        className,
      )}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(group.key, event.clientX, event.clientY);
      }}
      onClick={() => {
        onSelect(group.key);
        onOpen(group.kind);
      }}
    >
      <ReadToggle
        unread={group.hasUnread}
        noun={group.label.toLowerCase()}
        all
        onToggle={() => onToggleRead(group.kind, group.hasUnread)}
      />

      <GroupTile group={group} />

      <span className="w-[clamp(120px,20cqw,300px)] shrink-0 truncate font-semibold">
        {group.label}
        <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">
          <GroupCount group={group} />
        </span>
      </span>

      <div
        // Scrolls sideways (trackpad, or shift + wheel) to reach the senders that do not fit. The padding (cancelled by
        // the negative margin) leaves room inside the clip for the raised plate a hovered chip draws around itself.
        className="-mx-2 -my-2 flex h-11 min-w-0 flex-1 items-center gap-x-2.5 overflow-x-auto overflow-y-hidden p-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {shown.map((chip) => (
          <div
            key={chip.key}
            className="flex max-w-full shrink-0 items-center gap-0.5"
          >
            <button
              type="button"
              data-drag-sender={chip.key}
              data-drag-kind={group.kind}
              title={chip.count > 1 ? `Open the latest email from ${chip.name}` : `Open email from ${chip.name}`}
              className={cn("inline-flex h-7 max-w-full shrink-0 cursor-pointer items-center gap-1.5 rounded-[10px] px-1.5 outline-none", FLAT_KEY_IN)}
              onClick={(event) => {
                // Opens this email only; the row's own click would open the whole category.
                event.stopPropagation();
                onSelect(group.key);
                onOpenThread(chip.threadId);
              }}
              onContextMenu={(event) => event.stopPropagation()}
            >
              {chip.unread && <span className="size-1.5 rounded-full bg-unread" />}
              <ChipAvatar chip={chip} />
              <span className="truncate">{chip.name}</span>
              <ChipMarks chip={chip} />
            </button>
            {codeFor(chip) && (
              <CodeChip
                messageId={chip.messageId}
                date={chip.date}
                categoryId={group.kind}
                compact
              />
            )}
          </div>
        ))}
      </div>

      <ChevronRight className="ml-2 size-4 shrink-0 text-muted-foreground" />
    </div>
  );
});

/** Senders visible on a card before its list scrolls; the rest (up to `MAX_CHIPS`) are reached by scrolling. */
const CARD_SENDERS = 5;
/** One sender line on a card: `h-7`. */
const CARD_SENDER_HEIGHT_PX = 28;

interface GroupCardProps {
  group: GroupItem;
  selected: boolean;
  onOpen: (kind: GroupKind) => void;
  onOpenThread: (threadId: string) => void;
  onSelect: (key: string) => void;
  /** Marks every conversation in the category read (when it has unread ones) or unread. */
  onToggleRead: (kind: GroupKind, unread: boolean) => void;
  onMenu: (key: string, x: number, y: number) => void;
}

/**
 * The vertical layout of a category: icon, name and "count · unread" on top, its senders stacked
 * below. Clicking the card opens the category's list, clicking a sender opens that email.
 */
export const GroupCard = memo(function GroupCard({
  group,
  selected,
  onOpen,
  onOpenThread,
  onSelect,
  onToggleRead,
  onMenu,
}: GroupCardProps) {
  const shown = group.chips.slice(0, MAX_CHIPS);
  const readLabel = group.hasUnread ? "Mark all as read" : "Mark all as unread";

  return (
    <div
      role="row"
      data-row-key={group.key}
      data-drop-category={group.kind}
      aria-selected={selected}
      data-tinted={selected || undefined}
      className={cn(
        "group lift-host corner-squircle relative flex min-w-0 select-none cursor-pointer flex-col rounded-2xl pb-1.5 text-sm transition-[box-shadow,background-color]",
        selected ? "grain bg-sidebar-primary/[0.12] shadow-raise-1 dark:bg-sidebar-primary/25" : "shadow-raise-3 hover:plate-1 hover:bg-[var(--face-hover-soft)] hover:shadow-raise-1",
      )}
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(group.key, event.clientX, event.clientY);
      }}
      onClick={() => {
        onSelect(group.key);
        onOpen(group.kind);
      }}
    >
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={`${readLabel} (${group.label.toLowerCase()})`}
            className={cn("absolute right-2 top-2 flex size-7 items-center justify-center rounded-full opacity-0 outline-none focus-visible:opacity-100 group-hover:opacity-100", FLAT_KEY_IN, "text-muted-foreground hover:text-unread")}
            onClick={(event) => {
              event.stopPropagation();
              onToggleRead(group.kind, group.hasUnread);
            }}
            onContextMenu={(event) => event.stopPropagation()}
          >
            {group.hasUnread ? <Check className="size-4" /> : <Mail className="size-4" />}
          </button>
        </TooltipTrigger>
        <TooltipContent side="bottom">{readLabel}</TooltipContent>
      </Tooltip>

      <div className="flex items-center gap-2.5 py-2.5 pl-3 pr-11">
        <GroupTile group={group} compact />
        <div className="min-w-0">
          <div className="truncate font-semibold leading-tight">{group.label}</div>
          <div className="mt-px text-[11px] text-muted-foreground">
            <GroupCount group={group} />
          </div>
        </div>
      </div>

      <div
        // Scrolls down to the older senders; a long name is cut with "…" rather than scrolled sideways.
        className="flex flex-col overflow-y-auto overflow-x-hidden px-1.5"
        style={{ maxHeight: CARD_SENDERS * CARD_SENDER_HEIGHT_PX }}
      >
        {shown.map((chip) => (
          <div key={chip.key} className="flex items-center gap-1">
            <button
              type="button"
              data-drag-sender={chip.key}
              data-drag-kind={group.kind}
              title={chip.count > 1 ? `Open the latest email from ${chip.name}` : `Open email from ${chip.name}`}
              className={cn("flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-[10px] px-1.5 text-left outline-none", FLAT_KEY_IN)}
              onClick={(event) => {
                // Opens this email only; the card's own click would open the whole category.
                event.stopPropagation();
                onSelect(group.key);
                onOpenThread(chip.threadId);
              }}
              onContextMenu={(event) => event.stopPropagation()}
            >
              <ChipAvatar chip={chip} />
              <span className="min-w-0 truncate">{chip.name}</span>
              <ChipMarks chip={chip} />
              <span className="flex-1" />
              {chip.unread && <span className="size-1.5 shrink-0 rounded-full bg-unread" />}
            </button>
            {canShowCode(group.kind, chip.date) && (
              <CodeChip messageId={chip.messageId} date={chip.date} categoryId={group.kind} />
            )}
          </div>
        ))}
      </div>
    </div>
  );
});
