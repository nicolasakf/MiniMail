import { useRef, useState } from "react";

import { AlarmClock, ChevronDown, X } from "lucide-react";

import { shortcutHint } from "@shared/shortcuts";
import { snoozeState, type Snooze } from "@shared/snooze";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ShortcutHint } from "@/components/ui/keyboard-shortcut-badge";
import { CHIP_KEY, FLAT_KEY, PLATE_SPLIT_HALF, PLATE_SPLIT_KEY } from "@/components/ui/keys";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { NO_REPLY_LABEL, SNOOZE_LABEL, STOP_SNOOZE_LABEL, snoozeChoices, snoozeTimeLabel, tomorrowMorning, type SnoozeHandlers } from "@/lib/snooze-times";
import { cn } from "@/lib/utils";

import { Tip } from "./composer-ui";
import { MomentPicker } from "./moment-picker";

export interface Point {
  x: number;
  y: number;
}

/** What a snooze button or bar does: `onPick` opens the calendar at a point of the window. */
export interface SnoozeActions {
  onSnooze: (until: number) => void;
  onPick: (at: Point) => void;
  onStop: () => void;
}

/** Marks the toolbar's button, so the shortcut can open the same choices beside it. */
export const SNOOZE_ANCHOR = "data-snooze-anchor";

/** The content of a snooze dropdown, worked out when it opens. */
function SnoozeItems(handlers: SnoozeHandlers) {
  return snoozeChoices(handlers).map((choice) => (
    <div key={choice.id}>
      {choice.separatorBefore && <DropdownMenuSeparator />}
      <DropdownMenuItem className="gap-2" onSelect={choice.run}>
        <choice.icon />
        <span>{choice.label}</span>
        {choice.hint && <span className="ml-auto pl-6 text-xs text-muted-foreground">{choice.hint}</span>}
      </DropdownMenuItem>
    </div>
  ));
}

/** The place of the calendar: under the button that opened the menu. */
const below = (element: HTMLElement | null): Point => {
  const box = element?.getBoundingClientRect();
  return { x: box?.left ?? window.innerWidth / 2, y: box?.bottom ?? 80 };
};

/** The Snooze dropdown of the email view's toolbar and of the bulk bar. */
export function SnoozeMenuButton({ snoozed, placement = "toolbar", onSnooze, onPick, onStop }: SnoozeActions & {
  /** It is put away right now (or one of the selection is): the button is lit and the menu offers to end it. */
  snoozed: boolean;
  /** "bar" is the bulk action bar's: opens upward, sized like its icon buttons. */
  placement?: "toolbar" | "bar";
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  /** The calendar opens once the menu has closed, so the focus can go to it. */
  const picking = useRef(false);
  const hint = shortcutHint(useShortcuts().snooze);
  const inBar = placement === "bar";
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip open={open ? false : undefined}>
        <TooltipTrigger asChild>
        <DropdownMenuTrigger asChild>
          <button
            ref={trigger}
            type="button"
            aria-label={SNOOZE_LABEL}
            {...{ [SNOOZE_ANCHOR]: "" }}
            className={cn(
              "corner-squircle electron-no-drag flex items-center gap-0.5",
              snoozed ? "key-on text-sidebar-primary outline-none" : FLAT_KEY,
              inBar ? "h-8 rounded-[10px] px-1.5" : "h-9 rounded-xl pl-2 pr-1.5",
              !snoozed && !inBar && "text-foreground",
            )}
          >
            <AlarmClock className={inBar ? "size-4" : "size-[18px]"} />
            <ChevronDown className="size-3.5" />
          </button>
        </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={inBar ? "top" : "bottom"}>
          {SNOOZE_LABEL}
          {hint ? <ShortcutHint hint={hint} /> : null}
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align={inBar ? "center" : "start"}
        side={inBar ? "top" : "bottom"}
        className="min-w-60"
        onCloseAutoFocus={(event) => {
          if (!picking.current) return;
          picking.current = false;
          event.preventDefault();
          onPick(below(trigger.current));
        }}
      >
        <SnoozeItems onSnooze={onSnooze} onPick={() => { picking.current = true; }} onStop={snoozed ? onStop : undefined} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The slim bar at the top of a snoozed conversation. Once it came back, tomorrow morning is one click and the other times are
 * behind the arrow; while it is put away the time can be changed. The × is done with it.
 */
export function SnoozeBar({ snooze, className, onSnooze, onPick, onStop }: SnoozeActions & { snooze: Snooze; className?: string }) {
  const arrow = useRef<HTMLButtonElement>(null);
  const picking = useRef(false);
  const waiting = snoozeState(snooze) === "waiting";
  const tomorrow = tomorrowMorning();
  const dismiss = waiting ? STOP_SNOOZE_LABEL : "Dismiss";
  return (
    <div role="status" className={cn("corner-squircle plate-2 flex min-h-11 items-center gap-2.5 rounded-2xl py-1.5 pl-3.5 pr-2 text-[13px]", className)}>
      <AlarmClock aria-hidden className="size-4 shrink-0 text-sidebar-primary" />
      <span className="min-w-0 flex-1 truncate">
        Snoozed until {snoozeTimeLabel(snooze.until)}
        {!waiting && snooze.awaiting && <span className="text-muted-foreground"> · {NO_REPLY_LABEL}</span>}
      </span>
      <div className={cn(PLATE_SPLIT_KEY, "h-8")}>
        {!waiting && (
          <>
            <Tip tip={`Snooze until ${snoozeTimeLabel(tomorrow)}`} side="bottom">
              <button type="button" className={cn("px-3 text-[13px] font-medium", PLATE_SPLIT_HALF)} onClick={() => onSnooze(tomorrow)}>
                Tomorrow morning
              </button>
            </Tip>
            <span aria-hidden className="groove-v my-1.5" />
          </>
        )}
        <DropdownMenu>
          <Tip tip="Snooze until…" side="bottom">
            <DropdownMenuTrigger asChild>
              <button
                ref={arrow}
                type="button"
                aria-label={waiting ? "Change the time" : "Other times"}
                className={cn(waiting ? "flex items-center gap-1 pl-3 pr-2 text-[13px] font-medium" : "grid w-7 place-items-center", PLATE_SPLIT_HALF)}
              >
                {waiting && "Change"}
                <ChevronDown className="size-4" />
              </button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent
            align="end"
            className="min-w-60"
            onCloseAutoFocus={(event) => {
              if (!picking.current) return;
              picking.current = false;
              event.preventDefault();
              onPick(below(arrow.current));
            }}
          >
            <SnoozeItems onSnooze={onSnooze} onPick={() => { picking.current = true; }} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <Tip tip={dismiss} side="bottom">
        <button type="button" aria-label={dismiss} className={cn("p-1 text-muted-foreground hover:text-foreground", CHIP_KEY)} onClick={onStop}>
          <X className="size-4" />
        </button>
      </Tip>
    </div>
  );
}

/** The calendar behind "Pick date & time…", at the point the command was given. */
export function SnoozePicker({ at, value, onSet, onClose }: { at: Point; value: number | undefined; onSet: (until: number) => void; onClose: () => void }) {
  return (
    <Popover open onOpenChange={(open) => !open && onClose()}>
      <PopoverTrigger asChild>
        <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: at.x, top: at.y }} />
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="bottom"
        collisionPadding={12}
        className="w-auto p-4"
        aria-label="Snooze until"
        // A key meant for the calendar never reaches the shortcuts of the mail behind it.
        onKeyDown={(event) => event.stopPropagation()}
      >
        <MomentPicker value={value} label="Snooze until" onSet={onSet} onCancel={onClose} />
      </PopoverContent>
    </Popover>
  );
}
