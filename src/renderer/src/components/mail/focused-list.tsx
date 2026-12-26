import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useVirtualizer } from "@tanstack/react-virtual";
import { createPortal } from "react-dom";
import { AlarmClock, ChevronDown } from "lucide-react";

import type { GroupKind, ListItem } from "@shared/focus-list";
import { conversationFolder, type Thread } from "@shared/threads";
import type { Account, MailAction, MailFolder } from "@shared/types";

import { effectiveCategoryLayout, useAppearance } from "@/lib/appearance";
import {
  blockIndexByKey,
  blockKey,
  listBlocks,
  type ListBlock,
} from "@/lib/list-blocks";
import { floatAt, useDragSelect, type DragFiling } from "@/hooks/use-drag-select";
import { cn } from "@/lib/utils";

import { CategoryDock } from "./category-dock";
import { DragCard } from "./drag-card";
import { MinimizedIcons } from "./minimized-icons";
import { GroupCard, GroupRow } from "./group-row";
import { ThreadRow, type SelectModifiers } from "./thread-row";

// Category cards: one row, always. Each card flexes between CARD_MIN and CARD_MAX; when even the
// minimum no longer fits, the row scrolls sideways instead of wrapping.
const CARD_MIN = 180;
const CARD_MAX = 280;

interface FocusedListProps {
  items: readonly ListItem[];
  folder: MailFolder;
  /** The list mixes folders: each row marks its own folder (see `ThreadRow`). */
  showFolder?: boolean;
  accounts: readonly Account[];
  selectedKey: string | null;
  checked: ReadonlySet<string>;
  onSelect: (key: string, modifiers?: SelectModifiers) => void;
  /** Press on a row and drag over others: selects from the row pressed (`fromKey`) to the one under the pointer. */
  onDragSelect: (fromKey: string, toKey: string) => void;
  /** Lets rows, and the senders on a category, be dragged onto another category. */
  filing?: DragFiling;
  onOpenThread: (thread: Thread) => void;
  onOpenGroup: (kind: GroupKind) => void;
  /** Click on a sender chip in a group row: opens that conversation directly. */
  onOpenThreadById: (threadId: string) => void;
  onToggleGroupRead: (kind: GroupKind, unread: boolean) => void;
  onThreadAction: (action: MailAction, thread: Thread) => void;
  /** Asks to unsubscribe from a conversation's list (the hover button); see `ThreadRow`. */
  onThreadUnsubscribe?: (thread: Thread, point: { x: number; y: number }) => void;
  /** Opens the snooze choices of a conversation (the hover button); see `ThreadRow`. */
  onThreadSnooze?: (thread: Thread, point: { x: number; y: number }) => void;
  /** Right-click on a row: selects it and opens its menu at the pointer. */
  onItemMenu: (key: string, x: number, y: number) => void;
  /** Click on a collapsible heading (Pinned): hides or shows what is under it. */
  onToggleSection: (key: string) => void;
  /** Categories the user minimized: stacked at the right edge instead of listed. */
  minimized?: readonly Extract<ListItem, { type: "group" }>[];
  /**
   * Older mail is stored and not yet listed: scrolling to the end reads the next page of it. With `fill`, pages are
   * also read until the rows reach the bottom of the window (not for a filtered list, which may be short for good).
   */
  older?: { loading: boolean; onLoad: () => void; fill?: boolean };
  /** Told which messages on screen were saved from headers alone, to fetch their preview. */
  onPartialRows?: (ids: readonly string[]) => void;
}

/**
 * Below this list width (px) a conversation no longer fits on one line: the subject and the
 * subject moves under the sender's name and the preview is left out. It matters in the split view, where the list can be dragged narrow.
 */
export const COMPACT_BELOW = 460;

/** How close to the end of the list (px) a scroll reads the next page of older mail. */
const LOAD_AHEAD = 1200;

/** Guesses before a block is measured (px); the real height replaces each one once it is on screen. */
const ESTIMATE = { section: 32, thread: 40, group: 57, run: 160 } as const;
/** Compact rows are two lines: the sender, then the subject. */
const COMPACT_THREAD = 64;

/** Blocks drawn above and below the viewport, so fast scrolling and arrowing never show a blank. */
const OVERSCAN = 12;

/**
 * Scrollable list of date sections, conversation rows and group rows. Only the rows in (or near)
 * the viewport are in the DOM: a mailbox can hold tens of thousands of conversations.
 */
export function FocusedList({
  items,
  folder,
  showFolder = false,
  accounts,
  selectedKey,
  checked,
  onSelect,
  onDragSelect,
  filing,
  onOpenThread,
  onOpenGroup,
  onOpenThreadById,
  onToggleGroupRead,
  onThreadAction,
  onThreadUnsubscribe,
  onThreadSnooze,
  onItemMenu,
  onToggleSection,
  minimized = [],
  older,
  onPartialRows,
}: FocusedListProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const traceRef = useRef<HTMLDivElement>(null);
  const ghostRef = useRef<HTMLDivElement>(null);
  const { onPointerDown: onDragPointerDown, carry, pointer } = useDragSelect(containerRef, traceRef, ghostRef, onDragSelect, filing);
  /** The category a drag is over: it looks selected while it would take the drop. */
  const dropKind = carry?.over ?? null;
  const iconKey = dropKind === null ? selectedKey : `group:${dropKind}`;
  const showAccountDot = accounts.length > 1;
  const appearance = useAppearance();
  const vertical = effectiveCategoryLayout(appearance) === "vertical";
  // Whether the list is narrower than `COMPACT_BELOW`; its rows then use their stacked layout.
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const update = (width: number) => setCompact(width < COMPACT_BELOW);
    update(element.clientWidth);
    const observer = new ResizeObserver(([entry]) => update(entry.contentRect.width));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const highlighted = (item: ListItem | undefined) =>
    item?.type === "thread" &&
    (selectedKey === item.key || checked.has(item.thread.id));

  // A run of categories is one grid (vertical layout), so it is one block of the virtual list.
  const blocks = useMemo(() => listBlocks(items, vertical), [items, vertical]);
  const blockOfKey = useMemo(
    () => blockIndexByKey(items, blocks),
    [items, blocks],
  );

  const virtualizer = useVirtualizer({
    count: blocks.length,
    getScrollElement: () => containerRef.current,
    estimateSize: (position) => {
      const block = blocks[position];
      if (block.type === "run") return ESTIMATE.run;
      const type = items[block.index].type;
      if (type === "thread" && compact) return COMPACT_THREAD;
      return ESTIMATE[type];
    },
    getItemKey: (position) => blockKey(items, blocks[position]),
    overscan: OVERSCAN,
  });

  // Rows change height when the layout switches; drop the heights measured for the other one.
  useEffect(() => {
    virtualizer.measure();
  }, [compact, virtualizer]);

  // Keep the keyboard selection visible while arrowing through a long list. The row may not be
  // mounted (it is off screen), so scroll by position rather than by element.
  const blockOfKeyRef = useRef(blockOfKey);
  blockOfKeyRef.current = blockOfKey;
  useEffect(() => {
    if (!selectedKey) return;
    const position = blockOfKeyRef.current.get(selectedKey);
    if (position !== undefined)
      virtualizer.scrollToIndex(position, { align: "auto" });
  }, [selectedKey, virtualizer]);

  // Older mail is read on a scroll or a wheel turn near the end (a list with nothing to scroll has only the wheel).
  const loadIfNearEnd = () => {
    const element = containerRef.current;
    if (!older || older.loading || !element) return;
    if (element.scrollHeight - element.scrollTop - element.clientHeight < LOAD_AHEAD) older.onLoad();
  };

  // A list that does not reach the bottom of the window reads on by itself, so there is no blank space under it.
  // Only for the plain list: a sender with two conversations is short for good and must not pull in the mailbox.
  const fillRef = useRef(() => {});
  fillRef.current = () => {
    const element = containerRef.current;
    if (!older?.fill || older.loading || !element) return;
    if (element.scrollHeight <= element.clientHeight) older.onLoad();
  };
  // After every render (rows measured, a page arrived) and when the window is resized (full screen).
  useEffect(() => fillRef.current());
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const watch = new ResizeObserver(() => fillRef.current());
    watch.observe(element);
    return () => watch.disconnect();
  }, []);

  const virtualRows = virtualizer.getVirtualItems();
  const partial = onPartialRows
    ? virtualRows.flatMap(({ index }) => {
        const block = blocks[index];
        const item = block.type === "item" ? items[block.index] : undefined;
        return item?.type === "thread" && item.thread.latest.partial ? [item.thread.latest.id] : [];
      })
    : [];
  const partialKey = partial.join("\n");
  useEffect(() => {
    if (partialKey !== "") onPartialRows?.(partialKey.split("\n"));
  }, [partialKey, onPartialRows]);

  const renderBlock = (block: ListBlock): ReactNode => {
    if (block.type === "run") {
      const run = items.slice(block.start, block.end) as Extract<
        ListItem,
        { type: "group" }
      >[];
      return (
        <div className="overflow-x-auto" data-card-run="">
          <div
            className="grid justify-start gap-3 px-4 pb-3 pt-2"
            style={{
              gridTemplateColumns: `repeat(${run.length}, minmax(${CARD_MIN}px, ${CARD_MAX}px))`,
            }}
          >
            {run.map((group) => (
              <GroupCard
                key={group.key}
                group={group}
                selected={selectedKey === group.key || dropKind === group.kind}
                onSelect={onSelect}
                onOpen={onOpenGroup}
                onOpenThread={onOpenThreadById}
                onToggleRead={onToggleGroupRead}
                onMenu={onItemMenu}
              />
            ))}
          </div>
        </div>
      );
    }
    const { index } = block;
    const item = items[index];
    switch (item.type) {
      case "section": {
        const { collapsible, docked } = item;
        const heading =
          "px-6 pb-1 pt-3 text-xs font-medium text-muted-foreground";
        // Back from snooze: in the highlight color, since it waits to be looked at.
        if (item.tone === "highlight") {
          return (
            <div className="flex items-center gap-1.5 px-6 pb-1 pt-3 text-xs font-semibold text-sidebar-primary">
              <AlarmClock aria-hidden className="size-3.5" />
              {item.label}
              {item.count !== undefined && <span className="font-normal">{item.count}</span>}
            </div>
          );
        }
        if (!collapsible) return <div className={heading}>{item.label}</div>;
        // The Minimized heading, folded: the minimized categories sit as icons right on the heading line.
        if (docked && collapsible.collapsed) {
          return (
            <div className="flex items-center gap-2 px-6 pb-1 pt-3">
              <button
                type="button"
                aria-expanded={false}
                onClick={() => onToggleSection(item.key)}
                className="flex shrink-0 items-center gap-1 text-left text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:text-foreground"
              >
                {item.label}
                <ChevronDown className="size-3.5 -rotate-90" />
              </button>
              <MinimizedIcons
                groups={docked}
                selectedKey={iconKey}
                onSelect={onSelect}
                onOpen={onOpenGroup}
                onMenu={onItemMenu}
              />
            </div>
          );
        }
        // Looks like the date headings; only the chevron (and the count while hidden) tell it folds.
        // The padding sits on a wrapper, so only the text and chevron are clickable, not the whole width.
        return (
          <div className={heading}>
            <button
              type="button"
              aria-expanded={!collapsible.collapsed}
              onClick={() => onToggleSection(item.key)}
              className="flex items-center gap-1 text-left outline-none transition-colors hover:text-foreground focus-visible:text-foreground"
            >
              {item.label}
              {collapsible.collapsed && (
                <span className="font-normal">{collapsible.count}</span>
              )}
              <ChevronDown
                className={cn(
                  "size-3.5 transition-transform",
                  collapsible.collapsed && "-rotate-90",
                )}
              />
            </button>
          </div>
        );
      }
      case "group":
        return (
          <GroupRow
            group={item}
            selected={selectedKey === item.key || dropKind === item.kind}
            className={
              items[index - 1]?.type === "group" ? "mt-[5px]" : undefined
            }
            onSelect={onSelect}
            onOpen={onOpenGroup}
            onOpenThread={onOpenThreadById}
            onToggleRead={onToggleGroupRead}
            onMenu={onItemMenu}
          />
        );
      case "thread":
        return (
          <ThreadRow
            rowKey={item.key}
            thread={item.thread}
            at={item.at}
            // A sent conversation in the Inbox list (its reminder came) names the people it was sent to.
            folder={folder === "inbox" && !showFolder && conversationFolder(item.thread) === "sent" ? "sent" : folder}
            accounts={accounts}
            selected={selectedKey === item.key}
            checked={checked.has(item.thread.id)}
            joinTop={highlighted(items[index - 1])}
            joinBottom={highlighted(items[index + 1])}
            showAccountDot={showAccountDot}
            showFolder={showFolder}
            compact={compact}
            onSelect={onSelect}
            onOpen={onOpenThread}
            onAction={onThreadAction}
            onUnsubscribe={onThreadUnsubscribe}
            onSnooze={onThreadSnooze}
            onMenu={onItemMenu}
          />
        );
    }
  };

  // A size container: the rows size their name column from the width of the list, not the window.
  return (
    <div className="flex min-h-0 flex-1">
      <div
        ref={containerRef}
        role="grid"
        onPointerDown={onDragPointerDown}
        onScroll={loadIfNearEnd}
        onWheel={(event) => {
          if (event.deltaY > 0) loadIfNearEnd();
        }}
        // A logo or photo would otherwise start the browser's own drag and take the pointer away.
        onDragStart={(event) => event.preventDefault()}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto pb-20 [container-type:inline-size]"
      >
        <div
          className="relative w-full"
          style={{ height: virtualizer.getTotalSize() }}
        >
          {virtualRows.map((virtual) => (
            // Absolutely placed: it is also a block formatting context, so a row's own margin counts in the height measured.
            <div
              key={virtual.key}
              ref={virtualizer.measureElement}
              data-index={virtual.index}
              role="presentation"
              className="absolute left-0 top-0 w-full"
              style={{ transform: `translateY(${virtual.start}px)` }}
            >
              {renderBlock(blocks[virtual.index])}
            </div>
          ))}
          {/* The rectangle drawn while dragging over rows; placed by `useDragSelect`. */}
          <div
            ref={traceRef}
            aria-hidden
            className="pointer-events-none absolute z-10 hidden rounded-sm border border-sidebar-primary/70 bg-sidebar-primary/10"
          />
        </div>
      </div>
      <CategoryDock
        groups={minimized}
        selectedKey={iconKey}
        onSelect={onSelect}
        onOpen={onOpenGroup}
        onMenu={onItemMenu}
      />
      {carry?.float &&
        createPortal(
          <div
            ref={ghostRef}
            aria-hidden
            className="pointer-events-none fixed left-0 top-0 z-50"
            style={{ transform: floatAt(pointer.current.x, pointer.current.y) }}
          >
            <DragCard dragged={carry.float} />
          </div>,
          document.body,
        )}
    </div>
  );
}
