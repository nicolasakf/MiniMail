import { describe, expect, it } from "vitest";

import {
  assignShortcut,
  commandForPress,
  DEFAULT_SHORTCUTS,
  hintText,
  isAssignable,
  parseShortcutOverrides,
  resolveShortcuts,
  sameKeys,
  SHORTCUT_COMMANDS,
  shortcutHint,
  shortcutOfPress,
  shortcutOwner,
  type KeyPress,
} from "./shortcuts";

const press = (key: string, held: Partial<Omit<KeyPress, "key">> = {}): KeyPress => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...held,
});

describe("the default shortcuts", () => {
  it("archives with one press of A, and asks twice for Trash and Spam", () => {
    expect(shortcutHint(DEFAULT_SHORTCUTS.archive)).toBe("A");
    expect(shortcutHint(DEFAULT_SHORTCUTS.trash)).toBe("D D");
    expect(shortcutHint(DEFAULT_SHORTCUTS.spam)).toBe("S S");
  });

  it("opens the app used last with ⌘L", () => {
    expect(shortcutHint(DEFAULT_SHORTCUTS.openInApp)).toBe("⌘L");
    expect(commandForPress(DEFAULT_SHORTCUTS, shortcutOfPress(press("l", { metaKey: true }), true))).toBe("openInApp");
  });

  it("leaves it without a key when the person already gave ⌘L to something else", () => {
    const shortcuts = resolveShortcuts({ search: { key: "l", mod: true } });
    expect(shortcuts.search).toEqual({ key: "l", mod: true });
    expect(shortcuts.openInApp).toBeNull();
  });

  it("gives no key two commands, and none a fixed key", () => {
    SHORTCUT_COMMANDS.forEach((command, index) => {
      expect(isAssignable(command.default), command.id).toBe(true);
      const twin = SHORTCUT_COMMANDS.slice(index + 1).find((other) => sameKeys(other.default, command.default));
      expect(twin, command.id).toBeUndefined();
    });
  });
});

describe("shortcutOfPress", () => {
  it("reads letters in either case, with Shift as part of the shortcut", () => {
    expect(shortcutOfPress(press("a"), true)).toEqual({ key: "a" });
    expect(shortcutOfPress(press("A"), true)).toEqual({ key: "a" }); // Caps Lock
    expect(shortcutOfPress(press("A", { shiftKey: true }), true)).toEqual({ key: "a", shift: true });
  });

  it("takes ⌘ on a Mac and Ctrl elsewhere, never the other one or ⌥", () => {
    expect(shortcutOfPress(press("k", { metaKey: true }), true)).toEqual({ key: "k", mod: true });
    expect(shortcutOfPress(press("k", { ctrlKey: true }), false)).toEqual({ key: "k", mod: true });
    expect(shortcutOfPress(press("k", { ctrlKey: true }), true)).toBeNull();
    expect(shortcutOfPress(press("k", { metaKey: true }), false)).toBeNull();
    expect(shortcutOfPress(press("å", { altKey: true }), true)).toBeNull();
  });

  it("ignores Shift for a character that already says it was held, unless ⌘ is held too", () => {
    expect(shortcutOfPress(press("?", { shiftKey: true }), true)).toEqual({ key: "?" });
    expect(shortcutOfPress(press("1", { metaKey: true, shiftKey: true }), true)).toEqual({ key: "1", mod: true, shift: true });
  });

  it("is nothing for a modifier or a named key, and keeps function keys", () => {
    expect(shortcutOfPress(press("Meta", { metaKey: true }), true)).toBeNull();
    expect(shortcutOfPress(press("ArrowDown"), true)).toBeNull();
    expect(shortcutOfPress(press("F5"), true)).toEqual({ key: "F5" });
  });
});

describe("isAssignable", () => {
  it("keeps the fixed keys and the system's ⌘ chords", () => {
    for (const key of ["Escape", "Enter", "Tab", "Backspace", "Delete", " "]) expect(isAssignable({ key }), key).toBe(false);
    for (const key of ["z", "a", "c", "v", "x", "q", "w"]) expect(isAssignable({ key, mod: true }), key).toBe(false);
    expect(isAssignable({ key: "a" })).toBe(true);
    expect(isAssignable({ key: "e", mod: true })).toBe(true);
  });
});

describe("resolveShortcuts and assignShortcut", () => {
  it("saves only what differs from the defaults", () => {
    const changed = assignShortcut({}, "archive", { key: "y" });
    expect(changed).toEqual({ archive: { key: "y" } });
    expect(resolveShortcuts(changed).archive).toEqual({ key: "y" });
    expect(assignShortcut(changed, "archive", { key: "a" })).toEqual({});
  });

  it("takes the keys away from whatever had them", () => {
    expect(shortcutOwner(DEFAULT_SHORTCUTS, "archive", { key: "e" })?.id).toBe("replyAll");
    const changed = assignShortcut({}, "archive", { key: "e" });
    expect(changed).toEqual({ archive: { key: "e" }, replyAll: null });
    const resolved = resolveShortcuts(changed);
    expect(commandForPress(resolved, { key: "e" })).toBe("archive");
    expect(resolved.replyAll).toBeNull();
    // Getting its default back takes the key from Archive.
    expect(assignShortcut(changed, "replyAll", { key: "e" })).toEqual({ archive: null });
  });

  it("can leave a command without a shortcut", () => {
    const changed = assignShortcut({}, "spam", null);
    expect(resolveShortcuts(changed).spam).toBeNull();
    expect(commandForPress(resolveShortcuts(changed), { key: "s" })).toBeNull();
  });

  it("keeps the number of presses as its own choice", () => {
    expect(assignShortcut({}, "archive", { key: "a", twice: true })).toEqual({ archive: { key: "a", twice: true } });
    expect(assignShortcut({}, "trash", { key: "d" })).toEqual({ trash: { key: "d" } });
  });

  it("leaves a default without a shortcut when its key was given to something else", () => {
    const resolved = resolveShortcuts({ compose: { key: "a" } });
    expect(resolved.compose).toEqual({ key: "a" });
    expect(resolved.archive).toBeNull();
  });
});

describe("parseShortcutOverrides", () => {
  it("keeps what is well-formed and drops the rest", () => {
    expect(
      parseShortcutOverrides({
        archive: { key: "y", twice: true },
        spam: null,
        reply: { key: "q", twice: true }, // only the moves can be pressed twice
        forward: { key: "Enter" },
        pin: { key: "z", mod: true },
        compose: "c",
        nothing: { key: "n" },
      }),
    ).toEqual({ archive: { key: "y", twice: true }, spam: null, reply: { key: "q" } });
    expect(parseShortcutOverrides("nope")).toEqual({});
    expect(parseShortcutOverrides(undefined)).toEqual({});
  });
});

describe("shortcutHint", () => {
  it("writes the hint the badges read", () => {
    expect(shortcutHint({ key: "u", mod: true, shift: true })).toBe("⌘⇧U");
    expect(shortcutHint({ key: "," , mod: true })).toBe("⌘,");
    expect(shortcutHint({ key: "d", twice: true })).toBe("D D");
    expect(shortcutHint({ key: "F5" })).toBe("F5");
    expect(shortcutHint(null)).toBeUndefined();
    expect(hintText("⌘K", false)).toBe("Ctrl+K");
    expect(hintText("⌘K", true)).toBe("⌘K");
  });
});
