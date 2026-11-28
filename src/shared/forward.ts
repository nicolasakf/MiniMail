import { composeText } from "./compose-text";
import type { DraftAttachment, ForwardedMessage } from "./types";

const DATA_IMAGE = /(<img\b[^>]*?\ssrc\s*=\s*)(["'])data:(image\/(?:png|jpeg|gif|webp|bmp));base64,([a-z\d+/=\s]+)\2/gi;

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const lines = (text: string): string => escapeHtml(text).replace(/\r?\n/g, "<br>");

/** The plain text of a forward: what was written, then the header block and the original. */
export function forwardText(written: string, forwarded: ForwardedMessage): string {
  return composeText(written, `${forwarded.header}\n\n${forwarded.text}`);
}

/**
 * Turns images written into the HTML as `data:` URLs into attachments referenced by `cid:`, since
 * many mail clients do not show `data:` images. The same image used twice is attached once.
 */
function attachImages(html: string): { html: string; inline: DraftAttachment[] } {
  const ids = new Map<string, string>();
  const inline: DraftAttachment[] = [];
  const replaced = html.replace(DATA_IMAGE, (_match, prefix: string, quote: string, type: string, data: string) => {
    const contentType = type.toLowerCase();
    const contentBase64 = data.replace(/\s+/g, "");
    let contentId = ids.get(contentBase64);
    if (!contentId) {
      contentId = `${crypto.randomUUID()}@minimail.local`;
      ids.set(contentBase64, contentId);
      inline.push({ filename: `image-${inline.length + 1}.${contentType.split("/")[1]}`, contentType, contentBase64, contentId });
    }
    return `${prefix}${quote}cid:${contentId}${quote}`;
  });
  return { html: replaced, inline };
}

/**
 * What a forward of an HTML message is sent as. `writtenHtml` is what the editor made of the user's
 * own words; without it (nothing was formatted, or the CLI wrote the draft) the plain text is used.
 */
export function composeForward(
  written: string,
  writtenHtml: string | undefined,
  forwarded: ForwardedMessage,
): { text: string; html: string; inline: DraftAttachment[] } {
  const above = writtenHtml ?? (written.trim() ? `<div>${lines(written.trimEnd())}</div>` : "");
  const original = attachImages(forwarded.html);
  return {
    text: forwardText(written, forwarded),
    html: `${above}<br><div>${lines(forwarded.header)}</div><br><div>${original.html}</div>`,
    inline: original.inline,
  };
}
