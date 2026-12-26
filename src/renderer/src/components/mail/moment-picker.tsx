import { useId, useState } from "react";

import { CalendarClock } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { joinMoment, splitMoment } from "@/lib/send-later";
import { cn } from "@/lib/utils";

/** A calendar and a clock for a moment ahead: when a message goes out, or when a snoozed conversation comes back. */
export function MomentPicker({ value, label, className, onSet, onCancel }: {
  /** The moment chosen so far; an hour from now without one. */
  value: number | undefined;
  /** What the time is for ("Send at"). */
  label: string;
  className?: string;
  onSet: (time: number) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [initial] = useState(() => splitMoment(value !== undefined && value > Date.now() ? value : Date.now() + 60 * 60_000));
  const [day, setDay] = useState(initial.day);
  const [clock, setClock] = useState(initial.clock);
  const time = joinMoment(day, clock);
  const valid = time !== undefined && time > Date.now();
  const today = splitMoment(Date.now()).day;
  return (
    <div
      className={cn("flex w-fit flex-col items-stretch gap-3", className)}
      onKeyDown={(event) => {
        // Escape inside the month or year list only closes that list.
        if (event.key === "Escape" && !(event.target as HTMLElement).closest('[role="listbox"]')) {
          event.preventDefault();
          event.stopPropagation();
          onCancel();
        }
      }}
    >
      <Calendar value={day} onChange={setDay} min={today} />
      <span aria-hidden className="groove-h" />
      <div className="flex items-center gap-2">
        <label className="flex shrink-0 items-center gap-2 text-xs font-medium text-muted-foreground" htmlFor={id}>
          <CalendarClock className="size-4 shrink-0" />
          {label}
        </label>
        <input
          id={id}
          type="time"
          value={clock}
          onChange={(event) => setClock(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.metaKey || event.ctrlKey) return;
            event.preventDefault();
            if (valid) onSet(time);
          }}
          className="h-9 min-w-0 flex-1 rounded-xl bg-transparent px-3 text-sm shadow-raise-3 outline-none"
        />
        <Button type="button" disabled={!valid} onClick={() => time !== undefined && onSet(time)}
          className="h-9 rounded-xl bg-sidebar-primary px-4 text-sm text-sidebar-primary-foreground hover:bg-sidebar-primary/90">
          Set
        </Button>
        <Button type="button" variant="ghost" className="h-9 rounded-xl px-3 text-sm" onClick={onCancel}>Cancel</Button>
      </div>
      {!valid && <p className="text-xs text-muted-foreground">Pick a time in the future.</p>}
    </div>
  );
}
