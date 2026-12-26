/**
 * The edges of a scrolling part fade out while there is more to scroll to in that direction (top once scrolled down,
 * bottom while more is below, left and right the same), and show solid again at the ends. This marks the part with
 * `data-fade` (a list of edges: `t b l r`, empty when it scrolls but sits at both ends); the mask itself is drawn in
 * `styles/globals.css`, so a mask needs no theme color. Parts opt out with `data-no-fade`.
 *
 * Which parts: those whose class says they scroll (`overflow-y-auto` ...), plus `.scroll-fade` for one that scrolls
 * through a style sheet. Like `lib/scrollbars.ts` it is installed once and needs nothing from the parts.
 *
 * A part that is itself a plate (a menu, a suggestion list: it draws an outer shadow) never fades: the mask clips
 * everything outside the part's box, so it would cut the shadow off and the plate would look flatter than the
 * others. Its edge stays crisp; the scrollbar says there is more.
 */

export type FadeEdges = { top: boolean; bottom: boolean; left: boolean; right: boolean };

export type ScrollMetrics = {
  scrollTop: number;
  scrollLeft: number;
  scrollHeight: number;
  scrollWidth: number;
  clientHeight: number;
  clientWidth: number;
  /** Whether the part scrolls up and down / sideways (its `overflow`), not merely has content spilling out. */
  scrollsY: boolean;
  scrollsX: boolean;
  /** Whether the part draws a shadow outside its box, which a mask would cut off (see `drawsOuterShadow`). */
  outerShadow?: boolean;
};

/**
 * Whether a computed `box-shadow` has a layer outside the box (anything not `inset`). The layers are split at the
 * commas that are not inside a color function such as `rgb(...)`.
 */
export function drawsOuterShadow(boxShadow: string): boolean {
  if (!boxShadow || boxShadow === "none") return false;
  const layers: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < boxShadow.length; i++) {
    const char = boxShadow[i];
    if (char === "(") depth++;
    else if (char === ")") depth--;
    else if (char === "," && depth === 0) {
      layers.push(boxShadow.slice(start, i));
      start = i + 1;
    }
  }
  layers.push(boxShadow.slice(start));
  return layers.some((layer) => layer.trim() !== "" && !/\binset\b/.test(layer));
}

/** Sub-pixel sizes round differently in each property, so less than this is not "more to scroll". */
const TOLERANCE_PX = 1;

/** Which edges have more to scroll to; `null` when the part does not scroll at all. */
export function fadeEdges(m: ScrollMetrics): FadeEdges | null {
  if (m.outerShadow) return null;
  const y = m.scrollsY && m.scrollHeight - m.clientHeight > TOLERANCE_PX;
  const x = m.scrollsX && m.scrollWidth - m.clientWidth > TOLERANCE_PX;
  if (!y && !x) return null;
  return {
    top: y && m.scrollTop > TOLERANCE_PX,
    bottom: y && m.scrollTop + m.clientHeight < m.scrollHeight - TOLERANCE_PX,
    left: x && m.scrollLeft > TOLERANCE_PX,
    right: x && m.scrollLeft + m.clientWidth < m.scrollWidth - TOLERANCE_PX,
  };
}

/** The value of `data-fade`: the faded edges as `t b l r` letters, `""` for a scrolling part with none. */
export function fadeToken(edges: FadeEdges | null): string | null {
  if (!edges) return null;
  return [edges.top && "t", edges.bottom && "b", edges.left && "l", edges.right && "r"].filter(Boolean).join(" ");
}

/** The parts that scroll, by what their class says. A part opts out with `data-no-fade`. */
export const FADE_SELECTOR = [
  '[class*="overflow-y-auto"]',
  '[class*="overflow-x-auto"]',
  '[class*="overflow-auto"]',
  '[class*="overflow-y-scroll"]',
  '[class*="overflow-x-scroll"]',
  ".scroll-fade",
]
  .map((selector) => `${selector}:not([data-no-fade])`)
  .join(", ");

const SCROLLING = /auto|scroll/;

function metricsOf(part: Element): ScrollMetrics {
  const style = getComputedStyle(part);
  return {
    scrollTop: part.scrollTop,
    scrollLeft: part.scrollLeft,
    scrollHeight: part.scrollHeight,
    scrollWidth: part.scrollWidth,
    clientHeight: part.clientHeight,
    clientWidth: part.clientWidth,
    scrollsY: SCROLLING.test(style.overflowY),
    scrollsX: SCROLLING.test(style.overflowX),
    outerShadow: drawsOuterShadow(style.boxShadow),
  };
}

export function installScrollFade(): void {
  const parts = new Set<Element>();
  const dirty = new Set<Element>();
  let frame = 0;

  const resizes = new ResizeObserver((entries) => {
    for (const entry of entries) {
      // A resized part, or the content inside one (a list growing under a virtualized scroller).
      const part = parts.has(entry.target) ? entry.target : entry.target.parentElement;
      if (part && parts.has(part)) dirty.add(part);
    }
    schedule();
  });

  /** The fade eases in and out as the part is scrolled. For anything else (it just appeared, or grew) it is simply there. */
  const apply = (part: Element, eased = false) => {
    if (!part.isConnected || part.hasAttribute("data-no-fade")) {
      parts.delete(part);
      resizes.unobserve(part);
      part.removeAttribute("data-fade");
      return;
    }
    const token = fadeToken(fadeEdges(metricsOf(part)));
    if (token === null) part.removeAttribute("data-fade");
    else if (part.getAttribute("data-fade") !== token) {
      part.toggleAttribute("data-fade-eased", eased);
      part.setAttribute("data-fade", token);
    }
  };

  const flush = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    const now = [...dirty];
    dirty.clear();
    for (const part of now) apply(part);
  };

  function schedule() {
    if (!frame) frame = requestAnimationFrame(flush);
  }

  /** Follow a part and the content directly inside it, whose size is the part's scrollable size. */
  let found = false;
  const watch = (part: Element) => {
    if (!parts.has(part)) {
      found = true;
      parts.add(part);
      resizes.observe(part);
    }
    for (const child of part.children) resizes.observe(child);
    dirty.add(part);
  };

  const find = (root: Element) => {
    if (root.matches(FADE_SELECTOR)) watch(root);
    for (const part of root.querySelectorAll(FADE_SELECTOR)) watch(part);
  };

  const changes = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof Element && node.isConnected) find(node);
      const target = record.target;
      if (!(target instanceof Element)) continue;
      if (parts.has(target)) {
        for (const node of record.addedNodes) if (node instanceof Element) resizes.observe(node);
      }
      // Content inside a part changed: it may now overflow, or no longer.
      const part = parts.has(target) ? target : target.closest(FADE_SELECTOR);
      if (part && parts.has(part)) dirty.add(part);
    }
    if (dirty.size === 0) return;
    // A new part is marked before it is painted: a mask added a frame later would have its page drawn twice.
    if (found) flush();
    else schedule();
    found = false;
  });

  // `scroll` does not bubble, so it is caught on the way down. The edges follow the scroll within the same frame.
  document.addEventListener(
    "scroll",
    (event) => {
      const part = event.target;
      if (part instanceof Element && parts.has(part)) apply(part, true);
    },
    { capture: true, passive: true },
  );

  find(document.documentElement);
  changes.observe(document.documentElement, { childList: true, subtree: true });
  schedule();
}
