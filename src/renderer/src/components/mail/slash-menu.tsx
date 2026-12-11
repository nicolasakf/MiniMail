import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Editor } from "@tiptap/core";
import { useEditorState } from "@tiptap/react";

import { ChevronRight } from "lucide-react";

import { findSlashExtra, hasChildren, slashExtras, slashMenuAt, setSlashIndex, setSlashSub } from "@/lib/slash-plugin";
import type { FormatId } from "@/lib/slash-menu";
import { cn } from "@/lib/utils";

import { FORMAT_ICONS } from "./format-commands";

const WIDTH = 224;
/** The gap kept between the menu and the window's edge or the line it opened on. */
const MARGIN = 8;
const MAX_HEIGHT = 320;
/** Even in a very short window the menu keeps this much and scrolls. */
const MIN_HEIGHT = 96;

interface Place {
  left: number;
  maxHeight: number;
  /** Open downward from `top`, or upward from `bottom`; both measured from the overlay container. */
  top?: number;
  bottom?: number;
}

/** Where the menu goes, in the overlay container's own coordinates, so it stays inside the window. */
function placeMenu(editor: Editor, from: number, container: DOMRect, wanted: number): Place {
  const caret = editor.view.coordsAtPos(from);
  const left = Math.max(MARGIN, Math.min(caret.left, window.innerWidth - WIDTH - MARGIN));
  const below = window.innerHeight - caret.bottom - MARGIN * 2;
  const above = caret.top - MARGIN * 2;
  const up = below < Math.min(wanted, MAX_HEIGHT) && above > below;
  const room = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, up ? above : below));
  return up
    ? { left: left - container.left, bottom: container.top - (caret.top - MARGIN), maxHeight: room }
    : { left: left - container.left, top: caret.bottom + MARGIN - container.top, maxHeight: room };
}

/**
 * The menu that "/" opens at the caret. It never takes focus: the editor keeps it and its keys
 * (`handleSlashKey`), and a click picks a row without moving the caret. It is drawn inside the
 * composer's overlay, like the selection bubble, so it moves with the composer.
 */
export function SlashMenu({ editor, containerRef, onPick }: {
  editor: Editor;
  containerRef: React.RefObject<HTMLElement | null>;
  onPick: (id: string) => void;
}) {
  const menu = useEditorState({
    editor,
    selector: ({ editor: e }) => {
      const open = slashMenuAt(e.state, slashExtras(e));
      return open && {
        from: open.from,
        ids: open.items.map((item) => item.id),
        labels: open.items.map((item) => item.label),
        // Rows that open a submenu.
        parents: open.items.map(hasChildren),
        index: open.index,
        sub: open.sub && {
          parentId: open.sub.parentId,
          ids: open.sub.items.map((item) => item.id),
          labels: open.sub.items.map((item) => item.label),
          index: open.sub.index,
        },
      };
    },
  });
  const [tick, setTick] = useState(0);
  const [place, setPlace] = useState<Place | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const [subPlace, setSubPlace] = useState<{ left: number; top: number } | null>(null);
  const from = menu?.from;
  const container = containerRef.current;
  const count = menu?.ids.length ?? 0;

  // The window or any scrolling part moving under the caret moves the menu with it.
  useEffect(() => {
    if (from === undefined) return;
    const update = () => setTick((value) => value + 1);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [from]);
  useLayoutEffect(() => {
    if (from === undefined || !container) return setPlace(null);
    setPlace(placeMenu(editor, from, container.getBoundingClientRect(), count * 36 + 8));
  }, [editor, container, from, count, tick]);

  // A submenu opens beside its row, on the right unless the window has no room there.
  const subParent = menu?.sub?.parentId;
  useLayoutEffect(() => {
    const row = subParent ? list.current?.querySelector(`[id="slash-${subParent}"]`) : null;
    if (!row || !container || !box.current || !place) return setSubPlace(null);
    const outer = container.getBoundingClientRect();
    const main = box.current.getBoundingClientRect();
    const at = row.getBoundingClientRect();
    const right = window.innerWidth - main.right - MARGIN >= WIDTH;
    setSubPlace({
      left: (right ? main.right + 4 : main.left - WIDTH - 4) - outer.left,
      top: at.top - 6 - outer.top,
    });
  }, [container, place, subParent, tick]);

  const selected = menu?.sub ? menu.sub.ids[menu.sub.index] : menu?.ids[menu.index];
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
    if (selected) editor.view.dom.setAttribute("aria-activedescendant", `slash-${selected}`);
    return () => editor.view.dom.removeAttribute("aria-activedescendant");
  }, [editor, selected]);

  if (!menu || !container || !place) return null;
  const main = (
    <div
      ref={box}
      role="presentation"
      onMouseDown={(event) => event.preventDefault()}
      style={{ left: place.left, top: place.top, bottom: place.bottom, maxHeight: place.maxHeight, width: WIDTH }}
      // The same plate and drop shadow as the mail list's context menu; the shadow sits on this box and the list scrolls inside it.
      className="corner-squircle plate-1 absolute z-50 flex flex-col overflow-hidden rounded-2xl text-popover-foreground shadow-overlay duration-100 animate-in fade-in-0 zoom-in-95"
    >
      <div ref={list} role="listbox" aria-label="Formatting" className="scrollbar-hide min-h-0 flex-1 space-y-0.5 overflow-y-auto overflow-x-hidden p-1.5">
        {menu.ids.map((id, row) => {
          const Icon = FORMAT_ICONS[id as FormatId] ?? slashExtras(editor).find((item) => item.id === id)?.icon;
          return (
            <div
              key={id}
              id={`slash-${id}`}
              role="option"
              aria-selected={row === menu.index}
              onMouseMove={() => {
                if (row !== menu.index) setSlashIndex(editor, row);
                // Pointing at a row with a submenu opens it.
                if (menu.parents[row] && (row !== menu.index || !menu.sub)) setSlashSub(editor, 0);
              }}
              onClick={() => (menu.parents[row] ? setSlashSub(editor, 0) : onPick(id))}
              className={cn(
                "corner-squircle flex cursor-default select-none items-center gap-2.5 rounded-[10px] px-2 py-1 text-sm [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
                row === menu.index && "plate-2 text-foreground",
              )}
            >
              {Icon && <Icon />}
              <span className="truncate">{menu.labels[row]}</span>
              {menu.parents[row] && <ChevronRight className="ml-auto text-muted-foreground" />}
            </div>
          );
        })}
      </div>
    </div>
  );
  const submenu = menu.sub && subPlace && (
    <div
      role="presentation"
      onMouseDown={(event) => event.preventDefault()}
      style={{ left: subPlace.left, top: subPlace.top, width: WIDTH, maxHeight: MAX_HEIGHT }}
      className="corner-squircle plate-1 absolute z-50 flex flex-col overflow-hidden rounded-2xl text-popover-foreground shadow-overlay duration-100 animate-in fade-in-0 slide-in-from-left-1"
    >
      <div role="listbox" aria-label={menu.labels[menu.index]} className="scrollbar-hide min-h-0 flex-1 space-y-0.5 overflow-y-auto overflow-x-hidden p-1.5">
        {menu.sub.ids.map((id, row) => {
          const Icon = findSlashExtra(editor, id)?.icon;
          return (
            <div
              key={id}
              id={`slash-${id}`}
              role="option"
              aria-selected={row === menu.sub!.index}
              onMouseMove={() => row !== menu.sub!.index && setSlashSub(editor, row)}
              onClick={() => onPick(id)}
              className={cn(
                "corner-squircle flex cursor-default select-none items-center gap-2.5 rounded-[10px] px-2 py-1 text-sm [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
                row === menu.sub!.index && "plate-2 text-foreground",
              )}
            >
              {Icon && <Icon />}
              <span className="truncate">{menu.sub!.labels[row]}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
  return createPortal(
    <>
      {main}
      {submenu}
    </>,
    container,
  );
}
