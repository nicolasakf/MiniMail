import { describe, expect, it } from "vitest";

import { changesOf, resolveEdit, settingsEditJsonSchema, settingsEditSchema, shortcutsAfter, valuesOf, type SettingsSnapshot } from "./cli-settings";
import { SHORTCUT_COMMANDS } from "./shortcuts";

const snapshot = (over: Partial<SettingsSnapshot> = {}): SettingsSnapshot => ({
  shortcuts: {},
  colorMode: "system",
  view: { view: "category", unreadOnly: false, shownFolders: ["inbox"] },
  notifications: { enabled: true, folders: ["inbox"], content: "full", sound: true, whenOpen: "quiet", dockBadge: true, groupBursts: true, categories: { mode: "all", ids: [] }, accounts: {} },
  aiRequest: { sorting: {}, features: {}, completion: {}, tabs: {} },
  ...over,
});

describe("settingsEditSchema", () => {
  it("takes any part alone, and an empty edit", () => {
    expect(settingsEditSchema.safeParse({}).success).toBe(true);
    expect(settingsEditSchema.safeParse({ view: { unreadOnly: true } }).success).toBe(true);
    expect(settingsEditSchema.safeParse({ shortcuts: { archive: "e", trash: null } }).success).toBe(true);
  });

  it("refuses what it does not know, at every level, and values out of range", () => {
    for (const bad of [{ cli: { enabled: true } }, { accounts: [] }, { view: { colour: 1 } }, { appearance: { colorMode: "sepia" } }, { view: { shownFolders: [] } }, { view: { shownFolders: ["inbox", "inbox"] } }, { notifications: { sound: "yes" } }, { shortcuts: { nonsense: "a" } }, { shortcuts: { archive: 5 } }]) {
      expect(settingsEditSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("is described as a JSON Schema that names every part and refuses extra keys", () => {
    const schema = settingsEditJsonSchema() as { properties: Record<string, { description?: string }>; additionalProperties?: boolean };
    expect(Object.keys(schema.properties).sort()).toEqual(["aiRequest", "appearance", "notifications", "shortcuts", "view"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.shortcuts!.description).toContain("none");
    expect(JSON.stringify(schema)).toContain("archive");
  });
});

describe("resolveEdit", () => {
  it("reads shortcut keys, none and default", () => {
    const edit = settingsEditSchema.parse({ shortcuts: { archive: "Shift+E", trash: "none", spam: null, pin: "default" } });
    expect(resolveEdit(edit)).toEqual({ patch: { shortcuts: { archive: { key: "e", shift: true }, trash: null, spam: null, pin: "default" } } });
  });

  it("names every shortcut that cannot be, with the setting's path", () => {
    const edit = settingsEditSchema.parse({ shortcuts: { archive: "escape", trash: "a+b" } });
    const result = resolveEdit(edit);
    expect("errors" in result && result.errors).toEqual([expect.stringMatching(/^shortcuts\.archive: /), expect.stringMatching(/^shortcuts\.trash: /)]);
  });
});

describe("valuesOf and changesOf", () => {
  it("writes the shortcuts as they are read, so what is read can be sent back", () => {
    const values = valuesOf(snapshot()) as { shortcuts: Record<string, string | null> };
    expect(Object.keys(values.shortcuts)).toEqual(SHORTCUT_COMMANDS.map((command) => command.id));
    const archive = SHORTCUT_COMMANDS.find((command) => command.id === "archive")!;
    const parsed = resolveEdit(settingsEditSchema.parse({ shortcuts: { archive: values.shortcuts.archive } }));
    expect(parsed).toEqual({ patch: { shortcuts: { archive: archive.default } } });
  });

  it("lists only what differs, with where it was and where it goes", () => {
    const changes = changesOf(snapshot(), { view: { unreadOnly: true, view: "category" }, appearance: { colorMode: "dark" }, notifications: { sound: true } });
    expect(changes).toEqual([
      { path: "appearance.colorMode", from: "system", to: "dark" },
      { path: "view.unreadOnly", from: false, to: true },
    ]);
  });

  it("includes a command that loses its keys to another", () => {
    const archive = SHORTCUT_COMMANDS.find((command) => command.id === "archive")!;
    const changes = changesOf(snapshot(), { shortcuts: { trash: archive.default } });
    expect(changes.map((change) => change.path).sort()).toEqual(["shortcuts.archive", "shortcuts.trash"]);
    expect(changes.find((change) => change.path === "shortcuts.archive")).toMatchObject({ to: null });
  });

  it("says nothing changed for what is already so, and for default on a default", () => {
    expect(changesOf(snapshot(), { shortcuts: { archive: "default" }, view: { shownFolders: ["inbox"] } })).toEqual([]);
  });

  it("applies shortcuts one after another, dropping a choice that says what the default says", () => {
    const archive = SHORTCUT_COMMANDS.find((command) => command.id === "archive")!;
    expect(shortcutsAfter({ archive: { key: "q" } }, { archive: "default" })).toEqual({});
    expect(shortcutsAfter({}, { archive: archive.default })).toEqual({});
    expect(shortcutsAfter({}, { archive: null })).toEqual({ archive: null });
  });
});

describe("aiRequest", () => {
  const resolve = (aiRequest: Record<string, unknown>) => resolveEdit(settingsEditSchema.parse({ aiRequest }));

  it("reads values like a hand edit of the file, and keeps null for what is removed", () => {
    expect(resolve({ completion: { top_p: 0.5, temperature: null }, features: null, tabs: { t: { providerOptions: {} } } })).toEqual({
      patch: { aiRequest: { completion: { topP: 0.5, temperature: null }, features: null, tabs: { t: { providerOptions: null } } } },
    });
  });

  it("refuses the whole edit for a field MiniMail sets itself, one it does not know, or a sampling field for sorting", () => {
    const answer = resolve({
      completion: { model: "x/y", providerOptions: { gateway: { zeroDataRetention: false }, openrouter: { messages: [] } } },
      sorting: { temperature: 1 },
    });
    expect("errors" in answer && answer.errors.join(" ")).toMatch(/aiRequest\.completion\.model.*zeroDataRetention.*openrouter\.messages/);
    expect("errors" in answer && answer.errors.join(" ")).toContain("aiRequest.sorting.temperature");
  });

  it("names each field that would change, and nothing that is already so", () => {
    const current = snapshot({ aiRequest: { sorting: {}, features: { temperature: 1 }, completion: { topP: 0.5 }, tabs: {} } });
    expect(changesOf(current, { aiRequest: { features: null, completion: { topP: 0.5, seed: 3 } } })).toEqual([
      { path: "aiRequest.features", from: { temperature: 1 }, to: null },
      { path: "aiRequest.completion.seed", from: null, to: 3 },
    ]);
  });
});
