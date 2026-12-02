import { isAssignable, type Shortcut } from "./shortcuts";

/** A shortcut written the way `parseShortcutText` reads it: `a`, `shift+a`, `cmd+shift+u`, `d d`, `space`. */
export function formatShortcutText(shortcut: Shortcut): string {
  const key = shortcut.key === " " ? "space" : shortcut.key.length === 1 ? shortcut.key.toLowerCase() : shortcut.key.toLowerCase();
  const once = [shortcut.mod ? "cmd" : "", shortcut.shift ? "shift" : "", key].filter(Boolean).join("+");
  return shortcut.twice ? `${once} ${once}` : once;
}

/** Words for keys that `KeyboardEvent.key` spells with a symbol or a name. */
const KEY_WORDS: Readonly<Record<string, string>> = { space: " ", spacebar: " " };

/**
 * A shortcut written as text: `a`, `shift+a`, `cmd+shift+u`, `ctrl+k`, `f5`, `space`. `cmd`, `ctrl`, `mod` and `⌘` all mean the
 * platform's command key. Adding `twice` (or writing the key as `d d`) asks for a press that has to be given twice, which only
 * some commands allow (`confirmable`). The error says what is wrong, for whoever typed it.
 */
export function parseShortcutText(text: string, confirmable: boolean): { shortcut: Shortcut } | { error: string } {
  const words = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { error: "Say which keys: for example a, shift+a, cmd+shift+u, d d, none or default" };
  let twice = false;
  if (words.length === 2 && words[0] === words[1]) {
    twice = true;
    words.pop();
  } else if (words.length === 2 && words[1] === "twice") {
    twice = true;
    words.pop();
  }
  if (words.length !== 1) return { error: `"${text.trim()}" is not a shortcut. Write it like cmd+shift+u, or d d for a key pressed twice` };
  const parts = words[0]!.split("+").filter(Boolean);
  let mod = false;
  let shift = false;
  let key: string | null = null;
  for (const part of parts) {
    if (part === "cmd" || part === "ctrl" || part === "mod" || part === "⌘" || part === "command" || part === "control") mod = true;
    else if (part === "shift" || part === "⇧") shift = true;
    else if (key === null) key = part;
    else return { error: `"${text.trim()}" has more than one key. Write it like cmd+shift+u` };
  }
  if (key === null) return { error: `"${text.trim()}" names no key. Write it like cmd+shift+u` };
  key = KEY_WORDS[key] ?? (/^f\d+$/.test(key) ? key.toUpperCase() : key);
  const shortcut: Shortcut = { key, ...(mod ? { mod: true } : {}), ...(shift ? { shift: true } : {}), ...(twice ? { twice: true } : {}) };
  if (!isAssignable(shortcut)) return { error: `${shortcut.key === " " ? "Space" : key} cannot be a shortcut${mod ? " with the command key" : ""}: it keeps its own meaning` };
  if (twice && !confirmable) return { error: "This command cannot be set to a key pressed twice" };
  return { shortcut };
}
