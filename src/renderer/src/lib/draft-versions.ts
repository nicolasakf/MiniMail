import type { SavedDraft } from "@shared/types";
import { draftCarriesCode } from "@shared/verification-code";

import { recordAction, reportError } from "@/lib/events";
import { newUndoRef, undoStack } from "@/lib/undo-stack";

export interface RestoreIo {
  restore: (id: string, versionId: string, expected?: string) => Promise<{ previous: SavedDraft; draft: SavedDraft }>;
  save: (draft: SavedDraft, expected?: string | null) => Promise<void>;
}

/** Brings an earlier version of a draft back, with its Log row and its Undo. */
export async function restoreDraftVersion(
  io: RestoreIo,
  id: string,
  versionId: string,
  { expected, via }: { expected?: string; via?: string } = {},
): Promise<{ ref: string; draft: SavedDraft }> {
  const { previous, draft } = await io.restore(id, versionId, expected);
  const ref = newUndoRef("draft");
  const label = "Restored an earlier version of a draft";
  const context = draftCarriesCode(draft) ? undefined : draft.subject || "(no subject)";
  recordAction("drafts", via ? `${label} via ${via}` : label, "", { context, ref, accountId: draft.accountId });
  undoStack.push({ ref, label, context, run: () => {
    void io.save(previous, draft.savedAt).catch((error) => reportError("undo", "Could not undo restoring a draft", error));
  } });
  return { ref, draft };
}
