import type { Editor, TiptapEditorHTMLElement } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";

import { findOffsets, matchLength } from "@shared/find-text";

/** Where a word was found in the message being written, as positions of the editor's document. */
export interface DocMatch {
  from: number;
  to: number;
}

/**
 * Every match of `query` in the text of the document, one block at a time (a word never runs from one paragraph
 * into the next), across bold, links and other marks. Ignores case and accents, as the conversation's find does.
 */
export function docMatches(doc: Node, query: string): DocMatch[] {
  const length = matchLength(query);
  const matches: DocMatch[] = [];
  if (length === 0) return matches;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    // One character for each image or line break, so an offset in the text is an offset in the block.
    const text = node.textBetween(0, node.content.size, undefined, "\n");
    // +1 steps into the block.
    for (const at of findOffsets(text, query)) matches.push({ from: pos + 1 + at, to: pos + 1 + at + length });
    return false;
  });
  return matches;
}

/** The painted range of a match, in the editor's page. */
export function matchRange(editor: Editor, { from, to }: DocMatch): Range {
  const start = editor.view.domAtPos(from, 1);
  const end = editor.view.domAtPos(to, -1);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/** The editor of the message being written under `root`, when a composer is drawn there. */
export function composerEditor(root: Element | null): Editor | null {
  const editor = root?.querySelector<TiptapEditorHTMLElement>("[data-composer] .mail-editor")?.editor;
  return editor && !editor.isDestroyed ? editor : null;
}

const CLOSE_FIND = "mail:close-find";

/**
 * Asks the conversation a composer is written in to close its find bar, so Esc closes that before the composer.
 * True when there was one to close.
 */
export function closedConversationFind(composer: Element | null): boolean {
  return composer !== null && !composer.dispatchEvent(new CustomEvent(CLOSE_FIND, { bubbles: true, cancelable: true }));
}

/** The conversation's side of `closedConversationFind`, listening while its bar is open. */
export function onCloseFind(root: Element, close: () => void): () => void {
  const listener = (event: Event) => {
    event.preventDefault();
    close();
  };
  root.addEventListener(CLOSE_FIND, listener);
  return () => root.removeEventListener(CLOSE_FIND, listener);
}
