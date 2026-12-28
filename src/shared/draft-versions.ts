import type { SavedDraft } from "./types";

/**
 * Why a version of a draft was kept: it is the draft as it was before an edit via the CLI, what the CLI
 * had written when someone then saved something else over it, or what was there before a restore.
 */
export type DraftVersionReason = "before-cli" | "cli" | "before-restore";

export interface DraftVersion {
  /** Short and stable for one draft: `v1`, `v2`, ... */
  id: string;
  reason: DraftVersionReason;
  /** ISO time: of the CLI edit (`before-cli`, `cli`) or of the restore (`before-restore`). */
  at: string;
  draft: SavedDraft;
}

/** What a list of versions shows: enough to tell them apart, without the files or the whole text. */
export interface DraftVersionInfo {
  id: string;
  reason: DraftVersionReason;
  at: string;
  subject: string;
  snippet: string;
}

export const DRAFT_VERSIONS_LABEL = "Earlier versions";

export const DRAFT_VERSION_LABELS: Record<DraftVersionReason, string> = {
  "before-cli": "Before CLI edit",
  cli: "CLI edit",
  "before-restore": "Before restore",
};

/** Whether two saves of a draft hold the same message. When it was saved and the server's copy do not count. */
export function sameDraftContent(a: SavedDraft, b: SavedDraft): boolean {
  const content = (draft: SavedDraft) =>
    JSON.stringify([
      draft.accountId,
      [draft.to, draft.cc, draft.bcc].map((list) => list.map(({ name, email }) => [name, email])),
      [draft.pendingText.to, draft.pendingText.cc, draft.pendingText.bcc],
      draft.subject,
      draft.body,
      draft.bodyHtml ?? null,
      draft.sendAt ?? null,
      (draft.attachments ?? []).map(({ filename, contentType, contentBase64 }) => [filename, contentType, contentBase64]),
      draft.quoted ?? "",
      draft.forwarded ? [draft.forwarded.header, draft.forwarded.html, draft.forwarded.text] : null,
    ]);
  return content(a) === content(b);
}

export function draftVersionInfo({ id, reason, at, draft }: DraftVersion): DraftVersionInfo {
  return {
    id,
    reason,
    at,
    subject: draft.subject,
    snippet: draft.body.replace(/\s+/g, " ").trim().slice(0, 160),
  };
}
