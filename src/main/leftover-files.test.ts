import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./events", () => ({ reportError: () => undefined, recordInfo: () => undefined }));

import { LEFTOVER_KEPT_MS, removeLeftoverFiles } from "./leftover-files";
import { SettingsFile } from "./settings-file";

let dir: string;
const at = (name: string): string => join(dir, name);
const settings = () => new SettingsFile(at("settings.json"));
const later = () => Date.now() + LEFTOVER_KEPT_MS + 1000;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-leftovers-"));
  writeFileSync(at("settings.json"), JSON.stringify({ version: 1, ui: {} }));
  for (const name of ["ui-prefs.json.migrated", "ai-settings.json.migrated", "drafts.json.unreadable", "drafts.json"]) writeFileSync(at(name), "{}");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("removeLeftoverFiles", () => {
  it("keeps them while they are new", () => {
    removeLeftoverFiles(dir, settings());
    expect(existsSync(at("ui-prefs.json.migrated"))).toBe(true);
    expect(existsSync(at("drafts.json.unreadable"))).toBe(true);
  });

  it("removes old ones whose content was taken over, and nothing else", () => {
    removeLeftoverFiles(dir, settings(), later());
    expect(existsSync(at("ui-prefs.json.migrated"))).toBe(false);
    expect(existsSync(at("drafts.json.unreadable"))).toBe(false);
    // settings.json has no `ai` section, so that copy is the only one.
    expect(existsSync(at("ai-settings.json.migrated"))).toBe(true);
    expect(existsSync(at("drafts.json"))).toBe(true);
  });

  it("keeps the settings copies when settings.json cannot be read", () => {
    writeFileSync(at("settings.json"), "{ not json");
    removeLeftoverFiles(dir, settings(), later());
    expect(existsSync(at("ui-prefs.json.migrated"))).toBe(true);
  });
});
