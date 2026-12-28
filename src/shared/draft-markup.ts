/**
 * The text of a draft as the CLI writes and reads it: the composer's own typing shortcuts (Markdown), with HTML
 * tags for what they lack (underline, colors, fonts, tables). A new line is a new line, as in the composer.
 * String work only; `lib/editor-html.ts` then puts the HTML through the editor's own rules.
 */
import { escapeHtml, FORWARD_MARKER, locatePassage, plainEditorHtml, restoreHidden } from "./draft-passage";
import { LINK } from "./mask-links";

const BLOCK_TAGS = "p|ul|ol|li|blockquote|hr|table|thead|tbody|tfoot|tr|td|th|colgroup|col|div|h[1-6]|pre|center";
const INLINE_TAGS = "a|b|strong|i|em|u|s|strike|del|mark|span|br|img|code|font|sup|sub|small";
/** A tag the composer knows of. Anything else in angle brackets, like <anna@example.com>, is text. */
const TAG = new RegExp(`</?(?:${BLOCK_TAGS}|${INLINE_TAGS})(?=[\\s/>])[^<>]*>`, "gi");
const BLOCK_SPLIT = new RegExp(`(</?(?:${BLOCK_TAGS})(?=[\\s/>])[^<>]*>)`, "gi");
const BLOCK_START = /^\s*<(p|ul|ol|blockquote|table|h[1-6]|hr|div|pre|center)(?=[\s/>])/i;
const LIST_LINE = /^([ \t]*)([-*+]|\d{1,9}\.)[ \t]+(.*)$/;
const HEADING_LINE = /^(#{1,2})[ \t]+(.*)$/;
const QUOTE_LINE = /^>[ \t]?(.*)$/;
const RULE_LINE = /^(?:---|\*\*\*|___)[ \t]*$/;
const MARKDOWN_LINK = /\[([^[\]]+)\]\(((?:https?:\/\/|mailto:)[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)\)/g;
const EMAIL = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g;

// ---------------------------------------------------------------------------------------------
// Writing: Markdown and HTML to HTML
// ---------------------------------------------------------------------------------------------

/** One line's formatting, or one stretch of an HTML block's text. */
function inline(text: string): string {
  const kept: string[] = [];
  const keep = (value: string) => `\u0000${kept.push(value) - 1}\u0000`;
  let out = text
    // Before the tags, so that `\<u>` stays as typed.
    .replace(/\\([\\`*_{}[\]()#+\-.!~=<>|])/g, (_match, character: string) => keep(escapeHtml(character)))
    .replace(TAG, keep)
    .replace(/&(?:#\d+|#x[\da-f]+|[a-z]+\d*);/gi, keep)
    .replace(MARKDOWN_LINK, (_match, label: string, url: string) => `${keep(`<a href="${url.replaceAll('"', "%22")}">`)}${label}${keep("</a>")}`)
    // An underscore or asterisk inside an address is part of it.
    .replace(LINK, (match) => {
      const url = match.replace(/[.,;:!?)\]}*_~=]+$/, "");
      return keep(escapeHtml(url)) + match.slice(url.length);
    })
    .replace(EMAIL, (match) => keep(escapeHtml(match)));
  out = escapeHtml(out)
    .replace(/\*\*(?!\s)(.+?)(?<!\s)\*\*/g, "<strong>$1</strong>")
    .replace(/(?<![\p{L}\p{N}_])__(?!\s)(.+?)(?<!\s)__(?![\p{L}\p{N}_])/gu, "<strong>$1</strong>")
    .replace(/(?<![\p{L}\p{N}*])\*(?![\s*])([^*]+?)(?<![\s*])\*(?![\p{L}\p{N}*])/gu, "<em>$1</em>")
    .replace(/(?<![\p{L}\p{N}_])_(?![\s_])([^_]+?)(?<![\s_])_(?![\p{L}\p{N}_])/gu, "<em>$1</em>")
    .replace(/~~(?!\s)(.+?)(?<!\s)~~/g, "<s>$1</s>")
    .replace(/(?<!=)==(?![\s=])(.+?)(?<![\s=])==(?!=)/g, "<mark>$1</mark>");
  // What was kept can itself hold something kept earlier.
  for (let pass = 0; pass < 3 && out.includes("\u0000"); pass += 1) out = out.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => kept[Number(index)]!);
  return out;
}

interface ListLine {
  indent: number;
  ordered: boolean;
  number: number;
  text: string;
}

function listLine(line: string): ListLine | null {
  const match = LIST_LINE.exec(line);
  if (!match) return null;
  const ordered = /\d/.test(match[2]!);
  return { indent: match[1]!.replaceAll("\t", "  ").length, ordered, number: ordered ? Number.parseInt(match[2]!, 10) : 1, text: match[3]! };
}

function listHtml(items: readonly ListLine[]): string {
  let at = 0;
  const build = (): string => {
    const { indent, ordered, number } = items[at]!;
    let out = "";
    while (at < items.length && items[at]!.indent === indent && items[at]!.ordered === ordered) {
      let item = `<p>${inline(items[at]!.text)}</p>`;
      at += 1;
      while (at < items.length && items[at]!.indent > indent) item += build();
      out += `<li>${item}</li>`;
    }
    return ordered ? `<ol${number !== 1 ? ` start="${number}"` : ""}>${out}</ol>` : `<ul>${out}</ul>`;
  };
  let html = "";
  while (at < items.length) html += build();
  return html;
}

export function markupToHtml(text: string): string {
  const lines = text.split(/\r?\n/);
  let html = "";
  for (let at = 0; at < lines.length; ) {
    const line = lines[at]!;
    const block = BLOCK_START.exec(line);
    if (block) {
      // An HTML block goes on until its own tag closes; the line breaks of its source are not text.
      const tag = block[1]!.toLowerCase();
      const count = (value: string, closing: boolean) => (value.match(new RegExp(`<${closing ? "/" : ""}${tag}(?=[\\s/>])`, "gi")) ?? []).length;
      let source = line;
      at += 1;
      while (tag !== "hr" && at < lines.length && count(source, false) > count(source, true)) source += `\n${lines[at++]!}`;
      html += source
        .replace(/>\s*\n\s*</g, "><")
        .replace(/\n/g, " ")
        .split(BLOCK_SPLIT)
        .map((part, index) => (index % 2 ? part : inline(part)))
        .join("");
      continue;
    }
    if (listLine(line)) {
      const items: ListLine[] = [];
      for (let item = listLine(line); item; item = at < lines.length ? listLine(lines[at]!) : null) {
        items.push(item);
        at += 1;
      }
      html += listHtml(items);
      continue;
    }
    if (QUOTE_LINE.test(line)) {
      let quoted = "";
      while (at < lines.length && QUOTE_LINE.test(lines[at]!)) quoted += `<p>${inline(QUOTE_LINE.exec(lines[at++]!)![1]!)}</p>`;
      html += `<blockquote>${quoted}</blockquote>`;
      continue;
    }
    const heading = HEADING_LINE.exec(line);
    if (heading) html += `<h${heading[1]!.length}>${inline(heading[2]!)}</h${heading[1]!.length}>`;
    else if (RULE_LINE.test(line)) html += "<hr>";
    else html += `<p>${inline(line)}</p>`;
    at += 1;
  }
  return html;
}

/** `text` as formatting, or null when there is none in it and it can stay a plain draft. */
export function formattedHtml(text: string): string | null {
  const html = markupToHtml(text);
  return html === plainEditorHtml(text) ? null : html;
}

/** `text` written so that it is read back exactly as typed. */
export function escapeMarkup(text: string): string {
  return text
    .split("\n")
    .map((line) =>
      line
        .split(new RegExp(`(${LINK.source})`, "gi"))
        .map((part, index) => (index % 2 ? part : part.replace(/[\\*_~=[\]<]/g, "\\$&")))
        .join("")
        .replace(/^(\s*)([-+#>])/, "$1\\$2")
        .replace(/^(\s*\d+)\./, "$1\\."),
    )
    .join("\n");
}

// ---------------------------------------------------------------------------------------------
// Reading: the editor's HTML to Markdown and HTML
// ---------------------------------------------------------------------------------------------

interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Child[];
  /** Where it is in the source. */
  start: number;
  end: number;
}

type Child = Element | { text: string; start: number; end: number };

const VOID = new Set(["br", "hr", "img", "col", "wbr", "input", "meta"]);
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00a0" };

const decode = (text: string) =>
  text.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] !== "#") return ENTITIES[name.toLowerCase()] ?? whole;
    const point = name[1]?.toLowerCase() === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
    return point > 0 && point < 0x110000 ? String.fromCodePoint(point) : whole;
  });

/** HTML as a browser writes it (the editor's own, or a sanitized signature): no DOM is needed to walk it. */
function parseHtml(html: string): Element {
  const root: Element = { tag: "", attrs: {}, children: [], start: 0, end: html.length };
  const open = [root];
  const token = /<!--[\s\S]*?-->|<(\/?)([a-z][\w-]*)((?:[^<>"']|"[^"]*"|'[^']*')*)>/gi;
  let from = 0;
  const textUpTo = (to: number) => {
    if (to > from) open.at(-1)!.children.push({ text: decode(html.slice(from, to)), start: from, end: to });
  };
  for (let match = token.exec(html); match; match = token.exec(html)) {
    textUpTo(match.index);
    from = token.lastIndex;
    const [, closing, name, rest = ""] = match;
    if (!name) continue;
    const tag = name.toLowerCase();
    if (closing) {
      const at = open.map((element) => element.tag).lastIndexOf(tag);
      if (at > 0) for (const element of open.splice(at)) element.end = from;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const attribute of rest.matchAll(/([^\s"'/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+)))?/g)) {
      attrs[attribute[1]!.toLowerCase()] = decode(attribute[2] ?? attribute[3] ?? attribute[4] ?? "");
    }
    const element: Element = { tag, attrs, children: [], start: match.index, end: from };
    open.at(-1)!.children.push(element);
    if (!VOID.has(tag)) open.push(element);
  }
  textUpTo(html.length);
  for (const element of open.slice(1)) element.end = html.length;
  return root;
}

const style = (element: Element, name: string): string =>
  new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "i").exec(element.attrs["style"] ?? "")?.[1]?.trim() ?? "";

/** `rgb(1, 2, 3)` and `#010203` are the same color, and the second is what a person writes. */
function hexColor(value: string): string {
  const rgb = /^rgb\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*\)$/i.exec(value);
  return rgb ? `#${rgb.slice(1).map((part) => Number(part).toString(16).padStart(2, "0")).join("")}` : value.toLowerCase();
}

const highlightColor = (mark: Element) => hexColor(mark.attrs["data-color"] || style(mark, "background-color"));

const spanStyle = (span: Element): string =>
  ["color", "background-color", "font-family", "font-size"]
    .flatMap((name) => {
      // A font name's quotes are the same whichever kind they are.
      const value = style(span, name).replaceAll('"', "'");
      return value ? [`${name}: ${name.endsWith("color") ? hexColor(value) : value}`] : [];
    })
    .join("; ");

const MARKS: Record<string, string> = { strong: "bold", b: "bold", em: "italic", i: "italic", u: "underline", s: "strike", strike: "strike", del: "strike" };

/** Each character with the formatting on it, to tell whether two writings of a line look the same. */
function look(children: readonly Child[], marks: readonly string[] = []): string[] {
  return children.flatMap((child) => {
    if ("text" in child) return Array.from(child.text.replaceAll("\u00a0", " "), (character) => `${character}|${[...marks].sort().join(",")}`);
    if (child.tag === "br") return ["\n|"];
    if (child.tag === "img") return [`img ${child.attrs["src"] ?? ""}|`];
    const mine = [...marks];
    if (MARKS[child.tag]) mine.push(MARKS[child.tag]!);
    if (child.tag === "a") mine.push(`link ${child.attrs["href"] ?? ""}`);
    if (child.tag === "mark") mine.push(`highlight ${highlightColor(child)}`);
    if (child.tag === "span" && spanStyle(child)) mine.push(spanStyle(child));
    return look(child.children, mine);
  });
}

interface Form {
  /** Every mark as an HTML tag, for what Markdown cannot say at that place. */
  tags: boolean;
  /** Characters that would be read as formatting get a backslash. */
  escape: boolean;
}

function writeInline(children: readonly Child[], form: Form, source: string): string {
  return children
    .map((child) => {
      if ("text" in child) {
        const text = child.text.replaceAll("\u00a0", " ");
        return form.escape ? escapeMarkup(` ${text}`).slice(1) : text;
      }
      const inner = () => writeInline(child.children, form, source);
      const wrapped = (mark: string, tag: string) => (form.tags ? `<${tag}>${inner()}</${tag}>` : `${mark}${inner()}${mark}`);
      switch (child.tag) {
        case "br":
          return "<br>";
        case "strong":
        case "b":
          return wrapped("**", "strong");
        case "em":
        case "i":
          return wrapped("_", "em");
        case "s":
        case "strike":
        case "del":
          return wrapped("~~", "s");
        case "u":
          return `<u>${inner()}</u>`;
        case "a": {
          const href = child.attrs["href"] ?? "";
          return form.tags || !href ? `<a href="${href.replaceAll('"', "%22")}">${inner()}</a>` : `[${inner()}](${href})`;
        }
        case "mark": {
          const color = highlightColor(child);
          if (color) return `<mark style="background-color: ${color}">${inner()}</mark>`;
          return wrapped("==", "mark");
        }
        case "span": {
          const styles = spanStyle(child);
          return styles ? `<span style="${styles}">${inner()}</span>` : inner();
        }
        default:
          return source.slice(child.start, child.end);
      }
    })
    .join("");
}

/** A line's text in the plainest writing that reads back the same. */
function writeLine(children: readonly Child[], source: string): string {
  const wanted = JSON.stringify(look(children));
  let line = "";
  for (const form of [{ tags: false, escape: false }, { tags: false, escape: true }, { tags: true, escape: true }]) {
    line = writeInline(children, form, source);
    if (JSON.stringify(look(parseHtml(inline(line)).children)) === wanted) break;
  }
  return line;
}

const styled = (element: Element) => Boolean(style(element, "margin-left") || style(element, "text-align"));
const elements = (element: Element): Element[] => element.children.filter((child): child is Element => !("text" in child));
const onlyElements = (element: Element) => element.children.every((child) => !("text" in child) || !child.text.trim());

/** A list as `- item` lines, or null when an item holds more than a line and lists under it. */
function writeList(list: Element, depth: number, source: string): string[] | null {
  if (!onlyElements(list)) return null;
  const start = Number(list.attrs["start"] ?? 1);
  const lines: string[] = [];
  for (const [index, item] of elements(list).entries()) {
    const [first, ...rest] = elements(item);
    if (item.tag !== "li" || !onlyElements(item) || first?.tag !== "p" || styled(first)) return null;
    lines.push(`${"  ".repeat(depth)}${list.tag === "ol" ? `${start + index}.` : "-"} ${writeLine(first.children, source)}`);
    for (const under of rest) {
      const nested = under.tag === "ul" || under.tag === "ol" ? writeList(under, depth + 1, source) : null;
      if (!nested) return null;
      lines.push(...nested);
    }
  }
  return lines;
}

function writeBlock(block: Element, source: string): string {
  const raw = () => source.slice(block.start, block.end);
  if (styled(block)) return raw();
  switch (block.tag) {
    case "p": {
      const line = writeLine(block.children, source);
      // A line that only starts like a list, a heading or a quote gets a backslash, so it stays a line.
      if (markupToHtml(line).startsWith("<p>")) return line;
      return /^\s*\d+\./.test(line) ? line.replace(".", "\\.") : line.replace(/^(\s*)/, "$1\\");
    }
    case "h1":
    case "h2":
      return `${"#".repeat(Number(block.tag[1]))} ${writeLine(block.children, source)}`;
    case "ul":
    case "ol":
      return writeList(block, 0, source)?.join("\n") ?? raw();
    case "blockquote": {
      const lines = elements(block);
      if (!onlyElements(block) || lines.some((line) => line.tag !== "p" || styled(line))) return raw();
      return lines.map((line) => `> ${writeLine(line.children, source)}`).join("\n");
    }
    case "hr":
      return "---";
    default:
      return raw();
  }
}

/** The blocks of a draft's HTML, each with its source and how the CLI writes it. */
function blocksOf(html: string): { html: string; markup: string }[] {
  return parseHtml(html).children.map((child) => {
    const source = html.slice(child.start, child.end);
    return { html: source, markup: "text" in child ? source : writeBlock(child, html) };
  });
}

export function htmlToMarkup(html: string): string {
  return blocksOf(html).map((block) => block.markup).join("\n");
}

/** The text of HTML that is nothing but plain lines, or null when it holds any formatting. */
export function plainTextOf(html: string): string | null {
  const lines: string[] = [];
  for (const block of parseHtml(html).children) {
    if ("text" in block || block.tag !== "p" || Object.keys(block.attrs).length > 0 || block.children.some((child) => !("text" in child))) return null;
    lines.push(block.children.map((child) => ("text" in child ? child.text : "")).join(""));
  }
  return lines.join("\n");
}

/**
 * `html` with the one passage of its text, as `draft show` gives it, replaced. Only the blocks the passage
 * touches are read again; the others stay exactly as they were. The original under a forward is left alone.
 */
export function replaceInHtml(html: string, find: string, replacement: string, hideLinks: boolean, literal = false): string {
  const blocks = blocksOf(html);
  let shown = "";
  const spans = blocks.map((block, index) => {
    if (index > 0) shown += "\n";
    const from = shown.length;
    shown += block.markup;
    return { from, to: shown.length };
  });
  const marker = shown.indexOf(FORWARD_MARKER);
  const found = locatePassage(shown, find.replace(/\r\n?/g, "\n"), { hideLinks, limit: marker < 0 ? shown.length : marker });
  const first = spans.findLastIndex((span) => span.from <= found.from);
  const last = spans.findIndex((span) => span.to >= found.to);
  // Placeholders are put back before the escaping, which would hide their brackets.
  const restored = restoreHidden(replacement.replace(/\r\n?/g, "\n"), found.inside, hideLinks);
  const written = literal ? escapeMarkup(restored) : restored;
  const segment = (shown.slice(spans[first]!.from, found.from) + written + shown.slice(found.to, spans[last]!.to))
    .split("\n")
    // A list item whose words were all taken out goes with them.
    .filter((line) => !/^\s*(?:[-*+]|\d+\.)\s*$/.test(line))
    .join("\n");
  const source = (from: number, to?: number) => blocks.slice(from, to).map((block) => block.html).join("");
  return source(0, first) + (segment ? markupToHtml(segment) : "") + source(last + 1);
}
