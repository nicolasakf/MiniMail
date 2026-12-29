import type { Editor } from "@tiptap/core";

/** What is highlighted in the editor, as plain text: a new line between blocks and at line breaks, images left out. */
export function selectedText(editor: Editor): string {
  const { from, to } = editor.state.selection;
  return editor.state.doc.textBetween(from, to, "\n", (leaf) => (leaf.type.name === "hardBreak" ? "\n" : ""));
}
