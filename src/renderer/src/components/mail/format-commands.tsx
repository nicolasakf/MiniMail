import type { ChainedCommands, Editor } from "@tiptap/core";
import {
  Bold, Eraser, Heading1, Heading2, Italic, Link2, List, ListOrdered, Minus, Quote, Strikethrough, Underline,
  type LucideIcon,
} from "lucide-react";

import { findSlashExtra, slashChain } from "@/lib/slash-plugin";
import { FORMAT_COMMANDS, type FormatId } from "@/lib/slash-menu";

/** The icon of each formatting command: the toolbar and the slash menu show the same. */
export const FORMAT_ICONS: Record<FormatId, LucideIcon> = {
  bold: Bold,
  italic: Italic,
  underline: Underline,
  strike: Strikethrough,
  link: Link2,
  bulletList: List,
  orderedList: ListOrdered,
  quote: Quote,
  heading: Heading1,
  subheading: Heading2,
  divider: Minus,
  clear: Eraser,
};

/**
 * What each command does, as a step added to a chain. Link has no step: it opens the link panel
 * (see `applyFormat`). The toolbar and the slash menu both run these.
 */
export function formatChain(chain: ChainedCommands, id: FormatId): ChainedCommands {
  switch (id) {
    case "bold": return chain.toggleBold();
    case "italic": return chain.toggleItalic();
    case "underline": return chain.toggleUnderline();
    case "strike": return chain.toggleStrike();
    case "bulletList": return chain.toggleBulletList();
    case "orderedList": return chain.toggleOrderedList();
    case "quote": return chain.toggleBlockquote();
    case "heading": return chain.setHeading({ level: 1 });
    case "subheading": return chain.setHeading({ level: 2 });
    case "divider": return chain.setHorizontalRule();
    case "clear": return chain.unsetAllMarks().clearNodes().resetAttributes("paragraph", "indent");
    case "link": return chain;
  }
}

/**
 * Runs a row of the slash menu: the "/query" text goes first, then the formatting is applied, or the
 * extra the composer added (Attach files, a signature) runs.
 */
export function applySlashFormat(editor: Editor, id: string, openLink: () => void): void {
  const chain = slashChain(editor);
  if (!chain) return;
  const extra = findSlashExtra(editor, id);
  if (extra) {
    if (!extra.run) return;
    chain.run();
    extra.run();
    return;
  }
  if (!FORMAT_COMMANDS.some((command) => command.id === id)) return;
  if (id === "link") {
    chain.run();
    openLink();
  } else {
    formatChain(chain, id as FormatId).run();
  }
}
