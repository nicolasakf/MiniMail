import type { Node } from "@tiptap/pm/model";

/** Where a signature stands in a message, and whether anything is written around it. */
export interface SignatureBlock {
  from: number;
  to: number;
  blankAbove: boolean;
  blankBelow: boolean;
}

export const isBlankLine = (node: Node): boolean => node.type.name === "paragraph" && node.childCount === 0;

export function blocksOf(doc: Node): Node[] {
  const blocks: Node[] = [];
  doc.forEach((node) => blocks.push(node));
  return blocks;
}

/** The editor may keep an empty line after the last block, so trailing ones do not count. */
function withoutTrailingBlanks(blocks: Node[]): Node[] {
  let end = blocks.length;
  while (end > 0 && isBlankLine(blocks[end - 1]!)) end -= 1;
  return blocks.slice(0, end);
}

/**
 * Finds `signature` (parsed as a document of the same schema) untouched in `doc`: first where the
 * message ends with it, but also above the original text of a forward. Null once any of it was edited.
 */
export function findSignature(doc: Node, signature: Node): SignatureBlock | null {
  const message = blocksOf(doc);
  const block = withoutTrailingBlanks(blocksOf(signature));
  if (block.length === 0) return null;
  for (let start = 0; start + block.length <= message.length; start += 1) {
    if (!block.every((node, index) => node.eq(message[start + index]!))) continue;
    const above = message.slice(0, start);
    const inside = message.slice(start, start + block.length);
    const size = (nodes: Node[]) => nodes.reduce((sum, node) => sum + node.nodeSize, 0);
    return {
      from: size(above),
      to: size(above) + size(inside),
      blankAbove: above.every(isBlankLine),
      blankBelow: message.slice(start + block.length).every(isBlankLine),
    };
  }
  return null;
}
