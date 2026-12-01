import { z } from "zod";

import { SORT_MODEL_PATTERN } from "@shared/ai-models";
import { COMPLETION_LENGTHS, DEFAULT_COMPLETION, type CompletionSettings } from "@shared/completion";
import {
  AI_PROVIDERS,
  CHAT_PROVIDERS,
  DEFAULT_CODE_MODELS,
  DEFAULT_COMPLETION_MODELS,
  DEFAULT_PROVIDER,
  DEFAULT_SORT_MODELS,
  type AiProvider,
  type ChatProvider,
} from "@shared/ai-providers";
import { sortFoldersSchema, sortJobSchema, sortRangeSchema } from "@shared/schemas";
import type { SortJob, SortRange } from "@shared/sort-range";
import { SORT_FOLDERS, type SortFolder } from "@shared/types";

import { reportError } from "./events";
import type { SettingsSection } from "./settings-file";

/** A fresh install sorts mail in every folder. */
const DEFAULT_SORT_FOLDERS: SortFolder[] = [...SORT_FOLDERS];

/** Until the default changed, only the Inbox was sorted, so that is what a saved file without a choice means. */
const LEGACY_SORT_FOLDERS: SortFolder[] = ["inbox"];

/**
 * Each choice is checked on its own, so one bad value does not reset the others.
 * Version 1 had no `sortModel`: it was always Jev, which is what a missing value becomes.
 * Versions 1 and 2 had no providers: everything ran through the Vercel AI Gateway, which is what a
 * missing provider becomes, so the models saved then keep working.
 * Versions 1 to 3 had no text completion: it stays off, as it is for anyone who has not chosen it.
 * Version 4 files written before completion had a model of its own have no `completionModel`: it
 * becomes the default completion model (a small one that answers at once), as for a fresh install.
 * Versions 1 to 4 had no hold on sorting: nothing is held, as these installs were already sorting.
 * They had no choice of how far back to sort either: nothing bounds new sorting and no sort of stored
 * mail is waiting. (Version 5 is not released yet, so a version 5 file without those two reads the same.)
 */
const fileSchema = z.object({
  version: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]),
  sortProvider: z.enum(AI_PROVIDERS).catch(DEFAULT_PROVIDER),
  codeProvider: z.enum(CHAT_PROVIDERS).catch("vercel"),
  codeModel: z.string().catch(DEFAULT_CODE_MODELS.vercel),
  sortModel: z
    .string()
    .regex(SORT_MODEL_PATTERN)
    .catch(DEFAULT_SORT_MODELS.vercel),
  sortFolders: sortFoldersSchema.catch([...LEGACY_SORT_FOLDERS]),
  /** Added in version 4. */
  completionEnabled: z.boolean().catch(DEFAULT_COMPLETION.enabled),
  completionLength: z.enum(COMPLETION_LENGTHS).catch(DEFAULT_COMPLETION.length),
  completionModel: z.string().catch(DEFAULT_COMPLETION.model),
  /** Added in version 5. */
  sortingHeld: z.boolean().catch(false),
  sortBound: sortRangeSchema.nullable().catch(null),
  sortJob: sortJobSchema.nullable().catch(null),
});

/**
 * Choices about the AI features that are not secrets (the keys live in `AiKeyStore`).
 * `sortProvider` and `codeProvider` say where each job runs, and each model id belongs to its provider:
 * choosing another provider puts that provider's default model in its place.
 * `codeModel` is the model for the AI-enabled features (it reads verification codes the
 * local rules could not); an empty string is a deliberate "rules only" and is kept as such.
 * `sortModel` is the model that sorts mail into categories. `sortFolders` are the folders whose
 * newly arrived mail is sorted into categories automatically: all four on a fresh install. An
 * install that already used AI sorting before that default changed keeps sorting only the Inbox
 * until the person chooses otherwise, so nothing starts costing more calls on its own.
 * `completion` is the composer's text completion: off by default, with how much it may write at once.
 * It has its own model, on the provider of `codeProvider`: choosing another provider puts that
 * provider's default completion model in its place, unless the model was emptied on purpose.
 * `sortingHeld` is true on a fresh install while the setup guide has not started the first sort yet:
 * nothing is classified until then, so the person sees what it will cost first.
 * `sortBound` is how far back the person chose in the setup guide, when that is less than the lists load:
 * mail beyond it is not sorted on its own.
 * `sortJob` is a sort of stored mail that was asked for and has not finished.
 */
export class AiSettingsStore {
  private sortHost: AiProvider = DEFAULT_PROVIDER;
  private codeHost: ChatProvider = "vercel";
  private model = DEFAULT_CODE_MODELS.vercel;
  private sorter = DEFAULT_SORT_MODELS.vercel;
  private folders: SortFolder[] = [...DEFAULT_SORT_FOLDERS];
  private completionChoice: CompletionSettings = { ...DEFAULT_COMPLETION };
  private held = false;
  private bound: SortRange | null = null;
  private job: SortJob | null = null;

  /**
   * `keyAlreadySet` is whether any key was saved when this runs: with a key but no saved AI settings,
   * the install has been sorting the Inbox only, so that choice is written down now (it is the one
   * thing that cannot be read from the settings, because there are none).
   */
  constructor(
    private readonly section: SettingsSection,
    options: { keyAlreadySet?: boolean } = {},
  ) {
    const raw = section.read();
    if (raw === undefined) {
      if (options.keyAlreadySet) {
        this.folders = [...LEGACY_SORT_FOLDERS];
        this.write();
      }
      return;
    }
    try {
      const saved = fileSchema.parse(raw);
      this.sortHost = saved.sortProvider;
      this.codeHost = saved.codeProvider;
      this.model = saved.codeModel;
      this.sorter = saved.sortModel;
      this.folders = saved.sortFolders;
      this.held = saved.sortingHeld;
      this.bound = saved.sortBound;
      this.job = saved.sortJob;
      this.completionChoice = {
        enabled: saved.completionEnabled,
        length: saved.completionLength,
        model: saved.completionModel,
      };
    } catch (error) {
      reportError("storage", "Could not read the AI settings; using defaults", error);
    }
  }

  sortProvider(): AiProvider {
    return this.sortHost;
  }

  codeProvider(): ChatProvider {
    return this.codeHost;
  }

  codeModel(): string {
    return this.model;
  }

  sortModel(): string {
    return this.sorter;
  }

  sortFolders(): SortFolder[] {
    return [...this.folders];
  }

  completion(): CompletionSettings {
    return { ...this.completionChoice };
  }

  sortingHeld(): boolean {
    return this.held;
  }

  setSortingHeld(held: boolean): void {
    if (held === this.held) return;
    this.held = held;
    this.write();
  }

  sortBound(): SortRange | null {
    return this.bound;
  }

  setSortBound(bound: SortRange | null): void {
    if (JSON.stringify(bound) === JSON.stringify(this.bound)) return;
    this.bound = bound;
    this.write();
  }

  sortJob(): SortJob | null {
    return this.job;
  }

  setSortJob(job: SortJob | null): void {
    if (job === null && this.job === null) return;
    this.job = job;
    this.write();
  }

  /** Sorts mail through `provider`; the sorting model becomes that provider's default unless it stays the same. */
  setSortProvider(provider: AiProvider): AiProvider {
    if (provider !== this.sortHost) {
      this.sortHost = provider;
      this.sorter = DEFAULT_SORT_MODELS[provider];
      this.write();
    }
    return this.sortHost;
  }

  /** Runs the AI-enabled features through `provider`; their model becomes that provider's default unless it stays the same. */
  setCodeProvider(provider: ChatProvider): ChatProvider {
    if (provider !== this.codeHost) {
      this.codeHost = provider;
      // An empty model is a deliberate "rules only" and stays so.
      if (this.model !== "") this.model = DEFAULT_CODE_MODELS[provider];
      if (this.completionChoice.model !== "") this.completionChoice.model = DEFAULT_COMPLETION_MODELS[provider];
      this.write();
    }
    return this.codeHost;
  }

  setCodeModel(model: string): string {
    this.model = model.trim();
    this.write();
    return this.model;
  }

  setSortModel(model: string): string {
    this.sorter = model.trim();
    this.write();
    return this.sorter;
  }

  setSortFolders(folders: SortFolder[]): SortFolder[] {
    this.folders = sortFoldersSchema.parse(folders);
    this.write();
    return this.sortFolders();
  }

  setCompletion(settings: CompletionSettings): CompletionSettings {
    this.completionChoice = { enabled: settings.enabled, length: settings.length, model: settings.model.trim() };
    this.write();
    return this.completion();
  }

  private write(): void {
    this.section.write({
      version: 5,
      sortProvider: this.sortHost,
      codeProvider: this.codeHost,
      codeModel: this.model,
      sortModel: this.sorter,
      sortFolders: this.folders,
      completionEnabled: this.completionChoice.enabled,
      completionLength: this.completionChoice.length,
      completionModel: this.completionChoice.model,
      sortingHeld: this.held,
      sortBound: this.bound,
      sortJob: this.job,
    });
  }
}
