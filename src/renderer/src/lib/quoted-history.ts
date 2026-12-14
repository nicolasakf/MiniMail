import type { MessageDetail } from "@shared/types";

/**
 * The quoted history of a message (what it replies to), found so the conversation can fold it under an
 * ellipsis like the composer does. Only history that ends the message is folded: a reply written under
 * the quote, or between its parts, stays in view, and a message that is only quoted text is shown whole.
 */

/** The class of the element that holds the quoted part of an HTML message. */
export const QUOTE_CLASS = "minimail-quote";

// ---------------------------------------------------------------------------------------------
// Plain text
// ---------------------------------------------------------------------------------------------

const QUOTED_LINE = /^\s*>/;
/** "On Mon, 1 Dec 2026 at 10:00, Ann <ann@x.com> wrote:" and the same in the languages mail clients write it in. */
const ATTRIBUTION_END = /(?:wrote|a écrit|escribió|schrieb|escreveu|scrisse|skrev|schreef)\s*:?\s*$/i;
const ATTRIBUTION_START = /^\s*(?:on|le|el|am|em|il|op|den)\s/i;
const ORIGINAL_MESSAGE = /^\s*-{3,}\s*(?:original message|message d'origine|mensaje original|ursprüngliche nachricht)\s*-{3,}\s*$/i;
const OUTLOOK_RULE = /^\s*_{10,}\s*$/;
const HEADER_FROM = /^\s*(?:from|de|von)\s*:/i;

export interface QuotedSplit {
  /** What the sender wrote. */
  text: string;
  /** The history under it, as it was written. */
  quoted: string;
}

/** Splits the trailing quoted history from a plain-text message; null when there is none to fold. */
export function splitQuotedText(text: string): QuotedSplit | null {
  const lines = text.split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end -= 1;
  if (end === 0) return null;

  let start = -1;
  // History without "> " marks: an Outlook header block, from its first line to the end.
  for (let index = 0; index < end; index += 1) {
    const original = ORIGINAL_MESSAGE.test(lines[index]) || (OUTLOOK_RULE.test(lines[index]) && HEADER_FROM.test(lines[index + 1] ?? ""));
    if (original) {
      start = index;
      break;
    }
  }
  // Lines starting with ">" at the end, with blank lines among them.
  if (start < 0 && QUOTED_LINE.test(lines[end - 1])) {
    start = end - 1;
    for (let index = end - 1; index >= 0; index -= 1) {
      if (QUOTED_LINE.test(lines[index])) start = index;
      else if (lines[index].trim() !== "") break;
    }
    // "On ... wrote:" sits right above the first quoted line, wrapped onto a second line at times.
    let above = start - 1;
    while (above >= 0 && lines[above].trim() === "" && start - above <= 2) above -= 1;
    if (above >= 0 && ATTRIBUTION_END.test(lines[above])) {
      start = above;
      if (!ATTRIBUTION_START.test(lines[above]) && above > 0 && ATTRIBUTION_START.test(lines[above - 1])) start = above - 1;
    }
  }
  if (start < 0) return null;

  const written = lines.slice(0, start).join("\n").trimEnd();
  // A message that is only history is shown as it is.
  if (written.trim() === "") return null;
  return { text: written, quoted: lines.slice(start, end).join("\n") };
}

// ---------------------------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------------------------

/** Elements that hold the whole quoted history (the reply client's own wrapper). */
const HOLDERS = [
  "blockquote.gmail_quote",
  "div.gmail_quote",
  "blockquote[type='cite']",
  ".yahoo_quoted",
  ".protonmail_quote",
  "#mail-app-auto-quote",
  "#OLK_SRC_BODY_SECTION",
  "blockquote#qt",
].join(",");

/** Elements that open the quoted history: they and everything after them in the same parent are the history. */
const OPENERS = ["#appendonsend", "#divRplyFwdMsg", ".moz-cite-prefix"].join(",");

/** The sender's own words tell a forward from a reply: the forwarded message is the content, not history. */
const FORWARD = /^\s*(?:-{2,}\s*forwarded message|begin forwarded message|-{2,}\s*message transféré|-{2,}\s*weitergeleitete nachricht)/i;
const PRECEDING_ATTRIBUTION_LENGTH = 300;

const NOT_CONTENT = new Set(["STYLE", "SCRIPT", "TEMPLATE", "NOSCRIPT", "HEAD", "TITLE", "META", "LINK"]);
const MEDIA = new Set(["IMG", "SVG", "VIDEO", "PICTURE", "CANVAS", "AUDIO"]);
const INVISIBLE = /[\s ​-‏⁠﻿]/g;

function isTrackingPixel(element: Element): boolean {
  const small = (name: string) => {
    const value = Number.parseInt(element.getAttribute(name) ?? "", 10);
    return Number.isFinite(value) && value <= 2;
  };
  return element.tagName.toUpperCase() === "IMG" && (small("width") || small("height"));
}

/** Whether `node` shows anything a reader sees: text, a picture. The folded history does not count. */
function showsContent(node: Node): boolean {
  if (node.nodeType === 3) return (node.nodeValue ?? "").replace(INVISIBLE, "") !== "";
  // An element, or the content of a template.
  if (node.nodeType !== 1 && node.nodeType !== 11) return false;
  if (node.nodeType === 1) {
    const element = node as Element;
    const tag = element.tagName.toUpperCase();
    if (NOT_CONTENT.has(tag) || element.classList.contains(QUOTE_CLASS)) return false;
    if (MEDIA.has(tag)) return !isTrackingPixel(element);
  }
  for (let child = node.firstChild; child; child = child.nextSibling) if (showsContent(child)) return true;
  return false;
}

/** Whether anything is shown after `node` in the document (not counting the history already folded). */
function contentAfter(node: Node, root: Node): boolean {
  for (let current: Node | null = node; current && current !== root; current = current.parentNode) {
    for (let sibling = current.nextSibling; sibling; sibling = sibling.nextSibling) if (showsContent(sibling)) return true;
  }
  return false;
}

function isInside(node: Node, ancestors: ReadonlySet<Node>, root: Node): boolean {
  for (let current = node.parentNode; current && current !== root; current = current.parentNode) {
    if (ancestors.has(current)) return true;
  }
  return false;
}

const BLOCK_TAGS = new Set(["DIV", "P", "BLOCKQUOTE", "PRE", "TABLE", "UL", "OL"]);

/**
 * Whether a quote's first line is "On ... wrote:". Such a quote is a reply's history even without a class
 * or `type="cite"` to say so: MiniMail's own replies were sent that way, and so are other clients'.
 */
export function opensWithAttribution(quote: Node): boolean {
  let line = "";
  // True once the first line is over: at a line break, or where a block ends after some words.
  const read = (node: Node): boolean => {
    if (node.nodeType === 3) {
      line += node.nodeValue ?? "";
      return line.length > PRECEDING_ATTRIBUTION_LENGTH;
    }
    if (node.nodeType !== 1) return false;
    const tag = (node as Element).tagName.toUpperCase();
    if (NOT_CONTENT.has(tag)) return false;
    if (tag === "BR") return line.trim() !== "";
    for (let child = node.firstChild; child; child = child.nextSibling) if (read(child)) return true;
    return BLOCK_TAGS.has(tag) && line.trim() !== "";
  };
  for (let child = quote.firstChild; child; child = child.nextSibling) if (read(child)) break;
  const first = line.trim();
  return first.length <= PRECEDING_ATTRIBUTION_LENGTH && ATTRIBUTION_START.test(first) && ATTRIBUTION_END.test(first);
}

function isForward(element: Element): boolean {
  return FORWARD.test(element.textContent ?? "");
}

/** The nodes of one piece of history: the holder, or the opener with what follows it. */
function nodesOf(element: Element, opener: boolean, taken: ReadonlySet<Node>): Node[] {
  if (opener) {
    // Outlook on the web puts a rule above the header block.
    const before = element.previousElementSibling;
    const nodes: Node[] = before?.tagName.toUpperCase() === "HR" && element.id === "divRplyFwdMsg" && !taken.has(before) ? [before] : [];
    for (let current: Node | null = element; current; current = current.nextSibling) nodes.push(current);
    return nodes;
  }
  const nodes: Node[] = [];
  // "On ... wrote:" can stand in a line of its own above the quote (Fastmail, Thunderbird).
  const before = element.previousElementSibling;
  if (element.tagName.toUpperCase() === "BLOCKQUOTE" && before && !taken.has(before)) {
    const text = (before.textContent ?? "").trim();
    if (text.length > 0 && text.length <= PRECEDING_ATTRIBUTION_LENGTH && ATTRIBUTION_END.test(text)) nodes.push(before);
  }
  nodes.push(element);
  return nodes;
}

/**
 * Wraps the quoted history that ends a message in elements of class `QUOTE_CLASS` and returns them
 * (none when the message has no history, is a forward, or would be left empty). `root` is the body of
 * a frame or the content of a template; nothing is removed, so the history can be shown again.
 */
export function foldQuotedHtml(root: ParentNode & Node): Element[] {
  const document_ = root.ownerDocument ?? (root as Document);
  // Whatever the sender put under this name is theirs to hide with; it must not be taken for the fold.
  for (const element of root.querySelectorAll(`.${QUOTE_CLASS}`)) element.classList.remove(QUOTE_CLASS);

  // The pieces of history, in reading order. One inside another (a quote of a quote) is part of the outer one.
  const taken = new Set<Node>();
  const groups: Node[][] = [];
  for (const element of root.querySelectorAll(`${HOLDERS},${OPENERS},blockquote`)) {
    if (taken.has(element) || isInside(element, taken, root)) continue;
    const opener = element.matches(OPENERS);
    // A bare blockquote can be the sender's own quotation: only one that says who wrote it is history.
    if (!opener && !element.matches(HOLDERS) && !opensWithAttribution(element)) continue;
    if (!opener && isForward(element)) continue;
    const nodes = nodesOf(element, opener, taken);
    for (const node of nodes) taken.add(node);
    groups.push(nodes);
  }

  // From the end: history counts only while nothing shown comes after it.
  const wrappers: Element[] = [];
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const nodes = groups[index];
    if (contentAfter(nodes[nodes.length - 1], root)) break;
    const wrapper = document_.createElement("div");
    wrapper.className = QUOTE_CLASS;
    nodes[0].parentNode?.insertBefore(wrapper, nodes[0]);
    for (const node of nodes) wrapper.appendChild(node);
    wrappers.unshift(wrapper);
  }

  // A message that is only history is shown whole.
  if (wrappers.length > 0 && !showsContent(root)) {
    for (const wrapper of wrappers) {
      while (wrapper.firstChild) wrapper.parentNode?.insertBefore(wrapper.firstChild, wrapper);
      wrapper.remove();
    }
    return [];
  }
  return wrappers;
}

// ---------------------------------------------------------------------------------------------
// A message
// ---------------------------------------------------------------------------------------------

const quotedTextOf = new WeakMap<object, string>();

/**
 * The words of the history a conversation folds away in this message ("" when it folds none), for
 * the conversation's search, which opens the history when the word is only there. Reads the HTML
 * in an inert template: nothing runs and nothing is loaded.
 */
export function quotedText(message: Pick<MessageDetail, "html" | "text">): string {
  const known = quotedTextOf.get(message);
  if (known !== undefined) return known;
  let quoted = "";
  if (message.html) {
    const template = document.createElement("template");
    template.innerHTML = message.html;
    quoted = foldQuotedHtml(template.content)
      .map((element) => element.textContent ?? "")
      .join("\n");
  } else {
    quoted = splitQuotedText(message.text ?? "")?.quoted ?? "";
  }
  quotedTextOf.set(message, quoted);
  return quoted;
}
