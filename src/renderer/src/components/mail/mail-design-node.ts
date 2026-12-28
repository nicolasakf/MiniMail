import { Node } from "@tiptap/core";

import { DESIGN_TABLE } from "@/lib/mail-design";

const FLIP = "var(--mail-design-flip, none)";

function tableOf(html: string): HTMLElement {
  const template = document.createElement("template");
  template.innerHTML = html;
  return document.importNode(template.content.firstElementChild as HTMLElement, true);
}

/**
 * A designed table (`lib/mail-design.ts`) as one block that is selected, moved or deleted whole, and changed as
 * HTML. The editor only ever parses what `cleanEditorHtml` returned, so the HTML held here is already sanitized.
 */
export const MailDesign = Node.create({
  name: "mailDesign",
  group: "block",
  atom: true,

  addAttributes() {
    return { html: { default: "", rendered: false } };
  },

  parseHTML() {
    // Before the editor's own table, which would take it apart.
    return [{ tag: DESIGN_TABLE, priority: 100, getAttrs: (element) => ({ html: element.outerHTML }) }];
  },

  renderHTML({ node }) {
    return tableOf(node.attrs.html as string);
  },

  renderText() {
    return "";
  },

  addNodeView() {
    return ({ node }) => {
      // In a shadow root the app's own styles for tables, links and images do not reach it, so it looks as sent.
      const dom = document.createElement("div");
      dom.className = "mail-design";
      const table = tableOf(node.attrs.html as string);
      // A click selects the block instead of opening a link in it.
      table.style.pointerEvents = "none";
      // The dark theme flips its colors as it does a message's, and its images back to their own (`globals.css`).
      table.style.filter = FLIP;
      for (const image of table.querySelectorAll("img")) image.style.filter = FLIP;
      dom.attachShadow({ mode: "open" }).append(table);
      return { dom };
    };
  },
});
