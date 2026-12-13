import { useLayoutEffect, useRef, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";

import type { MailLocation } from "@/lib/mail-navigation";
import { SwipeNavigation, type SwipeDirection } from "@/lib/swipe-navigation";

const EASE = "240ms cubic-bezier(0.22, 1, 0.36, 1)";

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
  const arrow = useRef<HTMLDivElement>(null);
  const latest = useRef({ back, forward });
  const gesture = useRef<SwipeNavigation | null>(null);

  useLayoutEffect(() => {
    latest.current = { back, forward };
  });
  const canBack = !!back;
  const canForward = !!forward;
  useLayoutEffect(() => {
    gesture.current?.cancel();
  }, [location, canBack, canForward]);

  useLayoutEffect(() => {
    const root = main.current!;
    const content = page.current!;
    const indicator = arrow.current!;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    const swipe = new SwipeNavigation({
      onDrag(direction, distance, progress) {
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
          const sign = direction === "back" ? 1 : -1;
          content.style.transition = "none";
          content.style.transform = reduced.matches ? "" : `translate3d(${sign * distance}px, 0, 0)`;
          indicator.style.transition = "none";
          indicator.style.left = direction === "back" ? "0" : "100%";
          indicator.style.transform = `translate(-50%, -50%) scaleX(${sign}) scale(${0.4 + 0.6 * progress})`;
          indicator.style.opacity = String(Math.min(1, progress * 1.6));
        });
      },
      onSettle() {
        // Animate from the last painted position, even if several wheel events arrived in one frame.
        cancelAnimationFrame(frame);
        content.style.transition = reduced.matches ? "none" : `transform ${EASE}`;
        content.style.transform = "";
        indicator.style.transition = reduced.matches ? "none" : `opacity ${EASE}`;
        indicator.style.opacity = "";
      },
      onCommit: (direction) => latest.current[direction]?.(),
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
    window.addEventListener("blur", swipeReset);
    return () => {
      root.removeEventListener("wheel", onWheel);
      window.removeEventListener("blur", swipeReset);
      swipe.reset();
      gesture.current = null;
    };
  }, []);

  return (
    <main ref={main} className="relative flex min-w-0 flex-1 flex-col overflow-clip">
      <div ref={page} className="relative flex min-h-0 flex-1 flex-col">
        {children}
      </div>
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
