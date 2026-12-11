/**
 * The slash menu of the message editor: typing "/" at the start of a line or after a space offers
 * the formatting the editor can write and the sent HTML can carry. This file is the part that needs
 * no editor: what the commands are, when a "/" counts as a trigger, and how a query filters them.
 * The icons and what each command does are in `components/mail/format-commands.tsx`, which the
 * toolbar shares; the keys and the state are in `slash-plugin.ts`.
 */

/**
 * Every command, in the toolbar's order. Code and a third heading level are left out on purpose:
 * the editor's schema and the HTML the composer sends (`rich-compose.ts`) have neither.
 */
export const FORMAT_COMMANDS = [
  { id: "bold", label: "Bold", keywords: ["strong"] },
  { id: "italic", label: "Italic", keywords: ["emphasis"] },
  { id: "underline", label: "Underline", keywords: [] },
  { id: "strike", label: "Strikethrough", keywords: ["strike", "cross out", "delete"] },
  { id: "link", label: "Link", keywords: ["url", "hyperlink"] },
  { id: "bulletList", label: "Bullet list", keywords: ["bulleted list", "unordered", "ul", "points"] },
  { id: "orderedList", label: "Numbered list", keywords: ["ordered", "ol", "numbers", "1."] },
  { id: "quote", label: "Quote", keywords: ["blockquote", "citation"] },
  { id: "heading", label: "Heading", keywords: ["h1", "heading 1", "title", "large"] },
  { id: "subheading", label: "Subheading", keywords: ["h2", "heading 2", "subtitle", "medium"] },
  { id: "divider", label: "Divider", keywords: ["horizontal rule", "hr", "line", "separator"] },
  { id: "clear", label: "Clear formatting", keywords: ["plain", "remove formatting", "reset", "eraser"] },
] as const;

export type FormatId = (typeof FORMAT_COMMANDS)[number]["id"];
export type FormatCommand = (typeof FORMAT_COMMANDS)[number];

/**
 * A row of the menu: a formatting command, or an extra the composer adds after them (Attach files, a
 * signature). Extras come with the menu's host, so the pure parts only need to know how to find them.
 */
export interface SlashItem {
  id: string;
  label: string;
  keywords: readonly string[];
}

/** The label the toolbar and the menu both show. */
export function formatLabel(id: FormatId): string {
  return FORMAT_COMMANDS.find((command) => command.id === id)!.label;
}

export interface SlashTrigger {
  /** Where the "/" is in the text before the cursor. */
  offset: number;
  /** What was typed after it. */
  query: string;
}

/**
 * Whether the text before the cursor ends in a "/" that opens the menu: at the start of the line or
 * right after whitespace, and followed only by letters, digits and the like. Inside a word, a URL
 * or an address ("a/b", "https://x", "me@x.com/y") it is just a slash, and a space or a second
 * slash after the query ends it.
 */
export function slashTrigger(textBefore: string): SlashTrigger | null {
  const match = /(^|\s)\/([^\s/]*)$/.exec(textBefore);
  if (!match) return null;
  return { offset: match.index + match[1]!.length, query: match[2]! };
}

/** How well a command answers a query: lower is better, null is no match. */
function rank(command: SlashItem, query: string): number | null {
  const label = command.label.toLowerCase();
  if (label.startsWith(query)) return 0;
  if (label.split(" ").some((word) => word.startsWith(query))) return 1;
  const keywords = command.keywords.map((keyword) => keyword.toLowerCase());
  if (keywords.some((keyword) => keyword.startsWith(query))) return 2;
  if (label.includes(query)) return 3;
  if (keywords.some((keyword) => keyword.includes(query))) return 4;
  return null;
}

/**
 * The commands a query leaves, best first and otherwise in the toolbar's order, the extras last; all of
 * them for an empty query.
 */
export function filterCommands<Extra extends SlashItem = never>(query: string, extras: readonly Extra[] = []): (FormatCommand | Extra)[] {
  const needle = query.trim().toLowerCase();
  const all: readonly (FormatCommand | Extra)[] = [...FORMAT_COMMANDS, ...extras];
  if (!needle) return [...all];
  return all.flatMap((command, index) => {
    const score = rank(command, needle);
    return score === null ? [] : [{ command, score, index }];
  })
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map(({ command }) => command);
}

/** The next highlighted row for an arrow key, wrapping around at either end. */
export function stepIndex(index: number, count: number, direction: 1 | -1): number {
  if (count <= 0) return 0;
  return (index + direction + count) % count;
}
