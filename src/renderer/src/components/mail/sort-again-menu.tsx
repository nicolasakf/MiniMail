import { useEffect, useRef, useState } from "react";

import { costPhrase, narrowedEstimate } from "@shared/sort-estimate";
import { reachesBack } from "@shared/sort-range";
import { SORT_FOLDERS, type AiStatus, type SortFolder } from "@shared/types";

import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useSortEstimate } from "@/hooks/use-sort-estimate";
import { api } from "@/lib/api";
import { sortMailAgain, stopSorting } from "@/lib/sort-progress";

import { SortRangeField, useSortRangeChoice } from "./sort-range-field";

/** How often an open card asks how far the unfinished sort is. */
const STATUS_MS = 1_000;

/** Folders the user can choose, in the order shown. */
const FOLDERS: { id: SortFolder; label: string }[] = [
  { id: "inbox", label: "Inbox" },
  { id: "archive", label: "Archive" },
  { id: "spam", label: "Spam" },
  { id: "trash", label: "Trash" },
];

const plural = (count: number) => `${count.toLocaleString()} conversation${count === 1 ? "" : "s"}`;

/** The sort that has not finished, while the card is open. */
function useUnfinished(open: boolean) {
  const [status, setStatus] = useState<Pick<AiStatus, "job" | "sorting"> | null>(null);
  useEffect(() => {
    if (!open) return undefined;
    let current = true;
    const read = () =>
      api.categories
        .get()
        .then(({ ai }) => current && setStatus({ job: ai.job, sorting: ai.sorting }))
        // expected: recorded by the main process; the card just shows no progress.
        .catch(() => undefined);
    void read();
    const timer = setInterval(read, STATUS_MS);
    return () => {
      current = false;
      clearInterval(timer);
    };
  }, [open]);
  return open && status?.job ? status : null;
}

/**
 * "Sort mail again": asks how far back to go (the last messages of each folder, since a date, or all
 * mail), which of Inbox, Archive, Spam and Trash, and whether only mail not sorted yet, shows what
 * it would cost at most, then starts the run. Choosing here replaces a confirm prompt. Counts are conversations, the unit Jev sorts.
 */
export function SortAgainMenu({
  open: controlledOpen,
  onOpenChange,
}: {
  /** Lets the page open the popover itself, for instance right after saving categories. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} = {}) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlledOpen ?? ownOpen;
  const setOpen = (next: boolean) => {
    setOwnOpen(next);
    onOpenChange?.(next);
  };
  const choice = useSortRangeChoice();
  const [chosen, setChosen] = useState<SortFolder[]>([...SORT_FOLDERS]);
  const [unsortedOnly, setUnsortedOnly] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // Inside a dialog the overlays have to live in it, or the dialog's focus trap steals the keyboard.
  const [container, setContainer] = useState<HTMLElement | undefined>(undefined);

  useEffect(() => {
    if (open) setContainer(trigger.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined);
  }, [open]);

  // Asked for every folder at once, so ticking one off needs no new count.
  const { estimate, failed } = useSortEstimate(
    open && choice.range ? { range: choice.range, folders: [...SORT_FOLDERS], redo: !unsortedOnly } : null,
  );
  const picked = estimate ? narrowedEstimate(estimate, chosen) : null;
  const unfinished = useUnfinished(open);

  const toggle = (folder: SortFolder, checked: boolean) =>
    setChosen((current) => (checked ? [...current, folder] : current.filter((id) => id !== folder)));

  const start = () => {
    if (!choice.range) return;
    setOpen(false);
    void sortMailAgain(choice.range, chosen, unsortedOnly);
  };

  const summary = !choice.range
    ? choice.kind === "recent"
      ? "Type how many messages."
      : "Pick a date."
    : chosen.length === 0
      ? "Choose at least one folder."
      : picked
        ? `${plural(picked.conversations)} will be sorted, at most. Estimated cost: ${costPhrase(picked)}.`
        : failed
          ? "The cost of sorting could not be estimated."
          : "Estimating the cost…";

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button ref={trigger} type="button" variant="ghost" size="sm">
          Sort mail again
        </Button>
      </PopoverTrigger>
      {/*
        Inside a dialog (which clips what overflows it) the room is what the dialog leaves, so the
        form scrolls and the button under it stays in view.
      */}
      <PopoverContent
        align="start"
        side="top"
        container={container}
        collisionBoundary={container}
        collisionPadding={8}
        className="flex max-h-[var(--radix-popover-content-available-height)] w-80 flex-col p-0"
      >
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {unfinished && (
            <div className="flex items-center gap-2 text-xs">
              <p className="min-w-0 flex-1">
                {unfinished.sorting && !unfinished.sorting.finished && unfinished.sorting.total > 0
                  ? `Sorting now: ${unfinished.sorting.done.toLocaleString()} of ${unfinished.sorting.total.toLocaleString()}`
                  : "A sort is waiting for older mail."}
              </p>
              <Button type="button" size="sm" variant="ghost" onClick={() => void stopSorting()}>
                Stop
              </Button>
            </div>
          )}
          <SortRangeField id="sort-again-range" choice={choice} container={container} />

          <fieldset className="space-y-1.5">
            <legend className="text-xs font-medium text-muted-foreground">Folders to sort</legend>
            {FOLDERS.map(({ id, label }) => (
              <div key={id} className="flex items-center justify-between text-sm">
                <label className="flex cursor-pointer items-center gap-2">
                  <Checkbox
                    checked={chosen.includes(id)}
                    onCheckedChange={(checked) => toggle(id, checked === true)}
                  />
                  {label}
                </label>
                <span className="text-xs text-muted-foreground">{estimate ? plural(estimate.byFolder[id] ?? 0) : "…"}</span>
              </div>
            ))}
          </fieldset>

          <label className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox checked={unsortedOnly} onCheckedChange={(checked) => setUnsortedOnly(checked === true)} />
            Only mail not sorted yet
          </label>
        </div>

        <div className="edge-t space-y-2 p-3">
          <p className="text-xs text-muted-foreground" aria-live="polite">
            {summary}
            {choice.range && reachesBack(choice.range) && " Previews of older mail are downloaded first."}
          </p>
          <Button type="button" size="sm" className="w-full" onClick={start} disabled={chosen.length === 0 || !choice.range}>
            {unsortedOnly ? "Sort" : "Sort again"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
