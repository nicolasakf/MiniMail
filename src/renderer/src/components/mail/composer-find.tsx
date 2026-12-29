import { useEffect, useEffectEvent, useMemo, useState, type RefObject } from "react";

import type { Editor } from "@tiptap/core";

import { stepIndex } from "@shared/find-text";
import { shortcutOfPress } from "@shared/shortcuts";

import { useIsMac } from "@/hooks/use-platform";
import { docMatches, type DocMatch } from "@/lib/composer-find";
import { paint } from "@/lib/thread-find";

import { FindBar } from "./find-bar";

/** Highlight names of its own (globals.css): a conversation's find bar may be open behind the reply. */
const HIGHLIGHTS = { match: "composer-find-match", current: "composer-find-current" };

function domRange(editor: Editor, { from, to }: DocMatch): Range {
  const start = editor.view.domAtPos(from, 1);
  const end = editor.view.domAtPos(to, -1);
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset);
  return range;
}

/** Scrolls whatever scrolls the composer (its own text, or the conversation it is written in) to show `range`. */
function reveal(range: Range): void {
  let scroller = range.startContainer.parentElement;
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement;
  }
  if (!scroller) return;
  const rect = range.getBoundingClientRect();
  const box = scroller.getBoundingClientRect();
  if (rect.top >= box.top + 48 && rect.bottom <= box.bottom - 24) return;
  scroller.scrollTo({ top: scroller.scrollTop + rect.top - box.top - box.height / 3 });
}

/**
 * ⌘F inside the composer: finds words in the message being written. The matches are painted with the CSS Custom
 * Highlight API, so the text is not touched. `onClose` gets the current match, where the cursor is then put.
 */
export function ComposerFind({ editor, inputRef, onClose, className }: {
  editor: Editor;
  inputRef: RefObject<HTMLInputElement | null>;
  onClose: (match: DocMatch | null) => void;
  className?: string;
}) {
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [doc, setDoc] = useState(() => editor.state.doc);
  const isMac = useIsMac();

  // What is typed while the bar is open is searched too.
  useEffect(() => {
    const again = () => setDoc(editor.state.doc);
    again();
    editor.on("update", again);
    return () => void editor.off("update", again);
  }, [editor]);

  const matches = useMemo(() => docMatches(doc, query), [doc, query]);
  const current = Math.min(index, Math.max(0, matches.length - 1));
  const step = (direction: 1 | -1) => setIndex(stepIndex(current, direction, matches.length));

  useEffect(() => {
    if (editor.isDestroyed) return;
    const ranges = matches.map((match) => domRange(editor, match));
    paint(window, ranges, ranges[current] ?? null, HIGHLIGHTS);
  }, [editor, matches, current]);
  useEffect(() => () => paint(window, [], null, HIGHLIGHTS), []);

  // Only a new word or a step moves the view: typing in the message leaves it where the person is.
  const show = useEffectEvent(() => {
    const match = matches[current];
    if (match && !editor.isDestroyed) reveal(domRange(editor, match));
  });
  const found = matches.length > 0;
  useEffect(() => show(), [query, current, found]);

  // ⌘G / ⇧⌘G step through the matches from anywhere in the composer.
  const nextMatch = useEffectEvent((event: KeyboardEvent) => {
    const press = shortcutOfPress(event, isMac);
    if (!press?.mod || press.key !== "g") return;
    if (!inputRef.current?.closest("[data-composer]")?.contains(document.activeElement)) return;
    event.preventDefault();
    step(press.shift ? -1 : 1);
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => nextMatch(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);

  return (
    <FindBar
      inputRef={inputRef}
      label="Find in message"
      query={query}
      onQueryChange={(value) => {
        setQuery(value);
        setIndex(0);
      }}
      count={matches.length}
      index={current}
      onStep={step}
      onClose={() => onClose(matches[current] ?? null)}
      className={className}
    />
  );
}
