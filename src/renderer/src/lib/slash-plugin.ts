import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";

import type { LucideIcon } from "lucide-react";

import { filterCommands, slashTrigger, stepIndex, type FormatCommand, type SlashItem } from "@/lib/slash-menu";

/** A row the composer adds after the formatting ones (Attach files, a signature): what it shows and what it does. */
export interface SlashExtra extends SlashItem {
  icon: LucideIcon;
  /** What the row does. A row with `children` has none: it opens its submenu instead. */
  run?: () => void;
  /** A submenu (Signature): the row opens it with Enter, Tab, → or a click. */
  children?: readonly SlashExtra[];
}

/**
 * The slash menu's state in the editor. A "/" typed at the start of a line or after a space arms it;
 * it stays armed while the text after the "/" is still a query, and the menu shows while at least one
 * command matches. Moving the cursor away, deleting the "/" or typing a space ends it. Esc closes it
 * and leaves the typed text as it is: it stays closed until that "/" is gone. It is armed only by
 * typing, never by moving the cursor into text that already has a "/".
 */
export interface SlashState {
  /** The typed "/" and what follows it, or null when the menu is not armed. */
  armed: { from: number; query: string } | null;
  /** Where the "/" that Esc closed is, so the same text does not open the menu again. */
  dismissed: number | null;
  /** The highlighted row. */
  index: number;
  /** The highlighted row of the open submenu, or null while no submenu is open. */
  sub: number | null;
}

const IDLE: SlashState = { armed: null, dismissed: null, index: 0, sub: null };

const key = new PluginKey<SlashState>("slashMenu");

type SlashMeta = { dismiss: true } | { index: number } | { sub: number | null };

/** The "/" before the cursor that could open the menu, wherever it came from. */
function triggerBefore(state: EditorState): { from: number; query: string } | null {
  const { selection } = state;
  if (!selection.empty) return null;
  const { $from } = selection;
  if (!$from.parent.isTextblock) return null;
  // A line break counts as the start of a line; any other leaf (an image) as a non-space character.
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, (node) => (node.type.name === "hardBreak" ? "\n" : "￼"));
  const found = slashTrigger(before);
  return found ? { from: $from.start() + found.offset, query: found.query } : null;
}

/** Whether the transaction did nothing but type a "/" at `pos`. */
function typedSlashAt(tr: Transaction, pos: number): boolean {
  const [step] = tr.steps;
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep)) return false;
  const { from, to, slice } = step as ReplaceStep & { from: number; to: number };
  return from === pos && to === pos && slice.content.childCount === 1 && slice.content.firstChild?.isText === true
    && slice.content.firstChild.text === "/";
}

/** The plugin; exported apart from the extension so it can be tried without an editor. */
export function slashPlugin(): Plugin<SlashState> {
  return new Plugin<SlashState>({
    key,
    state: {
      init: () => IDLE,
      apply(tr, previous, _old, state) {
        const meta = tr.getMeta(key) as SlashMeta | undefined;
        if (meta && "dismiss" in meta) return { armed: null, dismissed: previous.armed?.from ?? previous.dismissed, index: 0, sub: null };
        if (meta && "sub" in meta) return { ...previous, sub: meta.sub };
        // Moving to another row of the menu closes a submenu.
        if (meta) return { ...previous, index: meta.index, sub: null };
        const trigger = triggerBefore(state);
        if (!trigger) return IDLE;
        const dismissed = previous.dismissed === null ? null : tr.mapping.map(previous.dismissed);
        if (dismissed === trigger.from) return { armed: null, dismissed, index: 0, sub: null };
        const stillArmed = previous.armed !== null && tr.mapping.map(previous.armed.from) === trigger.from;
        if (!stillArmed && !typedSlashAt(tr, trigger.from)) return IDLE;
        const sameQuery = stillArmed && previous.armed!.query === trigger.query;
        return { armed: trigger, dismissed: null, index: sameQuery ? previous.index : 0, sub: sameQuery ? previous.sub : null };
      },
    },
  });
}

export const SlashMenuExtension = Extension.create<unknown, { extras: readonly SlashExtra[] }>({
  name: "slashMenu",
  // Set by the editor's host on every render; read when the menu is drawn, so a signature saved
  // while the editor is open is in the next "/".
  addStorage: () => ({ extras: [] }),
  addProseMirrorPlugins: () => [slashPlugin()],
});

export function setSlashExtras(editor: Editor, extras: readonly SlashExtra[]): void {
  (editor.storage as unknown as { slashMenu: { extras: readonly SlashExtra[] } }).slashMenu.extras = extras;
}

/** The extra rows this editor's host gave the menu. */
export function slashExtras(editor: Editor): readonly SlashExtra[] {
  return (editor.storage as unknown as { slashMenu?: { extras: readonly SlashExtra[] } }).slashMenu?.extras ?? [];
}

export interface SlashMenuView {
  /** Where the "/" is. */
  from: number;
  query: string;
  items: (FormatCommand | SlashExtra)[];
  /** The highlighted row, always within `items`. */
  index: number;
  /** The open submenu: whose it is, its rows and the highlighted one. */
  sub: { parentId: string; items: readonly SlashExtra[]; index: number } | null;
}

/** Whether a row opens a submenu. */
export function hasChildren(item: FormatCommand | SlashExtra): item is SlashExtra & { children: readonly SlashExtra[] } {
  return "children" in item && (item.children?.length ?? 0) > 0;
}

/** A row the host added, whichever level it is on. */
export function findSlashExtra(editor: Editor, id: string): SlashExtra | undefined {
  for (const extra of slashExtras(editor)) {
    if (extra.id === id) return extra;
    const child = extra.children?.find((item) => item.id === id);
    if (child) return child;
  }
  return undefined;
}

/** What the menu shows: null when it is closed or nothing matches. */
export function slashMenuAt(state: EditorState, extras: readonly SlashExtra[] = []): SlashMenuView | null {
  const slash = key.getState(state);
  if (!slash?.armed) return null;
  const items = filterCommands(slash.armed.query, extras);
  if (!items.length) return null;
  const index = Math.min(slash.index, items.length - 1);
  const parent = items[index]!;
  const sub =
    slash.sub !== null && hasChildren(parent)
      ? { parentId: parent.id, items: parent.children, index: Math.min(slash.sub, parent.children.length - 1) }
      : null;
  return { from: slash.armed.from, query: slash.armed.query, items, index, sub };
}

/** Whether a "/" typed here is still being read as a menu query; ghost text keeps away while it is. */
export function slashArmed(state: EditorState): boolean {
  return Boolean(key.getState(state)?.armed);
}

export function setSlashIndex(editor: Editor, index: number): void {
  editor.view.dispatch(editor.state.tr.setMeta(key, { index }).setMeta("addToHistory", false));
}

/** Opens the highlighted row's submenu on a row, or closes it with null. */
export function setSlashSub(editor: Editor, sub: number | null): void {
  editor.view.dispatch(editor.state.tr.setMeta(key, { sub }).setMeta("addToHistory", false));
}

function closeSlashMenu(editor: Editor): void {
  editor.view.dispatch(editor.state.tr.setMeta(key, { dismiss: true }).setMeta("addToHistory", false));
}

/** Closes the menu if it is showing, for a host that gets Esc before the editor does. */
export function dismissSlashMenu(editor: Editor): boolean {
  if (!slashMenuAt(editor.state, slashExtras(editor))) return false;
  closeSlashMenu(editor);
  return true;
}

/** A chain that has removed the "/query" text and left the cursor where it was; null when the menu is not open. */
export function slashChain(editor: Editor): ReturnType<Editor["chain"]> | null {
  const menu = slashMenuAt(editor.state, slashExtras(editor));
  if (!menu) return null;
  return editor.chain().focus().deleteRange({ from: menu.from, to: editor.state.selection.from });
}

/**
 * The keys the open menu takes: arrows move, Enter and Tab apply, Esc closes. Everything else, and
 * every key with a modifier, goes on to the editor as usual. True when the key was used here, so it
 * reaches nothing else (a newline, a send, the composer's Esc).
 */
export function handleSlashKey(
  editor: Editor,
  event: KeyboardEvent,
  apply: (id: string) => void,
): boolean {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return false;
  const menu = slashMenuAt(editor.state, slashExtras(editor));
  if (!menu) return false;
  const used = () => {
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  // A submenu has the keys while it is open: arrows move in it, ← or Esc close it, Enter and Tab apply its row.
  if (menu.sub) {
    switch (event.key) {
      case "ArrowDown":
      case "ArrowUp":
        if (event.shiftKey) return false;
        setSlashSub(editor, stepIndex(menu.sub.index, menu.sub.items.length, event.key === "ArrowDown" ? 1 : -1));
        return used();
      case "Enter":
      case "Tab":
        if (event.shiftKey) return false;
        apply(menu.sub.items[menu.sub.index]!.id);
        return used();
      case "ArrowLeft":
      case "Escape":
        setSlashSub(editor, null);
        return used();
      default:
        return false;
    }
  }
  const current = menu.items[menu.index]!;
  switch (event.key) {
    case "ArrowDown":
    case "ArrowUp":
      if (event.shiftKey) return false;
      setSlashIndex(editor, stepIndex(menu.index, menu.items.length, event.key === "ArrowDown" ? 1 : -1));
      return used();
    case "ArrowRight":
      if (event.shiftKey || !hasChildren(current)) return false;
      setSlashSub(editor, 0);
      return used();
    case "Enter":
    case "Tab":
      if (event.shiftKey) return false;
      if (hasChildren(current)) setSlashSub(editor, 0);
      else apply(current.id);
      return used();
    case "Escape":
      closeSlashMenu(editor);
      return used();
    default:
      return false;
  }
}
