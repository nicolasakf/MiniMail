import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { recordInfo, reportError } from "./events";
import { LEGACY_FILES, type SettingsFile, type SettingsSectionName } from "./settings-file";

/** How long an old copy is kept after it was set aside, in case something needs to be recovered. */
export const LEFTOVER_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Removes copies earlier versions left in the data folder and nothing reads: the one-file-per-section
 * settings (`*.migrated`) once `settings.json` holds their section, and the copy of a drafts file that
 * could not be read, each after `LEFTOVER_KEPT_MS`.
 */
export function removeLeftoverFiles(folder: string, settings: Pick<SettingsFile, "section">, now = Date.now()): void {
  const names = (Object.entries(LEGACY_FILES) as [SettingsSectionName, string][])
    .filter(([section]) => settings.section(section).read() !== undefined)
    .map(([, file]) => `${file}.migrated`);
  names.push("drafts.json.unreadable", "draft-versions.json.unreadable");
  const removed: string[] = [];
  for (const name of names) {
    const path = join(folder, name);
    if (!existsSync(path)) continue;
    try {
      const { mtimeMs, ctimeMs } = statSync(path);
      // Renaming a file keeps its modified time, so the later of the two says how long it has been aside.
      if (now - Math.max(mtimeMs, ctimeMs) < LEFTOVER_KEPT_MS) continue;
      rmSync(path);
      removed.push(name);
    } catch (error) {
      reportError("storage", `Could not remove the old file ${name}`, error);
    }
  }
  if (removed.length > 0) recordInfo("storage", "Removed old files left by an earlier version", removed.join(", "));
}
