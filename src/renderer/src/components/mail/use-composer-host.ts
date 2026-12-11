import { useCallback, useLayoutEffect, useRef, useState } from "react";

/**
 * A DOM node of the composer's own that its panel is drawn into (a portal), and the moving of that node
 * between places: inside a conversation (`slot`), or where the composer itself sits in the page (floating).
 *
 * The panel never changes portal target, so React keeps it, and the editor in it, mounted when the host
 * changes. Only the node moves, and the editor keeps its content, selection and undo history. A moved
 * node loses the browser's focus, so the caller puts it back (see `useHostSwitch` in `composer.tsx`).
 */
export function useComposerHost(slot: HTMLElement | null) {
  const [node] = useState(() => {
    const element = document.createElement("div");
    // Adds no box of its own: the panel inside lays out as if it were a child of the place it sits in.
    element.style.display = "contents";
    return element;
  });
  const anchor = useRef<HTMLElement | null>(null);
  const wanted = useRef(slot);
  wanted.current = slot;

  const place = useCallback(() => {
    const target = wanted.current ?? anchor.current;
    if (target && node.parentNode !== target) target.appendChild(node);
  }, [node]);

  // Placed as soon as the anchor exists, before the panel's own effects run (they may focus the editor).
  const anchorRef = useCallback(
    (element: HTMLElement | null) => {
      anchor.current = element;
      if (element) place();
    },
    [place],
  );
  // Declared first: its cleanup runs on unmount (and before a rehearsal's re-run), taking the node out of a
  // conversation that is itself being removed.
  useLayoutEffect(() => () => node.remove(), [node]);
  useLayoutEffect(place, [place, slot]);

  return { node, anchorRef };
}
