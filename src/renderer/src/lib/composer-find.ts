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
