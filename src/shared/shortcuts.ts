/**
 * The keyboard shortcuts the person can change (Settings, Shortcuts). One list of commands: the app's key
 * handlers, the hints in tooltips and menus and the settings page all come from it. Only what differs
 * from the defaults is saved (`UiPrefs.shortcuts`).
 */

/** One shortcut: a key, and what is held or repeated with it. */
export interface Shortcut {
  /** The key as `KeyboardEvent.key` names it, letters in lower case. */
  key: string;
  /** ⌘ on a Mac, Ctrl elsewhere. */
  mod?: boolean;
  shift?: boolean;
  /** Has to be pressed twice to act. */
  twice?: boolean;
}

export type ShortcutGroup = "mail" | "navigation" | "app";

export const SHORTCUT_GROUPS: readonly { id: ShortcutGroup; title: string }[] = [
  { id: "mail", title: "Mail" },
  { id: "navigation", title: "Navigation" },
  { id: "app", title: "App" },
];

const COMMANDS = [
  { id: "reply", group: "mail", label: "Reply", default: { key: "r" } },
  { id: "replyAll", group: "mail", label: "Reply all", default: { key: "e" } },
  { id: "forward", group: "mail", label: "Forward", default: { key: "f" } },
  { id: "pin", group: "mail", label: "Pin or unpin", default: { key: "p" } },
  { id: "toggleRead", group: "mail", label: "Mark as read or unread", default: { key: "u" } },
  { id: "moveToInbox", group: "mail", label: "Move to Inbox", default: { key: "i" } },
  { id: "archive", group: "mail", label: "Archive", default: { key: "a" }, confirmable: true },
  { id: "trash", group: "mail", label: "Move to Trash", default: { key: "d", twice: true }, confirmable: true },
  { id: "spam", group: "mail", label: "Report spam", default: { key: "s", twice: true }, confirmable: true },
  { id: "snooze", group: "mail", label: "Snooze", default: { key: "h" } },
  { id: "menu", group: "mail", label: "Open menu", default: { key: "/" } },
  { id: "next", group: "navigation", label: "Next conversation", default: { key: "j" } },
  { id: "previous", group: "navigation", label: "Previous conversation", default: { key: "k" } },
  { id: "open", group: "navigation", label: "Open conversation", default: { key: "o" } },
  { id: "dashboard", group: "navigation", label: "Dashboard", default: { key: "1", mod: true } },
  { id: "inboxFolder", group: "navigation", label: "Inbox", default: { key: "2", mod: true } },
  { id: "draftsFolder", group: "navigation", label: "Drafts", default: { key: "3", mod: true } },
  { id: "sentFolder", group: "navigation", label: "Sent", default: { key: "4", mod: true } },
  { id: "compose", group: "app", label: "Compose", default: { key: "c" } },
  { id: "search", group: "app", label: "Search", default: { key: "k", mod: true } },
  { id: "find", group: "app", label: "Find in conversation", default: { key: "f", mod: true } },
  { id: "unreadOnly", group: "app", label: "Show unread only", default: { key: "u", mod: true } },
  { id: "markAllRead", group: "app", label: "Mark all as read", default: { key: "u", mod: true, shift: true } },
  { id: "settings", group: "app", label: "Settings", default: { key: ",", mod: true } },
  { id: "openInApp", group: "app", label: "Open in last used app", default: { key: "l", mod: true } },
] as const satisfies readonly { id: string; group: ShortcutGroup; label: string; default: Shortcut; confirmable?: boolean }[];

export type ShortcutId = (typeof COMMANDS)[number]["id"];

export interface ShortcutCommand {
  id: ShortcutId;
  group: ShortcutGroup;
  label: string;
  default: Shortcut;
  /** A move the person can ask to press twice. */
  confirmable?: boolean;
}

export const SHORTCUT_COMMANDS: readonly ShortcutCommand[] = COMMANDS;

/** What each command answers to now; null is no shortcut. */
export type Shortcuts = Readonly<Record<ShortcutId, Shortcut | null>>;

/** What the person changed from the defaults. */
export type ShortcutOverrides = Partial<Record<ShortcutId, Shortcut | null>>;

/** Keys with a fixed meaning (moving, opening, leaving, deleting, pressing a button): they cannot be given away. */
const FIXED_KEYS: ReadonlySet<string> = new Set([
  "Escape", "Enter", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Backspace", "Delete", " ",
]);

/**
 * Keys that keep their meaning with ⌘ / Ctrl: undo, select all, the clipboard, quit, close, hide, minimize,
 * reload, the next match of a find, and zoom.
 */
const FIXED_MOD_KEYS: ReadonlySet<string> = new Set(["z", "a", "c", "v", "x", "q", "w", "h", "m", "r", "g", "0", "+", "-", "="]);

/** A letter in either case, in any alphabet: its Shift is part of the shortcut, since the character alone does not say. */
const isLetter = (key: string): boolean => key.toLowerCase() !== key.toUpperCase();
const isFunctionKey = (key: string): boolean => /^F([1-9]|1[0-2])$/.test(key);

/** Whether this key, with or without ⌘ / Ctrl, may be a shortcut. */
export function isAssignable(shortcut: Shortcut): boolean {
  const { key, mod } = shortcut;
  if (FIXED_KEYS.has(key)) return false;
  if (!(key.length === 1 || isFunctionKey(key))) return false;
  return !(mod && FIXED_MOD_KEYS.has(key));
}

export interface KeyPress {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

/**
 * The shortcut a keystroke spells, or null when it cannot be one (⌥, the other platform's modifier, a
 * modifier on its own, a named key). A character such as "?" already says whether Shift was held, so
 * Shift counts only for letters, function keys and together with ⌘ / Ctrl.
 */
export function shortcutOfPress(press: KeyPress, isMac: boolean): Shortcut | null {
  if (press.altKey || (isMac ? press.ctrlKey : press.metaKey)) return null;
  const mod = isMac ? press.metaKey : press.ctrlKey;
  if (!(press.key.length === 1 || isFunctionKey(press.key))) return null;
  const key = press.key.length === 1 && isLetter(press.key) ? press.key.toLowerCase() : press.key;
  const shift = press.shiftKey && (mod || isLetter(key) || isFunctionKey(key));
  return { key, ...(mod ? { mod } : {}), ...(shift ? { shift } : {}) };
}

/** The same keys, however many times they have to be pressed. */
export function sameKeys(a: Shortcut, b: Shortcut): boolean {
  return a.key === b.key && Boolean(a.mod) === Boolean(b.mod) && Boolean(a.shift) === Boolean(b.shift);
}

export function sameShortcut(a: Shortcut | null, b: Shortcut | null): boolean {
  if (a === null || b === null) return a === b;
  return sameKeys(a, b) && Boolean(a.twice) === Boolean(b.twice);
}

/** Whether a keystroke (from `shortcutOfPress`) is this command's shortcut. */
export function matchesShortcut(shortcut: Shortcut | null, press: Shortcut | null): boolean {
  return shortcut !== null && press !== null && sameKeys(shortcut, press);
}

/** The command a keystroke is the shortcut of, or null. */
export function commandForPress(shortcuts: Shortcuts, press: Shortcut | null): ShortcutId | null {
  if (!press) return null;
  return SHORTCUT_COMMANDS.find(({ id }) => matchesShortcut(shortcuts[id], press))?.id ?? null;
}

/**
 * The defaults with the person's changes. One key never does two things: a default whose key the person
 * gave to something else (a command added in a later version, say) is left without a shortcut.
 */
export function resolveShortcuts(overrides: ShortcutOverrides = {}): Shortcuts {
  const taken: Shortcut[] = [];
  const claim = (shortcut: Shortcut | null): Shortcut | null => {
    if (!shortcut || taken.some((other) => sameKeys(other, shortcut))) return null;
    taken.push(shortcut);
    return shortcut;
  };
  const result = {} as Record<ShortcutId, Shortcut | null>;
  // The person's own choices claim their keys first.
  for (const { id } of SHORTCUT_COMMANDS) if (overrides[id] !== undefined) result[id] = claim(overrides[id]);
  for (const command of SHORTCUT_COMMANDS) if (overrides[command.id] === undefined) result[command.id] = claim(command.default);
  return result;
}

export const DEFAULT_SHORTCUTS: Shortcuts = resolveShortcuts({});

/** The command other than `id` that these keys belong to, or null. */
export function shortcutOwner(shortcuts: Shortcuts, id: ShortcutId, shortcut: Shortcut): ShortcutCommand | null {
  return SHORTCUT_COMMANDS.find((command) => command.id !== id && matchesShortcut(shortcuts[command.id], shortcut)) ?? null;
}

/** The changes to save once `id` answers to `shortcut`. Whatever else had those keys is left without a shortcut. */
export function assignShortcut(overrides: ShortcutOverrides, id: ShortcutId, shortcut: Shortcut | null): ShortcutOverrides {
  const next: ShortcutOverrides = { ...overrides };
  const owner = shortcut ? shortcutOwner(resolveShortcuts(overrides), id, shortcut) : null;
  if (owner) next[owner.id] = null;
  next[id] = shortcut;
  // A choice that says what the default says is not kept, so a later change of the default applies.
  for (const command of SHORTCUT_COMMANDS) {
    const chosen = next[command.id];
    if (chosen !== undefined && sameShortcut(chosen, command.default)) delete next[command.id];
  }
  return next;
}

/** The saved changes in a stored value: unknown commands and keys that cannot be shortcuts are left out. */
export function parseShortcutOverrides(value: unknown): ShortcutOverrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  const entries = value as Record<string, unknown>;
  const result: ShortcutOverrides = {};
  for (const command of SHORTCUT_COMMANDS) {
    if (!Object.hasOwn(entries, command.id)) continue;
    const entry = entries[command.id];
    if (entry === null) {
      result[command.id] = null;
      continue;
    }
    if (typeof entry !== "object") continue;
    const { key, mod, shift, twice } = entry as Record<string, unknown>;
    if (typeof key !== "string") continue;
    const shortcut: Shortcut = {
      key,
      ...(mod === true ? { mod: true } : {}),
      ...(shift === true ? { shift: true } : {}),
      ...(twice === true && command.confirmable ? { twice: true } : {}),
    };
    if (isAssignable(shortcut)) result[command.id] = shortcut;
  }
  return result;
}

const KEY_NAMES: Record<string, string> = { " ": "Space" };

/**
 * A shortcut as the hint badges read it: "A", "D D", "⇧R", "⌘⇧U". "⌘" stands for the platform's command
 * key. Undefined for no shortcut, so it can be passed straight to a tooltip's `hint`.
 */
export function shortcutHint(shortcut: Shortcut | null): string | undefined {
  if (!shortcut) return undefined;
  const key = KEY_NAMES[shortcut.key] ?? (shortcut.key.length === 1 ? shortcut.key.toUpperCase() : shortcut.key);
  const once = `${shortcut.mod ? "⌘" : ""}${shortcut.shift ? "⇧" : ""}${key}`;
  return shortcut.twice ? `${once} ${once}` : once;
}

/** A hint written out as plain text: "Ctrl+" in place of "⌘" off the Mac. */
export function hintText(hint: string, isMac: boolean): string {
  return isMac ? hint : hint.replaceAll("⌘", "Ctrl+");
}
