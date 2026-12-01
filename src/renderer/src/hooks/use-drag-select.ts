import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

import type { GroupKind } from "@shared/focus-list";

import { acceptsDrop, type Dragged, type DragSource } from "@/lib/category-drag";
import { edgeScrollSpeed, pastThreshold } from "@/lib/drag-select";

/** Dragging conversations onto a category (marked `data-drop-category`) to file them under it. */
export interface DragFiling {
  /**
   * Called on press: what a drag from there would carry, and how to put the selection back as it is
   * now, should the drag select rows on its way to a category.
   */
  pick: (source: DragSource) => (Dragged & { restore: () => void }) | null;
  drop: (dragged: Dragged, kind: GroupKind) => void;
}

/** A drag that is carrying conversations to a category: what floats beside the pointer and which category is under it. */
export interface Carry {
  /** Null for a conversation row's drag, where nothing floats. */
  float: Dragged | null;
  over: GroupKind | null;
}

interface Drag {
  /** The conversation row pressed; null when the press was on a category's sender. */
  startKey: string | null;
  startX: number;
  startY: number;
  /** Where the press was, in the list's own (scrolled) coordinates, so the corner stays on its row as the list scrolls. */
  anchorX: number;
  anchorY: number;
  /** The pointer has moved far enough to be dragging. */
  tracing: boolean;
  /** The pointer has left the row it was pressed on: from now on the rows it crosses are selected. */
  active: boolean;
  /** The drag is carrying conversations to a category instead of selecting rows. */
  carrying: boolean;
  over: GroupKind | null;
  /** Last row key reported, so a row is reported once per visit. */
  lastKey: string | null;
  x: number;
  y: number;
}

/** The conversation row under a point, if any (rows carry `data-thread-row`). */
function threadRowKeyAt(x: number, y: number): string | null {
  const row = document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-thread-row]");
  return row?.dataset.rowKey ?? null;
}

/** The category under a point, if any: its card, row or icon. */
function categoryAt(x: number, y: number): GroupKind | null {
  return document.elementFromPoint(x, y)?.closest<HTMLElement>("[data-drop-category]")?.dataset.dropCategory ?? null;
}

/** Where the floating conversation sits for a pointer position: beside it, but never past the window's edge. */
export function floatAt(x: number, y: number): string {
  // In `translate`, 100% is the floating element's own size.
  return `translate(min(${x}px, 100vw - 100%), min(${y}px, 100vh - 100%))`;
}

/** The click that ends a drag must not select or open what it lands on: it was part of the drag. */
function swallowClick(): void {
  const swallow = (click: MouseEvent) => click.stopPropagation();
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
}

/**
 * Press on a conversation row and drag over others to select them all, from the row pressed to the
 * one under the pointer. The list scrolls by itself when the pointer is held near its top or bottom
 * edge (or past it). `onDragSelect(from, to)` is told each time the end of the range changes.
 *
 * With `filing`, the same drag over a category carries the conversation there instead (or the whole
 * selection, when the row pressed was part of it); back over the rows it selects again. A sender
 * listed on a category can be dragged to another one, and floats beside the pointer meanwhile (a
 * row does not). Esc gives up a drag that is carrying.
 *
 * `traceRef` is an absolutely placed element inside the scrolling content (so it scrolls with the
 * rows); while selecting it is sized to the rectangle from the press to the pointer. `ghostRef` is
 * the fixed element that floats after the pointer. Both are moved directly, not through
 * state, so a drag does not re-render the list on every pointer move.
 *
 * Returns the `onPointerDown` to put on the scrolling list, and what is being carried. A press with
 * a modifier key, on any other button, or a touch is left alone (clicks, ⌘/⇧-click and scrolling
 * keep working as before).
 */
export function useDragSelect(
  containerRef: RefObject<HTMLElement | null>,
  traceRef: RefObject<HTMLElement | null>,
  ghostRef: RefObject<HTMLElement | null>,
  onDragSelect: (fromKey: string, toKey: string) => void,
  filing?: DragFiling,
): { onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void; carry: Carry | null; pointer: RefObject<{ x: number; y: number }> } {
  const latest = useRef({ onDragSelect, filing });
  latest.current = { onDragSelect, filing };
  const [carry, setCarry] = useState<Carry | null>(null);
  // Where the pointer is, for the ghost's first paint.
  const pointer = useRef({ x: 0, y: 0 });
  // Tears the drag down early if the list goes away in the middle of one.
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), []);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0 || event.pointerType !== "mouse") return;
    if (event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target as HTMLElement;
    const sender = target.closest<HTMLElement>("[data-drag-sender]");
    if (!sender && target.closest("button, a, input, textarea, [role=menuitem]")) return;
    const startRow = sender ? null : target.closest<HTMLElement>("[data-thread-row]");
    const startKey = startRow?.dataset.rowKey ?? null;
    const container = containerRef.current;
    if (!container || (!sender && !startKey)) return;

    const source: DragSource = sender
      ? { type: "sender", kind: sender.dataset.dragKind!, sender: sender.dataset.dragSender! }
      : { type: "thread", threadId: startKey! };
    const dragged = latest.current.filing?.pick(source) ?? null;
    if (sender && !dragged) return;

    cleanup.current?.();
    const drag: Drag = {
      startKey,
      startX: event.clientX,
      startY: event.clientY,
      anchorX: event.clientX - container.getBoundingClientRect().left + container.scrollLeft,
      anchorY: event.clientY - container.getBoundingClientRect().top + container.scrollTop,
      active: false,
      tracing: false,
      carrying: false,
      over: null,
      lastKey: startKey,
      x: event.clientX,
      y: event.clientY,
    };
    let frame = 0;

    /** Draws the rectangle from the press to the pointer, the pointer held inside the list's box. */
    const drawTrace = () => {
      const trace = traceRef.current;
      if (!trace) return;
      const box = container.getBoundingClientRect();
      const x = Math.min(Math.max(drag.x, box.left), box.right) - box.left + container.scrollLeft;
      const y = Math.min(Math.max(drag.y, box.top), box.bottom) - box.top + container.scrollTop;
      trace.style.display = "block";
      trace.style.left = `${Math.min(drag.anchorX, x)}px`;
      trace.style.top = `${Math.min(drag.anchorY, y)}px`;
      trace.style.width = `${Math.abs(x - drag.anchorX)}px`;
      trace.style.height = `${Math.abs(y - drag.anchorY)}px`;
    };
    const hideTrace = () => {
      if (traceRef.current) traceRef.current.style.display = "none";
    };

    /** Selects up to the row under the pointer, which is held inside the list's box so a drag past an edge still reaches the last row. */
    const select = () => {
      if (!drag.startKey) return;
      const box = container.getBoundingClientRect();
      const x = Math.min(Math.max(drag.x, box.left + 1), box.right - 1);
      const y = Math.min(Math.max(drag.y, box.top + 1), box.bottom - 1);
      const key = threadRowKeyAt(x, y);
      if (!key || key === drag.lastKey) return;
      if (!drag.active && key === drag.startKey) return;
      drag.active = true;
      drag.lastKey = key;
      latest.current.onDragSelect(drag.startKey, key);
    };

    const startCarrying = () => {
      drag.carrying = true;
      hideTrace();
      // The rows crossed on the way here were not meant to be selected.
      if (drag.active) dragged!.restore();
      drag.active = false;
      drag.lastKey = drag.startKey;
      document.body.dataset.carrying = "";
    };
    const stopCarrying = () => {
      drag.carrying = false;
      drag.over = null;
      delete document.body.dataset.carrying;
      setCarry(null);
    };

    /** Decides what the drag is doing where the pointer is now, and does it. */
    const update = () => {
      const under = dragged ? categoryAt(drag.x, drag.y) : null;
      const over = under !== null && acceptsDrop(dragged!, under) ? under : null;
      if (!drag.startKey) {
        if (!drag.carrying) startCarrying();
      } else if (over !== null && !drag.carrying) {
        // A category takes the row along; a row under the pointer goes back to selecting.
        startCarrying();
      } else if (under === null && drag.carrying && threadRowKeyAt(drag.x, drag.y)) {
        stopCarrying();
      }
      if (!drag.carrying) {
        drawTrace();
        select();
        return;
      }
      drag.over = over;
      const float = drag.startKey ? null : dragged;
      setCarry((previous) => (previous && previous.over === over ? previous : { float, over }));
    };

    /** A row of category cards too wide for the list scrolls sideways when a drag is held near its end. */
    const scrollCards = () => {
      const run = drag.carrying ? document.elementFromPoint(drag.x, drag.y)?.closest<HTMLElement>("[data-card-run]") : null;
      if (!run) return false;
      const box = run.getBoundingClientRect();
      const before = run.scrollLeft;
      run.scrollLeft += edgeScrollSpeed(drag.x, box.left, box.right);
      return run.scrollLeft !== before;
    };

    const scrollLoop = () => {
      frame = 0;
      const box = container.getBoundingClientRect();
      // Beside the list (on a docked category) is not a request to scroll it.
      const beside = drag.carrying && drag.x > box.right;
      const speed = beside ? 0 : edgeScrollSpeed(drag.y, box.top, box.bottom);
      const before = container.scrollTop;
      container.scrollTop += speed;
      const sideways = scrollCards();
      // At the end of the list there is nothing new under the pointer.
      if (container.scrollTop !== before || sideways) update();
      if (speed !== 0 || sideways) frame = requestAnimationFrame(scrollLoop);
    };

    const onMove = (move: PointerEvent) => {
      drag.x = move.clientX;
      drag.y = move.clientY;
      pointer.current = { x: drag.x, y: drag.y };
      if (!drag.tracing && !pastThreshold(drag.startX, drag.startY, move.clientX, move.clientY)) return;
      drag.tracing = true;
      if (ghostRef.current) ghostRef.current.style.transform = floatAt(drag.x, drag.y);
      update();
      if (frame === 0) frame = requestAnimationFrame(scrollLoop);
    };

    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", stop);
      window.removeEventListener("keydown", onKey, { capture: true });
      window.removeEventListener("blur", stop);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      hideTrace();
      if (drag.carrying) stopCarrying();
      cleanup.current = null;
    };
    const onUp = () => {
      const { active, carrying, over } = drag;
      stop();
      if (!active && !carrying) return;
      swallowClick();
      if (carrying && over !== null) latest.current.filing?.drop(dragged!, over);
    };
    const onKey = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || !drag.carrying) return;
      // Only the drag is given up: Esc must not also close or clear anything.
      key.preventDefault();
      key.stopPropagation();
      stop();
      window.addEventListener("pointerup", swallowClick, { once: true });
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", stop);
    window.addEventListener("keydown", onKey, { capture: true });
    window.addEventListener("blur", stop);
    cleanup.current = stop;
  };

  return { onPointerDown, carry, pointer };
}
