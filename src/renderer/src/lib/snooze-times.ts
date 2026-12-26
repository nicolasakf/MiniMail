import { AlarmClockOff, CalendarClock, Clock3, type LucideIcon } from "lucide-react";

import { sendLaterOptions, sendTimeHint } from "@/lib/send-later";

/** Labels every place that offers snoozing shares: the toolbar, the bulk bar, the menus and the bar of a conversation. */
export const SNOOZE_LABEL = "Snooze";
export const STOP_SNOOZE_LABEL = "Stop snoozing";
export const PICK_TIME_LABEL = "Pick date & time…";
/** What a conversation the person wrote last is waiting for when its time comes. */
export const NO_REPLY_LABEL = "No reply yet";

export interface SnoozeChoice {
  id: string;
  label: string;
  icon: LucideIcon;
  /** The moment it stands for, as text, at the right edge. */
  hint?: string;
  separatorBefore?: boolean;
  run: () => void;
}

/** What a snooze menu does with the choice made. */
export interface SnoozeHandlers {
  onSnooze: (until: number) => void;
  onPick: () => void;
  /** Offered while a conversation is put away. */
  onStop?: () => void;
}

/** The choices of every snooze menu: the times of Send later, a picked one, and an end to it. Built when the menu opens, so "In one hour" is never stale. */
export function snoozeChoices({ onSnooze, onPick, onStop }: SnoozeHandlers, now: Date = new Date()): SnoozeChoice[] {
  return [
    ...sendLaterOptions(now).map((option): SnoozeChoice => ({
      id: `snooze:${option.id}`,
      label: option.label,
      icon: Clock3,
      hint: sendTimeHint(option.time, now),
      run: () => onSnooze(option.time),
    })),
    { id: "snooze:pick", label: PICK_TIME_LABEL, icon: CalendarClock, separatorBefore: true, run: onPick },
    ...(onStop ? [{ id: "snooze:stop", label: STOP_SNOOZE_LABEL, icon: AlarmClockOff, run: onStop }] : []),
  ];
}

/** 9:00 AM of the next day: the one-click choice of the bar in a snoozed conversation. */
export function tomorrowMorning(now: Date = new Date()): number {
  return sendLaterOptions(now).find((option) => option.id === "tomorrow")!.time;
}

const DAY_MS = 24 * 60 * 60_000;
const midnight = (date: Date): number => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();

/** "today, 9:00 AM", "tomorrow, 9:00 AM", "Friday, 9:00 AM", "Jan 4, 9:00 AM": a moment within a sentence. */
export function snoozeTimeLabel(time: number, now: Date = new Date()): string {
  const date = new Date(time);
  const clock = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const days = Math.round((midnight(date) - midnight(now)) / DAY_MS);
  if (days === 0) return `today, ${clock}`;
  if (days === 1) return `tomorrow, ${clock}`;
  if (days === -1) return `yesterday, ${clock}`;
  if (days > 1 && days < 7) return `${date.toLocaleDateString(undefined, { weekday: "long" })}, ${clock}`;
  const year = date.getFullYear() === now.getFullYear() ? {} : ({ year: "numeric" } as const);
  return `${date.toLocaleDateString(undefined, { month: "short", day: "numeric", ...year })}, ${clock}`;
}
