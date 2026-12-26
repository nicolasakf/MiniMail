import { useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { flushSync } from "react-dom";

import { api } from "@/lib/api";
import type { MailLocation } from "@/lib/mail-navigation";
import { SwipeNavigation, type SwipeDirection } from "@/lib/swipe-navigation";

const SETTLE: KeyframeAnimationOptions = { duration: 260, easing: "cubic-bezier(0.22, 1, 0.36, 1)" };
const LEAVE: KeyframeAnimationOptions = { duration: 90, easing: "ease-out", fill: "forwards" };
/** How far the page that leaves moves on, and the one that comes in moves to its place. */
const TRAVEL = 40;

const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

/** Keep the original target for sideways scrolling inside a message's own document. */
const frameTargets = new WeakMap<WheelEvent, Element>();

export function forwardMessageWheel(frame: HTMLIFrameElement, event: WheelEvent): void {
  const copy = new WheelEvent("wheel", {
    bubbles: true,
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode,
    ctrlKey: event.ctrlKey,
    shiftKey: event.shiftKey,
  });
  const target = event.target as Element | null;
  if (target?.nodeType === Node.ELEMENT_NODE) frameTargets.set(copy, target);
  frame.dispatchEvent(copy);
}

function canScroll(target: Element | null, root: Element, direction: SwipeDirection): boolean {
  for (let node = target; node && node !== root; node = node.parentElement) {
    const extent = node.scrollWidth - node.clientWidth;
    if (extent <= 1) continue;
    const style = getComputedStyle(node);
    if (!/auto|scroll/.test(style.overflowX)) continue;
    const left = style.direction === "rtl" ? extent + node.scrollLeft : node.scrollLeft;
    if (direction === "back" ? left > 1 : extent - left > 1) return true;
  }
  return false;
}

interface Props {
  children: ReactNode;
  location: MailLocation;
  back: (() => void) | null;
  forward: (() => void) | null;
}

/** The stationary main catches the whole gesture, even when the page slides out from under the pointer. */
export function SwipeArea({ children, location, back, forward }: Props) {
  const main = useRef<HTMLElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const shield = useRef<HTMLDivElement>(null);
  const arrow = useRef<HTMLDivElement>(null);
  const latest = useRef({ back, forward });
  const gesture = useRef<SwipeNavigation | null>(null);

  useLayoutEffect(() => {
    latest.current = { back, forward };
  });
  // Another page, or nowhere to go any more, ends the pull. A way forward that expires does not stop a pull back.
  const canBack = !!back;
  const canForward = !!forward;
  useLayoutEffect(() => {
    gesture.current?.cancel();
  }, [location]);
  useLayoutEffect(() => {
    const pulling = gesture.current?.direction;
    if (pulling && !(pulling === "back" ? canBack : canForward)) gesture.current?.cancel();
  }, [canBack, canForward]);

  useLayoutEffect(() => {
    const root = main.current!;
    const content = page.current!;
    const indicator = arrow.current!;
    const cover = shield.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let running: Animation[] = [];

    const stop = () => {
      for (const animation of running) animation.cancel();
      running = [];
    };
    /** Brings the page to rest from where it is drawn now, or from `start`, and fades the arrow. */
    const settle = (start?: Keyframe) => {
      const drawn = getComputedStyle(content);
      const from = start ?? { transform: drawn.transform, opacity: drawn.opacity };
      const shown = getComputedStyle(indicator).opacity;
      stop();
      content.style.transform = "";
      indicator.style.opacity = "";
      cover.style.display = "";
      const timing = reduced.matches ? 0 : SETTLE;
      const rest = content.animate([from, { transform: "none", opacity: 1 }], timing);
      rest.onfinish = () => {
        content.style.willChange = "";
      };
      running = [rest, indicator.animate([{ opacity: shown }, { opacity: 0 }], timing)];
    };

    /**
     * The next page takes a few frames to build and to be drawn for the first time, which would show as a hitch in
     * any movement. The compositor fades the old page out meanwhile, and the new one moves once it has been drawn.
     */
    const change = async (direction: SwipeDirection) => {
      const go = () => flushSync(() => latest.current[direction]?.());
      if (reduced.matches) {
        go();
        settle();
        return;
      }
      const sign = direction === "back" ? 1 : -1;
      const from = content.style.transform || "translate3d(0, 0, 0)";
      const leave = content.animate(
        [{ transform: from, opacity: 1 }, { transform: `${from} translate3d(${sign * TRAVEL}px, 0, 0)`, opacity: 0 }],
        LEAVE,
      );
      running.push(leave);
      // The second frame starts once the first, with the fade in it, is on its way to the screen.
      await nextFrame();
      await nextFrame();
      try {
        go();
      } finally {
        // Whatever happened, the page comes back into view.
        await nextFrame();
        await nextFrame();
        await leave.finished.catch(() => undefined); // expected: canceled by a new pull, which has the page now
        if (running.includes(leave)) settle({ transform: `translate3d(${-sign * TRAVEL}px, 0, 0)`, opacity: 0 });
      }
    };

    const swipe = new SwipeNavigation({
      onDrag(direction, distance, progress) {
        stop();
        const sign = direction === "back" ? 1 : -1;
        // A layer of its own, only while it moves: at rest it would hold `fixed` parts of the page inside it.
        content.style.willChange = "transform, opacity";
        if (!reduced.matches) content.style.transform = `translate3d(${sign * distance}px, 0, 0)`;
        // Rows sliding under the pointer would otherwise light up one after another.
        cover.style.display = "block";
        indicator.style.left = direction === "back" ? "0" : "100%";
        indicator.style.transform = `translate(-50%, -50%) scaleX(${sign}) scale(${0.4 + 0.6 * progress})`;
        indicator.style.opacity = String(Math.min(1, progress * 1.6));
      },
      onSettle: () => settle(),
      onCommit: (direction) => void change(direction),
    });
    gesture.current = swipe;

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || event.deltaMode !== 0) return;
      if (!latest.current.back && !latest.current.forward) return;
      swipe.feed(event, (direction) => {
        if (!latest.current[direction]) return false;
        const target = event.target instanceof Element ? event.target : null;
        return !canScroll(frameTargets.get(event) ?? null, root, direction) && !canScroll(target, root, direction);
      });
    };
    const swipeReset = () => swipe.reset();
    root.addEventListener("wheel", onWheel, { passive: true });
    // The page's clock stops while the computer sleeps, so the time is carried over as an age.
    const unsubscribe = api.system.onScrollGesture((phase, at) => swipe[phase](performance.now() - (Date.now() - at)));
    window.addEventListener("blur", swipeReset);
    return () => {
      root.removeEventListener("wheel", onWheel);
      window.removeEventListener("blur", swipeReset);
      unsubscribe();
      swipe.reset();
      stop();
      gesture.current = null;
    };
  }, []);

  return (
    <main ref={main} className="relative flex min-w-0 flex-1 flex-col overflow-clip">
      <div ref={page} className="relative flex min-h-0 flex-1 flex-col">
        {children}
      </div>
      <div ref={shield} aria-hidden className="absolute inset-0 z-10 hidden" />
      <div
        ref={arrow}
        aria-hidden
        className="pointer-events-none absolute left-0 top-1/2 z-20 size-28 rounded-full bg-foreground/90 text-background opacity-0"
      >
        <div className="absolute inset-y-0 left-1/2 flex w-14 items-center justify-center">
          <ArrowLeft className="size-8" strokeWidth={2.5} />
        </div>
      </div>
    </main>
  );
}
