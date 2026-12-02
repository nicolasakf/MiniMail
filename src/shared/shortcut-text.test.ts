import { describe, expect, it } from "vitest";

import { formatShortcutText, parseShortcutText } from "./shortcut-text";
import { SHORTCUT_COMMANDS } from "./shortcuts";

describe("parseShortcutText", () => {
  it("reads a key, with the command key and shift", () => {
    expect(parseShortcutText("a", false)).toEqual({ shortcut: { key: "a" } });
    expect(parseShortcutText("Shift+R", false)).toEqual({ shortcut: { key: "r", shift: true } });
    expect(parseShortcutText("cmd+shift+u", false)).toEqual({ shortcut: { key: "u", mod: true, shift: true } });
    expect(parseShortcutText("⌘+k", false)).toEqual({ shortcut: { key: "k", mod: true } });
    expect(parseShortcutText("ctrl+k", false)).toEqual({ shortcut: { key: "k", mod: true } });
  });

  it("reads function keys and the space bar", () => {
    expect(parseShortcutText("f5", false)).toEqual({ shortcut: { key: "F5" } });
    expect(parseShortcutText("space", false)).toEqual({ error: "Space cannot be a shortcut: it keeps its own meaning" });
  });

  it("reads a key pressed twice, only for a command that allows it", () => {
    expect(parseShortcutText("d d", true)).toEqual({ shortcut: { key: "d", twice: true } });
    expect(parseShortcutText("d twice", true)).toEqual({ shortcut: { key: "d", twice: true } });
    expect(parseShortcutText("d d", false)).toEqual({ error: "This command cannot be set to a key pressed twice" });
  });

  it("refuses what is not a shortcut, saying why", () => {
    expect(parseShortcutText("", false)).toMatchObject({ error: expect.stringContaining("Say which keys") });
    expect(parseShortcutText("a b", false)).toMatchObject({ error: expect.stringContaining("not a shortcut") });
    expect(parseShortcutText("a+b", false)).toMatchObject({ error: expect.stringContaining("more than one key") });
    expect(parseShortcutText("cmd+", false)).toMatchObject({ error: expect.stringContaining("names no key") });
    expect(parseShortcutText("escape", false)).toMatchObject({ error: expect.stringContaining("cannot be a shortcut") });
    expect(parseShortcutText("cmd+z", false)).toMatchObject({ error: expect.stringContaining("keeps its own meaning") });
  });
});

describe("formatShortcutText", () => {
  it("writes a shortcut the way it is read", () => {
    expect(formatShortcutText({ key: "a" })).toBe("a");
    expect(formatShortcutText({ key: "u", mod: true, shift: true })).toBe("cmd+shift+u");
    expect(formatShortcutText({ key: "d", twice: true })).toBe("d d");
    expect(formatShortcutText({ key: "F5" })).toBe("f5");
  });

  it("gives back every default shortcut when it is read again", () => {
    for (const command of SHORTCUT_COMMANDS) {
      const parsed = parseShortcutText(formatShortcutText(command.default), command.confirmable === true);
      expect(parsed, command.id).toEqual({ shortcut: command.default });
    }
  });
});
