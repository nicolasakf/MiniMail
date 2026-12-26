import { useEffect, useSyncExternalStore } from "react";

import { snoozeKey, snoozeState, type Snooze, type SnoozeChange, type SnoozeTarget } from "@shared/snooze";
import type { Thread } from "@shared/threads";
import type { MailAction, MessageSummary } from "@shared/types";

import { api } from "@/lib/api";
import { recordAction } from "@/lib/events";
import { composeTimeLabel } from "@/lib/send-later";
import { toast } from "@/lib/toast";
import { newUndoRef, undoStack } from "@/lib/undo-stack";

/**
 * The snoozed conversations as the page knows them. The main process owns them (it also runs the clock) and tells every
 * change; a command is shown here at once and corrected when its answer comes.
 */
const NONE: ReadonlyMap<string, Snooze> = new Map();
let held: ReadonlyMap<string, Snooze> = NONE;
const listeners = new Set<() => void>();

function show(next: ReadonlyMap<string, Snooze>): void {
  held = next.size === 0 ? NONE : next;
  listeners.forEach((listener) => listener());
}

/** Takes the list of the main process. */
function adopt(snoozes: readonly Snooze[]): void {
  show(new Map(snoozes.map((snooze) => [snoozeKey(snooze), snooze])));
}

/** Reads the list again: after a change that failed, what is on screen is a guess. */
async function reload(): Promise<void> {
  // expected: recorded by the main process; the list on screen stays as it is.
  await api.snooze.list().then(adopt).catch(() => undefined);
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

/** Every snoozed conversation by its thread id (`Thread.id`), those that came back included. */
export function useSnoozes(): ReadonlyMap<string, Snooze> {
  return useSyncExternalStore(subscribe, () => held);
}

export function useSnooze(threadId: string): Snooze | undefined {
  return useSyncExternalStore(subscribe, () => held.get(threadId));
}

/** What is known now, outside a component. */
export function snoozeOf(threadId: string): Snooze | undefined {
  return held.get(threadId);
}

/** Keeps the page in step with the main process. Used once, by the main page. */
export function useSnoozeSync(): void {
  useEffect(() => {
    void reload();
    return api.snooze.onChanged(adopt);
  }, []);
}

const targetOf = (thread: Pick<Thread, "accountId" | "latest">): SnoozeTarget => ({ accountId: thread.accountId, threadId: thread.latest.threadId });
const subjectsOf = (threads: readonly Pick<Thread, "latest">[]): string => threads.map((thread) => thread.latest.subject.trim() || "(no subject)").join(" · ");
const counted = (count: number): string => (count === 1 ? "a conversation" : `${count} conversations`);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Puts the snoozes as they were. A failure is recorded by the main process and shown. */
function takeBack(change: SnoozeChange, title: string): void {
  api.snooze.revert(change).catch((error) => toast.error(`Could not take back "${title}": ${errorText(error)}`));
}

function remember(change: SnoozeChange, title: string, threads: readonly Pick<Thread, "latest">[]): string {
  const ref = newUndoRef("snooze");
  const context = subjectsOf(threads);
  recordAction("mail", title, "", { context, ref });
  undoStack.push({ ref, label: title, context, run: () => takeBack(change, title) });
  return ref;
}

/** How a snooze or its end turned out: `ref` is its Undo, absent when nothing changed. */
export interface SnoozeOutcome {
  count: number;
  ref?: string;
}

/**
 * Puts these conversations away until `until`, or gives those already snoozed the new time. `via` says who asked when it
 * was not a click. Rejects with what the main process said when it refused.
 */
export async function snoozeConversations(threads: readonly Thread[], until: number, options: { via?: string } = {}): Promise<SnoozeOutcome> {
  if (threads.length === 0) return { count: 0 };
  const at = Date.now();
  const next = new Map(held);
  for (const thread of threads) {
    next.set(thread.id, { ...targetOf(thread), at, until, newest: Date.parse(thread.latest.date), awaiting: false, firedAt: null, seenAt: null });
  }
  show(next);
  try {
    const change = await api.snooze.set(threads.map(targetOf), until);
    const by = options.via ? ` via ${options.via}` : "";
    return { count: threads.length, ref: remember(change, `Snoozed ${counted(threads.length)} until ${composeTimeLabel(until)}${by}`, threads) };
  } catch (error) {
    await reload();
    throw error;
  }
}

/** Ends the snoozes of these conversations: they show in the list again, or no longer carry their reminder. */
export async function stopSnoozing(threads: readonly Thread[], options: { via?: string } = {}): Promise<SnoozeOutcome> {
  if (threads.length === 0) return { count: 0 };
  const next = new Map(held);
  for (const thread of threads) next.delete(thread.id);
  if (next.size !== held.size) show(next);
  try {
    // The main process says which were snoozed: the page may only just have opened (for the CLI) and not know them yet.
    const change = await api.snooze.clear(threads.map(targetOf));
    const count = change.before.length;
    if (count === 0) return { count };
    const by = options.via ? ` via ${options.via}` : "";
    const dismissed = change.before.every((snooze) => snoozeState(snooze) !== "waiting");
    const title = dismissed ? `Dismissed ${count === 1 ? "a reminder" : `${count} reminders`}${by}` : `Stopped snoozing ${counted(count)}${by}`;
    return { count, ref: remember(change, title, threads) };
  } catch (error) {
    await reload();
    throw error;
  }
}

/** The person looked at a conversation that came back: it leaves the top of the list. */
export function markSnoozeSeen(threadId: string): void {
  const snooze = held.get(threadId);
  if (!snooze || snoozeState(snooze) !== "back") return;
  show(new Map(held).set(threadId, { ...snooze, seenAt: Date.now() }));
  // expected: recorded by the main process; the conversation stays on top, which is where it was.
  api.snooze.seen([{ accountId: snooze.accountId, threadId: snooze.threadId }]).catch(() => reload());
}

/** Moves that deal with a conversation for good, so nothing is left to be reminded of. */
const ENDS_SNOOZE: ReadonlySet<MailAction> = new Set(["archive", "trash", "spam", "deleteForever"]);

/**
 * Ends the snoozes of the conversations these messages belong to when `action` files or deletes them. Answers with
 * what puts them back, for the Undo of the move; null when none was snoozed.
 */
export function endSnoozesMoved(action: MailAction, rows: readonly MessageSummary[]): (() => void) | null {
  if (held.size === 0 || !ENDS_SNOOZE.has(action)) return null;
  const ending = new Map<string, Snooze>();
  for (const row of rows) {
    const key = snoozeKey(row);
    const snooze = held.get(key);
    if (snooze) ending.set(key, snooze);
  }
  if (ending.size === 0) return null;
  const next = new Map(held);
  for (const key of ending.keys()) next.delete(key);
  show(next);
  const cleared = api.snooze.clear([...ending.values()].map(({ accountId, threadId }) => ({ accountId, threadId }))).catch(async () => {
    // expected: recorded by the main process; what is on screen goes back to what is stored.
    await reload();
    return null;
  });
  return () => void cleared.then((change) => change && takeBack(change, "ended a snooze"));
}
