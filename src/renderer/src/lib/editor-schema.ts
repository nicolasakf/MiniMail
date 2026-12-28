/** The parts of the editor that decide what a message can hold, shared by the composer and the CLI's draft edits. */
import { Extension } from "@tiptap/core";
import Highlight from "@tiptap/extension-highlight";
import Image from "@tiptap/extension-image";
import { TableKit } from "@tiptap/extension-table";
import { TextStyleKit } from "@tiptap/extension-text-style";
import StarterKit from "@tiptap/starter-kit";

import { MailDesign } from "@/components/mail/mail-design-node";
import { cssColorToHex } from "@/lib/color";
import { highlightStyle } from "@/lib/format-colors";

const Indent = Extension.create({
  name: "mailIndent",
  addGlobalAttributes() {
    return [{
      types: ["paragraph", "heading"],
      attributes: {
        indent: {
          default: 0,
          parseHTML: (element) => Math.min(6, Math.max(0, Math.round((parseInt(element.style.marginLeft, 10) || 0) / 24))),
          renderHTML: ({ indent }) => indent ? { style: `margin-left: ${indent * 24}px` } : {},
        },
      },
    }];
  },
});

/**
 * A highlight that writes its own ink (see `lib/format-colors.ts`): the message is read on a white or a dark page
 * and the plain `color: inherit` of the stock mark would put the reader's text color on the sender's background.
 */
const MailHighlight = Highlight.extend({
  // Above the text style's 101, so the highlight goes around it and a chosen text color wins over the mark's ink.
  priority: 102,
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const color = element.getAttribute("data-color") || element.style.backgroundColor;
          return color ? cssColorToHex(color) ?? color : null;
        },
        renderHTML: (attributes: { color?: string | null }) =>
          attributes.color ? { "data-color": attributes.color, style: highlightStyle(attributes.color) } : {},
      },
    };
  },
});

export const schemaExtensions = [
  StarterKit.configure({
    heading: { levels: [1, 2] },
    code: false,
    codeBlock: false,
    link: { openOnClick: false, enableClickSelection: true, defaultProtocol: "https" },
  }),
  TextStyleKit,
  MailHighlight.configure({ multicolor: true }),
  TableKit,
  MailDesign,
  Image.configure({ allowBase64: true }),
  Indent,
];
