/**
 * A designed table: one that lays a signature out (a logo beside a name) rather than showing rows of data. It
 * is marked as mail does it, with `role="presentation"`, and kept exactly as written: the editor shows it as one
 * block and sending adds nothing to it. Any other table is the editor's own, with its borders and padding.
 */
export const DESIGN_ATTRIBUTE = 'role="presentation"';
export const DESIGN_TABLE = `table[${DESIGN_ATTRIBUTE}]`;

/**
 * Which tables count as designed: `marked`, only those that say so; `guess`, also those written without the
 * spacing or border of a data table, for HTML the person gives as a signature; `none`, for what is pasted.
 */
export type DesignTables = "marked" | "guess" | "none";

/** Attributes kept only in a designed table. */
export const DESIGN_ATTRIBUTES = ["role", "cellpadding", "cellspacing", "border", "align", "valign", "bgcolor"];

/** Colors, lengths and keywords. A bracket is only allowed for a color, so no `url()`, `var()` or `calc()`. */
const VALUE = /^(?:rgba?\([\d.,% /]+\)|[\w#%. -])+$/i;
const DISPLAY = /^(?:block|inline|inline-block)$/;

const SIDES = ["top", "right", "bottom", "left"];
const sides = (name: string) => SIDES.map((side) => `${name}-${side}`);

/** Each property, with the ones that stand in for it when they differ from side to side. */
const STYLES: readonly (readonly [name: string, parts: readonly string[], pattern: RegExp])[] = [
  ["margin", sides("margin"), VALUE],
  ["padding", sides("padding"), VALUE],
  ["border", sides("border"), VALUE],
  ["border-radius", [], VALUE],
  ["border-collapse", [], VALUE],
  ["border-spacing", [], VALUE],
  ["width", [], VALUE],
  ["min-width", [], VALUE],
  ["max-width", [], VALUE],
  ["height", [], VALUE],
  ["display", [], DISPLAY],
  ["vertical-align", [], VALUE],
  ["line-height", [], VALUE],
  ["letter-spacing", [], VALUE],
  ["white-space", [], VALUE],
  ["text-transform", [], VALUE],
  ["text-decoration", [], VALUE],
];

/** The layout declarations a designed table keeps, besides the text formatting any message keeps. */
export function designStyle(read: (property: string) => string): string[] {
  return STYLES.flatMap(([name, parts, pattern]) => {
    const names = read(name).trim() ? [name] : parts;
    return names.flatMap((property) => {
      const value = read(property).trim();
      return pattern.test(value) ? [`${property}: ${value}`] : [];
    });
  });
}

const isDesigned = (table: Element, which: DesignTables): boolean =>
  which !== "none" && (/^(?:presentation|none)$/i.test(table.getAttribute("role") ?? "")
    || (which === "guess" && ["border", "cellpadding", "cellspacing"].some((name) => table.getAttribute(name) === "0")));

/** Marks the designed tables of sanitized HTML and takes their attributes off everything else. */
export function markDesignTables(content: DocumentFragment, which: DesignTables): void {
  // Outer tables come first, so one inside a designed table is already part of it.
  for (const table of content.querySelectorAll("table")) {
    if (table.parentElement?.closest(DESIGN_TABLE)) continue;
    if (isDesigned(table, which)) table.setAttribute("role", "presentation");
    else table.removeAttribute("role");
  }
  for (const element of content.querySelectorAll("*")) {
    if (element.closest(DESIGN_TABLE)) {
      // The line breaks between rows and cells of written HTML; the block is compared as text.
      if (!/^(?:TABLE|THEAD|TBODY|TFOOT|TR)$/.test(element.tagName)) continue;
      for (const child of Array.from(element.childNodes)) {
        if (child.nodeType === Node.TEXT_NODE && !child.textContent?.trim()) child.remove();
      }
    } else {
      for (const name of DESIGN_ATTRIBUTES) element.removeAttribute(name);
    }
  }
}
