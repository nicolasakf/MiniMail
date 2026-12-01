import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

import { z } from "zod";

import { DEFAULT_CATEGORIES, LEGACY_DEFAULT_IDS, defaultCategories, iconFor } from "@shared/categories";
import { AI_PROVIDERS, PROVIDER_LABELS, type AiProvider, type ProviderKeys } from "@shared/ai-providers";
import { categorySchema } from "@shared/schemas";
import type { Category } from "@shared/types";
import { ClassificationTable } from "./classification-table";
import { reportError } from "./events";
import { NewerFileError } from "./migrate";

/** The part of Electron's `safeStorage` this module needs, so it can be tested without Electron. */
export interface Cipher {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

/** Writes a file atomically so a crash never leaves half a JSON document behind. */
export function writePrivateFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp`;
  writeFileSync(temp, contents, { mode: 0o600 });
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

/** The classifier's verdict for one conversation. */
export interface StoredClassification {
  /** Null means "none of these". */
  categoryId: string | null;
  probability: number;
  /** Epoch milliseconds. */
  at: number;
  /** Chosen by the user: sorting again never replaces it. */
  manual?: boolean;
}

const classificationSchema = z.object({
  categoryId: z.string().nullable(),
  probability: z.number(),
  at: z.number(),
  manual: z.boolean().optional(),
});

/**
 * `categories.json` stays at version 1: its `classifications` is now written empty, since the answers
 * are in the mail database, so an older MiniMail still reads the categories instead of replacing them
 * with the defaults. Answers found in it (from before, or written by an older app) are moved.
 */
const VERSION = 1;
const fileSchema = z.object({
  version: z.literal(VERSION),
  categories: z.array(categorySchema),
  /** Ids of the built-in categories already offered, so one the user deleted is not brought back. */
  offered: z.array(z.string()).optional(),
  classifications: z.record(z.string(), classificationSchema),
});

/** Splits a conversation key (`accountId:threadId`); a thread id may hold colons of its own. */
function placeOf(key: string): [account: string, thread: string] {
  const at = key.indexOf(":");
  return at < 0 ? ["", key] : [key.slice(0, at), key.slice(at + 1)];
}

/**
 * The user's categories (in `categories.json`) and the classifier's answers for each conversation (in
 * the mail database, see `classification-table.ts`). Answers are keyed by conversation
 * (`accountId:threadId`), which is how a reply inherits the category of the thread it belongs to
 * instead of being classified again.
 */
export class CategoryStore {
  private list: Category[] = defaultCategories();
  /** Answers already asked for; `null` is a conversation known to have none. */
  private readonly held = new Map<string, StoredClassification | null>();
  /** Answers of the file that could not be moved yet: written back until they are. */
  private unmoved: Record<string, StoredClassification> | null = null;
  private newer: NewerFileError | null = null;

  constructor(
    private readonly filePath: string,
    private readonly table: ClassificationTable = new ClassificationTable(),
  ) {
    this.load();
  }

  categories(): Category[] {
    return this.list.map((category) => ({ ...category }));
  }

  setCategories(categories: readonly Category[]): void {
    this.list = categories.map((category) => ({
      id: category.id,
      name: category.name.trim(),
      criteria: category.criteria.trim(),
      hue: category.hue,
      ...(category.icon ? { icon: category.icon } : {}),
    }));
    this.save();
  }

  classification(key: string): StoredClassification | undefined {
    let value = this.held.get(key);
    if (value === undefined) {
      value = this.table.get(...placeOf(key)) ?? null;
      this.held.set(key, value);
    }
    return value ?? undefined;
  }

  setClassification(key: string, value: StoredClassification): void {
    this.held.set(key, value);
    this.table.put(...placeOf(key), value);
  }

  /** Forgets one conversation's answer, whoever gave it. */
  removeClassification(key: string): void {
    this.held.set(key, null);
    this.table.remove(...placeOf(key));
  }

  /** Forgets the classifier's answers; what the user chose by hand stays. */
  clearClassifications(): void {
    this.table.clearAutomatic();
    this.held.clear();
  }

  /** Forgets manual choices of categories that no longer exist, so those conversations are sorted again. */
  dropManualNotIn(categoryIds: ReadonlySet<string>): void {
    const gone = this.table.all().filter(({ value }) => value.manual && value.categoryId !== null && !categoryIds.has(value.categoryId));
    if (gone.length === 0) return;
    this.table.change([], gone);
    this.held.clear();
  }

  /** How many conversations are filed under a category that is not in `categoryIds`. */
  countNotIn(categoryIds: ReadonlySet<string>): number {
    return this.table.all().filter(({ value }) => value.categoryId !== null && !categoryIds.has(value.categoryId)).length;
  }

  /**
   * Files every conversation whose category is not in `categoryIds` (it was deleted) under none.
   * Hand-filed ones stay hand-filed. Returns how many moved.
   */
  moveNotInToNone(categoryIds: ReadonlySet<string>, at: number): number {
    const moved = this.table
      .all()
      .filter(({ value }) => value.categoryId !== null && !categoryIds.has(value.categoryId))
      .map((row) => ({ ...row, value: { ...row.value, categoryId: null, at } }));
    if (moved.length === 0) return 0;
    this.table.change(moved);
    this.held.clear();
    return moved.length;
  }

  /** Forgets everything held for a removed account. */
  dropAccount(accountId: string): void {
    this.table.dropAccount(accountId);
    for (const key of this.held.keys()) if (key.startsWith(`${accountId}:`)) this.held.delete(key);
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.filePath, "utf8"));
      const found = z.object({ version: z.number() }).parse(raw).version;
      if (found > VERSION) throw new NewerFileError(found, VERSION);
      const parsed = fileSchema.parse(raw);
      this.list = parsed.categories.map((category) => {
        const icon = iconFor(category);
        return icon ? { ...category, icon } : category;
      });
      // Built-in categories added since this file was written appear once; deleting one sticks.
      // One the user already made under the same name is left alone: two with a name is an error.
      const offered = new Set(parsed.offered ?? LEGACY_DEFAULT_IDS);
      const taken = (category: Category) =>
        this.list.some(
          (existing) => existing.id === category.id || existing.name.trim().toLowerCase() === category.name.toLowerCase(),
        );
      const added = DEFAULT_CATEGORIES.filter((category) => !offered.has(category.id) && !taken(category));
      const upgrade = added.length > 0 || parsed.offered === undefined;
      this.list = [...this.list, ...added.map((category) => ({ ...category }))];
      if (Object.keys(parsed.classifications).length > 0) this.moveToTable(parsed.classifications);
      else if (upgrade) this.save();
    } catch (error) {
      if (error instanceof NewerFileError) {
        this.newer = error;
        reportError("storage", "The categories were saved by a newer version of MiniMail; they are left untouched", error);
        return;
      }
      // A corrupt file must not stop the app; the defaults come back and mail is re-sorted.
      reportError("storage", "Could not read the categories; using the defaults and sorting again", error);
    }
  }

  /** The file keeps the answers until the database has them on disk. */
  private moveToTable(classifications: Record<string, StoredClassification>): void {
    const entries = Object.entries(classifications).map(([key, value]) => {
      const [account, thread] = placeOf(key);
      return { account, thread, value };
    });
    const moved = this.table.putAll(entries) && this.table.persistent;
    this.unmoved = moved ? null : classifications;
    this.save();
  }

  private save(): void {
    if (this.newer) {
      reportError("storage", "The categories were saved by a newer version of MiniMail, so this change was not saved", this.newer);
      return;
    }
    const payload = {
      version: VERSION,
      categories: this.list,
      offered: DEFAULT_CATEGORIES.map((category) => category.id),
      classifications: this.unmoved ?? {},
    };
    try {
      writePrivateFile(this.filePath, JSON.stringify(payload));
    } catch (error) {
      reportError("storage", "Could not save the categories", error);
    }
  }
}

/** Version 1 held one Vercel AI Gateway key; version 2 holds one key per provider. */
const keyFileSchema = z.discriminatedUnion("version", [
  z.object({ version: z.literal(1), key: z.string() }),
  z.object({ version: z.literal(2), keys: z.record(z.string(), z.string()) }),
]);

/**
 * The AI provider keys (Vercel AI Gateway, OpenRouter, TypeSafe), each encrypted with the OS keychain
 * like account passwords. If encryption is unavailable a key is refused rather than stored in plain
 * text. A file written before providers existed holds the one Vercel key; it is read as such and is
 * written in the new format the next time a key changes.
 */
export class AiKeyStore {
  private values: Partial<Record<AiProvider, string>> = {};

  constructor(
    private readonly filePath: string,
    private readonly cipher: Cipher,
  ) {
    this.load();
  }

  get(provider: AiProvider): string | undefined {
    return this.values[provider];
  }

  /** Which providers have a key saved. */
  saved(): ProviderKeys {
    return Object.fromEntries(AI_PROVIDERS.map((provider) => [provider, Boolean(this.values[provider])])) as ProviderKeys;
  }

  /** Whether any provider has a key. */
  any(): boolean {
    return AI_PROVIDERS.some((provider) => Boolean(this.values[provider]));
  }

  set(provider: AiProvider, key: string): void {
    if (!this.cipher.isEncryptionAvailable()) {
      throw new Error("Secure storage is unavailable, so the key cannot be saved.");
    }
    this.write({ ...this.values, [provider]: key });
  }

  clear(provider: AiProvider): void {
    const next = { ...this.values };
    delete next[provider];
    this.write(next);
  }

  private write(values: Partial<Record<AiProvider, string>>): void {
    const keys: Record<string, string> = {};
    for (const provider of AI_PROVIDERS) {
      const value = values[provider];
      if (value) keys[provider] = this.cipher.encryptString(value).toString("base64");
    }
    writePrivateFile(this.filePath, JSON.stringify({ version: 2, keys }));
    this.values = values;
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    let encrypted: Record<string, string>;
    try {
      const parsed = keyFileSchema.parse(JSON.parse(readFileSync(this.filePath, "utf8")));
      encrypted = parsed.version === 1 ? (parsed.key ? { vercel: parsed.key } : {}) : parsed.keys;
    } catch (error) {
      reportError("storage", "Could not read the saved AI keys", error);
      return;
    }
    for (const provider of AI_PROVIDERS) {
      const value = encrypted[provider];
      if (!value) continue;
      try {
        this.values[provider] = this.cipher.decryptString(Buffer.from(value, "base64"));
      } catch (error) {
        reportError("storage", `Could not read the saved ${PROVIDER_LABELS[provider]} key`, error);
      }
    }
  }
}
