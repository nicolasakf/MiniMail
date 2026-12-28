/**
 * Formatting written from the CLI, turned into what the composer itself would hold, so what the person sees is what
 * goes out. It needs a page to parse HTML.
 */
import { generateHTML, generateJSON } from "@tiptap/core";

import { DraftRefusal } from "@shared/draft-passage";

import { schemaExtensions } from "@/lib/editor-schema";
import { cleanEditorHtml, plainBody } from "@/lib/rich-compose";

export interface DraftText {
  /** `html` as the editor holds it. It may only show the images in `images`, the ones the draft already had. */
  normalize(html: string, images: ReadonlySet<string>): string;
  /** The plain text that goes out beside the HTML. */
  plain(html: string): string;
}

export const draftText: DraftText = {
  normalize(html, images) {
    // Parsed inert, so looking for images loads none.
    const template = document.createElement("template");
    template.innerHTML = html;
    // A new image would load from a stranger's server, or carry a file past the check on attachments.
    if (Array.from(template.content.querySelectorAll("img")).some((image) => !images.has(image.getAttribute("src") ?? ""))) {
      throw new DraftRefusal("An image cannot be added in the text. Attach the file with --attach instead.");
    }
    return generateHTML(generateJSON(cleanEditorHtml(html, true), schemaExtensions), schemaExtensions);
  },
  plain: plainBody,
};
