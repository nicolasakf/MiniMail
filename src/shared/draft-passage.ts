/**
 * Changing part of a draft from the CLI. The agent reads a draft with links (and pasted images) shown as
 * placeholders, so what it writes back is matched against that and the placeholders are turned back into what
 * they stand for. Everything here is string work; the formatting is in `draft-markup.ts`.
 */
import { LINK, linkPlaceholder, trimLink } from "./mask-links";

/** Why a draft was not changed, said to the caller as it is. */
export class DraftRefusal extends Error {}

/** The line under which a plain-text forward keeps the original. */
export const FORWARD_MARKER = "---------- Forwarded message ----------";

export const notFoundMessage =
  "That passage is not in the text of the draft, so nothing was changed. Copy it exactly from `draft show`, formatting marks included; the quoted original below a reply or forward cannot be changed.";
export const repeatedMessage = (count: number) =>
  `That passage is in the draft ${count} times, so nothing was changed. Give more of the text around it, so that it matches once.`;

/**
 * Plain text as paragraphs, one per line. A blank line is an empty paragraph, not one holding a
 * line break: with a break in it the editor never counts a blank message as empty, so its
 * placeholder stays hidden.
 */
export function plainEditorHtml(text: string): string {
  return text.split(/\r?\n/).map((line) => `<p>${escapeHtml(line)}</p>`).join("");
}

export function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const IMAGE = /data:image\/(?:png|jpeg|gif|webp);base64,[a-z\d+/]+={0,2}/gi;

/** A part of the source that is shown as a placeholder. `from`/`to` are in the source, `start`/`end` in the shown text. */
export interface Hidden {
  placeholder: string;
  original: string;
  from: number;
  to: number;
  start: number;
  end: number;
}

/** A draft as the CLI is shown it: links as `[link host]` when the person keeps them hidden, pasted images as `[image 1]`. */
export function maskDraft(source: string, hideLinks: boolean): { text: string; hidden: Hidden[] } {
  const found = [...source.matchAll(IMAGE)].map((match, index) => ({
    from: match.index,
    to: match.index + match[0].length,
    placeholder: `[image ${index + 1}]`,
  }));
  if (hideLinks) {
    for (const match of source.matchAll(LINK)) {
      const link = trimLink(match[0]);
      found.push({ from: match.index, to: match.index + link.length, placeholder: linkPlaceholder(link) });
    }
  }
  found.sort((a, b) => a.from - b.from);
  let text = "";
  let copied = 0;
  const hidden: Hidden[] = [];
  for (const { from, to, placeholder } of found) {
    if (from < copied) continue;
    text += source.slice(copied, from);
    hidden.push({ placeholder, original: source.slice(from, to), from, to, start: text.length, end: text.length + placeholder.length });
    text += placeholder;
    copied = to;
  }
  return { text: text + source.slice(copied), hidden };
}

export const placeholderPattern = (hideLinks: boolean): RegExp =>
  hideLinks ? /\[(?:link [^\]\n]*|image \d+)\]/g : /\[image \d+\]/g;

/**
 * Puts back what the placeholders in `written` stand for, taken from what they replaced. Refuses a placeholder
 * that stands for nothing there, or for several different things when it cannot be told which is meant.
 */
export function restoreHidden(written: string, hidden: readonly Hidden[], hideLinks: boolean): string {
  const counts = new Map<string, number>();
  for (const [placeholder] of written.matchAll(placeholderPattern(hideLinks))) counts.set(placeholder, (counts.get(placeholder) ?? 0) + 1);
  const values = new Map<string, string[]>();
  for (const [placeholder, count] of counts) {
    const originals = hidden.filter((item) => item.placeholder === placeholder).map((item) => item.original);
    const distinct = new Set(originals);
    if (distinct.size === 0) {
      throw new DraftRefusal(`${placeholder} stands for something hidden that is not in the text being replaced, so nothing was changed. Keep it where it was, or write the full address.`);
    }
    if (distinct.size > 1 && originals.length !== count) {
      throw new DraftRefusal(`${placeholder} stands for several different addresses here, so it cannot be told which is meant. Nothing was changed: change a smaller passage that leaves them alone.`);
    }
    values.set(placeholder, distinct.size === 1 ? Array(count).fill(originals[0]) : originals);
  }
  return written.replace(placeholderPattern(hideLinks), (placeholder) => values.get(placeholder)!.shift()!);
}

/** The images an HTML draft already holds: the only ones an HTML written from the CLI may keep. */
export function imageSources(html: string): Set<string> {
  return new Set([...html.matchAll(/<img\b[^>]*?\bsrc\s*=\s*"([^"]*)"/gi)].map((match) => match[1]!.replaceAll("&amp;", "&")));
}

/**
 * The one place where `find` is shown in `source`: its range there, and what is hidden inside it. `limit` leaves
 * out what starts at or after it (the original under a forward).
 */
export function locatePassage(source: string, find: string, options: { hideLinks: boolean; limit?: number }): { from: number; to: number; inside: Hidden[] } {
  const { text, hidden } = maskDraft(source, options.hideLinks);
  /** Where a position of the shown text is in the source, or null inside a placeholder. */
  const at = (position: number): number | null => {
    let shift = 0;
    for (const item of hidden) {
      if (position <= item.start) break;
      if (position < item.end) return null;
      shift = item.to - item.end;
    }
    return position + shift;
  };
  const limit = options.limit ?? source.length;
  const matches: number[] = [];
  for (let index = text.indexOf(find); find && index >= 0; index = text.indexOf(find, index + 1)) {
    const start = at(index);
    if (start === null || start < limit) matches.push(index);
  }
  if (matches.length === 0) throw new DraftRefusal(notFoundMessage);
  if (matches.length > 1) throw new DraftRefusal(repeatedMessage(matches.length));
  const start = matches[0]!;
  const end = start + find.length;
  const from = at(start);
  const to = at(end);
  if (from === null || to === null) throw new DraftRefusal("That passage cuts a hidden link or image in half, so nothing was changed. Include all of its placeholder, or none of it.");
  return { from, to, inside: hidden.filter((item) => item.start >= start && item.end <= end) };
}
