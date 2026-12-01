import { useSyncExternalStore } from "react";

import { assignShortcut, resolveShortcuts, type Shortcut, type ShortcutId, type ShortcutOverrides, type Shortcuts } from "@shared/shortcuts";

import { savedPref, savePref, subscribePref } from "@/lib/saved-prefs";

const subscribe = (listener: () => void) => subscribePref("shortcuts", listener);

/** Resolved once per saved value, however many rows ask. */
let cached: { from: ShortcutOverrides; shortcuts: Shortcuts } | null = null;

function snapshot(): Shortcuts {
  const from = savedPref("shortcuts");
  if (!cached || cached.from !== from) cached = { from, shortcuts: resolveShortcuts(from) };
  return cached.shortcuts;
}

/** What each command answers to now (Settings, Shortcuts); a change shows everywhere at once. */
export function useShortcuts(): Shortcuts {
  return useSyncExternalStore(subscribe, snapshot);
}

/** Gives a command other keys, or none; whatever else had them is left without. */
export function setShortcut(id: ShortcutId, shortcut: Shortcut | null): void {
  savePref("shortcuts", assignShortcut(savedPref("shortcuts"), id, shortcut));
}

export function resetShortcuts(): void {
  savePref("shortcuts", {});
}
