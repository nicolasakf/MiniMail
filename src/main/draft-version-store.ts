import { createHash } from "node:crypto";
import { copyFileSync, existsSync, readFileSync } from "node:fs";

import { z } from "zod";

import { sameDraftContent, type DraftVersion, type DraftVersionReason } from "@shared/draft-versions";
import { savedDraftSchema } from "@shared/schemas";
import type { SavedDraft } from "@shared/types";

import { writePrivateFile, type Cipher } from "./category-store";
import { reportError } from "./events";
import { migrate, NewerFileError } from "./migrate";

const VERSION = 1;
const fileSchema = z.object({ version: z.number().int().min(1), data: z.string() });
const entrySchema = z.object({
  next: z.number().int().min(1),
  /** `savedAt` of the save the CLI wrote last, to know when someone saves over it. */
  cliSavedAt: z.string().optional(),
  versions: z.array(z.unknown()),
});
const payloadSchema = z.object({
  blobs: z.record(z.string(), z.string()),
  drafts: z.array(z.tuple([z.string(), entrySchema])),
});
const storedSchema = z.object({
  id: z.string(),
  reason: z.enum(["before-cli", "cli", "before-restore"]),
  at: z.string(),
  draft: z.record(z.string(), z.unknown()),
});
type Stored = z.infer<typeof storedSchema>;
interface Entry {
  next: number;
  cliSavedAt?: string;
  versions: Stored[];
}

const hashOf = (value: string): string => createHash("sha256").update(value).digest("hex");

/**
 * The earlier versions of drafts, in one encrypted file beside the drafts. Attachments and the original of
 * a forward are kept once however many versions hold them. Nothing is dropped while its draft exists.
 */
export class DraftVersionStore {
  private drafts = new Map<string, Entry>();
  private blobs: Record<string, string> = {};
  private newer: NewerFileError | undefined;

  constructor(
    private readonly filePath: string,
    private readonly cipher: Cipher,
  ) {
    this.load();
  }

  /** Newest first. A version that cannot be read is left out. */
  list(draftId: string): DraftVersion[] {
    return (this.drafts.get(draftId)?.versions ?? []).flatMap((stored) => {
      const draft = this.expand(stored.draft);
      return draft ? [{ id: stored.id, reason: stored.reason, at: stored.at, draft }] : [];
    });
  }

  draftIds(): string[] {
    return [...this.drafts.keys()];
  }

  /** The `savedAt` of what the CLI wrote last, if it edited the draft. */
  cliSavedAt(draftId: string): string | undefined {
    return this.drafts.get(draftId)?.cliSavedAt;
  }

  /**
   * Keeps this state of a draft as the newest version. Content kept already is not copied: that version moves to
   * the front with its id. `cliSavedAt` records what the CLI is about to write over it. Throws if it could not
   * be written.
   */
  keep(draft: SavedDraft, reason: DraftVersionReason, at: string, cliSavedAt?: string): void {
    const entry = this.drafts.get(draft.id) ?? { next: 1, versions: [] };
    const known = this.list(draft.id).find((version) => sameDraftContent(version.draft, draft));
    const blobs = { ...this.blobs };
    const next = new Map(this.drafts).set(draft.id, {
      next: known ? entry.next : entry.next + 1,
      cliSavedAt: cliSavedAt ?? entry.cliSavedAt,
      versions: [
        { id: known?.id ?? `v${entry.next}`, reason, at, draft: compact(draft, blobs) },
        ...entry.versions.filter((version) => version.id !== known?.id),
      ],
    });
    this.write(next, blobs);
  }

  /** Drops the versions of drafts that are gone. */
  prune(keep: ReadonlySet<string>): void {
    const next = new Map([...this.drafts].filter(([id]) => keep.has(id)));
    if (next.size !== this.drafts.size) this.write(next, this.blobs);
  }

  private expand(stored: Record<string, unknown>): SavedDraft | null {
    const draft: Record<string, unknown> = { ...stored };
    if (Array.isArray(draft.attachments)) {
      draft.attachments = (draft.attachments as { contentBase64: string }[]).map((file) => ({ ...file, contentBase64: this.blobs[file.contentBase64] }));
    }
    const forwarded = typeof draft.forwarded === "string" ? this.blobs[draft.forwarded] : undefined;
    // Written by `compact` below as JSON, inside the encrypted file.
    if (forwarded !== undefined) draft.forwarded = JSON.parse(forwarded) as unknown;
    const parsed = savedDraftSchema.safeParse(draft);
    return parsed.success ? parsed.data : null;
  }

  private write(drafts: Map<string, Entry>, blobs: Record<string, string>): void {
    if (this.newer) throw this.newer;
    if (!this.cipher.isEncryptionAvailable()) {
      throw new Error("Secure storage is unavailable, so versions of drafts cannot be kept.");
    }
    const used: Record<string, string> = {};
    for (const entry of drafts.values()) {
      for (const { draft } of entry.versions) {
        const files = Array.isArray(draft.attachments) ? (draft.attachments as { contentBase64: string }[]) : [];
        const hashes = [...files.map((file) => file.contentBase64), ...(typeof draft.forwarded === "string" ? [draft.forwarded] : [])];
        for (const hash of hashes) if (blobs[hash] !== undefined) used[hash] = blobs[hash];
      }
    }
    const data = this.cipher.encryptString(JSON.stringify({ blobs: used, drafts: [...drafts] })).toString("base64");
    writePrivateFile(this.filePath, JSON.stringify({ version: VERSION, data }));
    this.drafts = drafts;
    this.blobs = used;
  }

  private load(): void {
    if (!existsSync(this.filePath) || !this.cipher.isEncryptionAvailable()) return;
    try {
      const file = fileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
      if (file.version > VERSION) throw new NewerFileError(file.version, VERSION);
      const plain: unknown = JSON.parse(this.cipher.decryptString(Buffer.from(file.data, "base64")));
      const payload = payloadSchema.parse(migrate(plain, file.version, VERSION, {}));
      this.blobs = payload.blobs;
      this.drafts = new Map(
        payload.drafts.map(([id, entry]) => [
          id,
          {
            ...entry,
            versions: entry.versions.flatMap((item) => {
              const parsed = storedSchema.safeParse(item);
              return parsed.success ? [parsed.data] : [];
            }),
          },
        ]),
      );
    } catch (error) {
      if (error instanceof NewerFileError) {
        this.newer = error;
        reportError("storage", "The versions of drafts were saved by a newer version of MiniMail and were left untouched", error);
        return;
      }
      reportError("storage", "Could not read the versions of drafts; starting empty", error);
      try {
        copyFileSync(this.filePath, `${this.filePath}.unreadable`);
      } catch (copyError) {
        reportError("storage", "Could not keep a copy of the unreadable versions file", copyError);
      }
    }
  }
}

/** The draft with its files and forwarded original moved into `blobs`, named by their content. */
function compact(draft: SavedDraft, blobs: Record<string, string>): Record<string, unknown> {
  const put = (value: string): string => {
    const hash = hashOf(value);
    blobs[hash] = value;
    return hash;
  };
  return {
    ...draft,
    ...(draft.attachments ? { attachments: draft.attachments.map((file) => ({ ...file, contentBase64: put(file.contentBase64) })) } : {}),
    ...(draft.forwarded ? { forwarded: put(JSON.stringify(draft.forwarded)) } : {}),
  };
}
