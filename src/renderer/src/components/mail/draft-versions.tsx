import { History } from "lucide-react";

import { DRAFT_VERSION_LABELS, DRAFT_VERSIONS_LABEL, type DraftVersionInfo } from "@shared/draft-versions";
import type { SavedDraft } from "@shared/types";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FLAT_KEY } from "@/components/ui/keys";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { restoreDraftVersion } from "@/lib/draft-versions";
import { restoreDraft, saveDraft } from "@/lib/drafts";
import { formatListTime } from "@/lib/format";
import { toast } from "@/lib/toast";
import { undoStack } from "@/lib/undo-stack";
import { cn } from "@/lib/utils";

import type { MenuEntry } from "./item-menu";

/** A restore the person chose, with the toast that offers its Undo. Rejects when it could not be done. */
export async function restoreChosenVersion(draftId: string, versionId: string): Promise<SavedDraft> {
  const { ref, draft } = await restoreDraftVersion({ restore: restoreDraft, save: saveDraft }, draftId, versionId);
  toast("Earlier version restored", { action: { label: "Undo", onClick: () => undoStack.undo(ref) } });
  return draft;
}

/** The same from a menu or the toolbar, where a failure has no place of its own to show. */
export function restoreFromMenu(draftId: string, versionId: string): void {
  void restoreChosenVersion(draftId, versionId).catch((error: unknown) =>
    toast.error(`Could not restore the version: ${error instanceof Error ? error.message : String(error)}`),
  );
}

/** The time, with the day before it once it is not today: short enough for a menu row. */
const when = (iso: string): string =>
  new Date(iso).toDateString() === new Date().toDateString()
    ? formatListTime(iso)
    : new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

const preview = (version: DraftVersionInfo): string =>
  [version.subject.trim() || "(no subject)", version.snippet].filter(Boolean).join(" · ");

/** The versions as entries of the context menu. */
export function draftVersionEntries(versions: readonly DraftVersionInfo[], onRestore: (versionId: string) => void): MenuEntry[] {
  return versions.map((version) => ({
    id: `version:${version.id}`,
    label: DRAFT_VERSION_LABELS[version.reason],
    icon: History,
    hint: when(version.at),
    note: preview(version),
    run: () => onRestore(version.id),
  }));
}

/** The dropdown of the composer and of the email view's toolbar. Choosing a version restores it. */
export function DraftVersionsButton({ versions, placement, disabled, onRestore }: {
  versions: readonly DraftVersionInfo[];
  /** "composer" opens upward, from the composer's footer. */
  placement: "composer" | "toolbar";
  disabled?: boolean;
  onRestore: (versionId: string) => void;
}) {
  const inComposer = placement === "composer";
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={DRAFT_VERSIONS_LABEL}
              disabled={disabled}
              className={cn(
                "corner-squircle electron-no-drag flex size-9 items-center justify-center rounded-xl disabled:opacity-40 aria-expanded:key-on aria-expanded:text-sidebar-primary",
                FLAT_KEY,
              )}
            >
              <History className={inComposer ? "size-4" : "size-[18px]"} />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={inComposer ? "top" : "bottom"}>{DRAFT_VERSIONS_LABEL}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" side={inComposer ? "top" : "bottom"} className="w-80">
        {versions.map((version) => (
          <DropdownMenuItem key={version.id} className="flex-col items-stretch gap-0.5" onSelect={() => onRestore(version.id)}>
            <span className="flex items-baseline justify-between gap-3">
              <span>{DRAFT_VERSION_LABELS[version.reason]}</span>
              <span className="text-xs text-muted-foreground">{when(version.at)}</span>
            </span>
            <span className="truncate text-xs text-muted-foreground">{preview(version)}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
