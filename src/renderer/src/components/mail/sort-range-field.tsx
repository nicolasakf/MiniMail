import { useState } from "react";

import { format, startOfMonth, startOfToday, startOfWeek, startOfYear, parseISO, isValid } from "date-fns";

import { DEFAULT_SORT_COUNT, reachesBack, type SortRange } from "@shared/sort-range";

import { DatePicker } from "@/components/ui/date-picker";
import { useOfflineSettings } from "@/hooks/use-offline-settings";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** The value the calendar holds: a local calendar day. */
const DAY = "yyyy-MM-dd";

const PRESETS: { label: string; start: () => Date }[] = [
  { label: "This week", start: () => startOfWeek(startOfToday()) },
  { label: "This month", start: () => startOfMonth(startOfToday()) },
  { label: "This year", start: () => startOfYear(startOfToday()) },
];

type Kind = SortRange["kind"];

/**
 * The choice of how far back to sort, with what was typed kept while another kind is picked.
 * `range` is null while the number or the day cannot be used.
 */
export function useSortRangeChoice() {
  const [kind, setKind] = useState<Kind>("recent");
  const [count, setCount] = useState(String(DEFAULT_SORT_COUNT));
  const [day, setDay] = useState(() => format(PRESETS[1]!.start(), DAY));

  const number = Number(count);
  const date = parseISO(day);
  const range: SortRange | null =
    kind === "all"
      ? { kind }
      : kind === "recent"
        ? Number.isSafeInteger(number) && number >= 1
          ? { kind, count: number }
          : null
        : isValid(date) && day <= format(startOfToday(), DAY)
          ? { kind, since: date.toISOString() }
          : null;

  return { kind, setKind, count, setCount, day, setDay, range, reset: () => setKind("recent") };
}

/** "How far back": the last messages of each folder (500 unless changed), since a date, or all mail. */
export function SortRangeField({
  id,
  choice,
  container,
  inline = false,
}: {
  id: string;
  choice: ReturnType<typeof useSortRangeChoice>;
  /** Inside a dialog the overlays have to live in it. */
  container?: HTMLElement;
  /** On one row, where there is width to spare and little height. */
  inline?: boolean;
}) {
  const { settings } = useOfflineSettings();
  /** A sort that reaches past the newest mail covers what is stored, which is all there is while older mail is not downloaded. */
  const reachesStored = settings !== null && !settings.downloadOlder && choice.range !== null && reachesBack(choice.range);
  return (
    <div className={cn(inline ? "flex flex-wrap items-center gap-x-3 gap-y-1.5" : "space-y-1.5")}>
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        How far back
      </label>
      <Select value={choice.kind} onValueChange={(value) => choice.setKind(value as Kind)}>
        <SelectTrigger id={id} className={cn("h-8", inline && "w-56")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent container={container}>
          <SelectItem value="recent">Last messages per folder</SelectItem>
          <SelectItem value="since">Since a date</SelectItem>
          <SelectItem value="all">All mail</SelectItem>
        </SelectContent>
      </Select>
      {choice.kind === "recent" && (
        <Input
          type="number"
          inputMode="numeric"
          min={1}
          step={100}
          aria-label="Messages per folder"
          aria-invalid={choice.range === null}
          className={cn("h-8", inline ? "w-24" : "w-full")}
          value={choice.count}
          onChange={(event) => choice.setCount(event.target.value)}
        />
      )}
      {choice.kind === "since" && (
        <DatePicker
          aria-label="Sort mail since"
          className={cn("h-8", inline && "w-44")}
          value={choice.day}
          onChange={choice.setDay}
          max={format(startOfToday(), DAY)}
          presets={PRESETS.map((preset) => ({ label: preset.label, value: format(preset.start(), DAY) }))}
        />
      )}
      {reachesStored && (
        <p className={cn("text-xs text-muted-foreground", inline && "basis-full")}>
          Older mail is not downloaded, so only the mail already on this computer is sorted.
        </p>
      )}
    </div>
  );
}
