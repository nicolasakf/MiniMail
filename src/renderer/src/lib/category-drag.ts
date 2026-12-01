import { threadsInGroup, type GroupKind } from "@shared/focus-list";
import type { Thread } from "@shared/threads";

/** What was pressed to start a drag: a conversation's row, or a sender listed on a category. */
export type DragSource =
  | { type: "thread"; threadId: string }
  | { type: "sender"; kind: GroupKind; sender: string };

/** The conversations a drag carries to another category. */
export interface Dragged {
  /** As in `Thread.id`. */
  ids: string[];
  /** The categories they are in now (null: none). */
  from: ReadonlySet<string | null>;
  /** The newest of them: what a dragged sender shows floating. */
  lead: Thread;
}

/**
 * What a press picks up. A conversation row takes itself, or the whole selection when it is part of
 * one (as its context menu does). A sender on a category takes all their conversations in it: the
 * ones its line stands for.
 */
export function draggedConversations(
  source: DragSource,
  threads: readonly Thread[],
  checked: ReadonlySet<string>,
): Dragged | null {
  let carried: Thread[];
  if (source.type === "sender") {
    carried = threadsInGroup(threads, source.kind).filter((thread) => thread.latest.from.email.toLowerCase() === source.sender);
  } else {
    const wanted = checked.has(source.threadId) && checked.size > 1 ? checked : new Set([source.threadId]);
    carried = threads.filter((thread) => wanted.has(thread.id));
  }
  if (carried.length === 0) return null;
  return {
    ids: carried.map((thread) => thread.id),
    from: new Set(carried.map((thread) => thread.categoryId)),
    lead: carried[0],
  };
}

/** Whether dropping on a category would change anything. */
export function acceptsDrop(dragged: Dragged, kind: GroupKind): boolean {
  return [...dragged.from].some((from) => from !== kind);
}
