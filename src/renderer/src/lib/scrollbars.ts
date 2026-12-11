/**
 * Scrollbars show like the native ones: while their part scrolls or the pointer is on the bar, then fade away.
 * This marks the part with `data-scrollbar`; the thumb itself is drawn in `styles/globals.css`.
 */
import { installScrollFade } from "./scroll-fade";

const IDLE_MS = 1000;
/** The fade goes down these steps of `data-scrollbar`, drawn in `globals.css`. */
const FADE_STEPS = ["4", "3", "2", "1"];
const STEP_MS = 50;
/** The width of a bar, as in `globals.css`. */
const BAR_PX = 12;

/** Whether the point is on a strip where this part draws a scrollbar. */
function onBar(part: Element, x: number, y: number): boolean {
  const box = part.getBoundingClientRect();
  const vertical = part.scrollHeight > part.clientHeight && x >= box.right - BAR_PX && x <= box.right;
  const horizontal = part.scrollWidth > part.clientWidth && y >= box.bottom - BAR_PX && y <= box.bottom;
  if (!vertical && !horizontal) return false;
  // Text that merely spills out of its box is bigger than it too, but has no bar.
  const style = getComputedStyle(part);
  return /auto|scroll/.test(vertical ? style.overflowY : style.overflowX);
}

export function installScrollbarHiding(): void {
  // The edges of every scrolling part fade out while there is more to scroll to (`lib/scroll-fade.ts`).
  installScrollFade();
  const timers = new Map<Element, number>();
  let pointed: Element | null = null;

  const fade = (part: Element, step = 0) => {
    const shade = FADE_STEPS[step];
    if (shade === undefined) {
      timers.delete(part);
      part.removeAttribute("data-scrollbar");
      return;
    }
    part.setAttribute("data-scrollbar", shade);
    timers.set(part, window.setTimeout(() => fade(part, step + 1), STEP_MS));
  };

  /** Show the bar now; it goes after a quiet moment, unless the pointer stays on it. */
  const show = (part: Element) => {
    window.clearTimeout(timers.get(part));
    part.setAttribute("data-scrollbar", "");
    if (part !== pointed) timers.set(part, window.setTimeout(() => fade(part), IDLE_MS));
  };

  const point = (next: Element | null) => {
    if (next === pointed) return;
    const left = pointed;
    pointed = next;
    if (left) show(left);
    if (next) show(next);
  };

  // `scroll` does not bubble, so it is caught on the way down.
  document.addEventListener(
    "scroll",
    (event) => {
      const part = event.target instanceof Element ? event.target : document.scrollingElement;
      if (part) show(part);
    },
    { capture: true, passive: true },
  );
  document.addEventListener(
    "pointermove",
    (event) => {
      const part = event.target;
      point(part instanceof Element && onBar(part, event.clientX, event.clientY) ? part : null);
    },
    { capture: true, passive: true },
  );
  document.documentElement.addEventListener("pointerleave", () => point(null));
}
