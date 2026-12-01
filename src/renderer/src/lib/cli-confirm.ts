import { useSyncExternalStore } from "react";

import type { ConfirmCard, ConfirmDecision } from "@shared/cli-page";

/**
 * The requests that ask the person before the CLI does something that cannot be taken back. Several can wait
 * at once (an agent sending many messages): one is shown as a card, in the order they came, and all of them
 * can be seen as a list. `askPerson` resolves with the person's answer. The dialog that shows them lives with
 * the mail view (`CliConfirmDialog`).
 */

/** Why a request can no longer be answered: nobody did in time, or what it asked about is no longer wanted. */
export type TakenBack = "expired" | "withdrawn";

/** What became of a request: what the person answered, or why they no longer can. */
export type RequestAnswer = ConfirmDecision | TakenBack;

/** "Allow all" and "Reject all" leave a request younger than this: nobody has seen it yet. */
export const SEEN_AFTER_MS = 1000;

export interface ConfirmRequest {
  /** Numbered in the order they came. */
  id: number;
  card: ConfirmCard;
  /** When it came. */
  at: number;
  /** Null while it waits. */
  answer: RequestAnswer | null;
}

export interface ConfirmRequests {
  /** Every request since the last time none was waiting: answered ones stay, so the list does not move under the pointer. */
  items: readonly ConfirmRequest[];
  /** One card, the list of them all, or set aside as a pill so the person can use the app. */
  view: "card" | "list" | "aside";
  /** The request whose card was opened from the list. */
  openedId: number | null;
}

const NONE: ConfirmRequests = { items: [], view: "card", openedId: null };

let state = NONE;
let serial = 0;
/** What the main process calls each waiting question, and how to answer it. */
const asking = new Map<number, { askId: number; resolve: (decision: ConfirmDecision) => void }>();
const listeners = new Set<() => void>();

function change(next: ConfirmRequests): void {
  // Once nothing waits, the batch is over and the next request starts afresh.
  state = next.items.some((item) => item.answer === null) ? next : NONE;
  listeners.forEach((listener) => listener());
}

/** Adds a request and waits for the answer. `askId` is how the main process takes it back (`takeBackRequest`). */
export function askPerson(card: ConfirmCard, askId = 0): Promise<ConfirmDecision> {
  return new Promise((resolve) => {
    const id = ++serial;
    asking.set(id, { askId, resolve });
    change({ ...state, items: [...state.items, { id, card, at: Date.now(), answer: null }] });
  });
}

export function confirmRequests(): ConfirmRequests {
  return state;
}

export function waitingRequests(value: ConfirmRequests): ConfirmRequest[] {
  return value.items.filter((item) => item.answer === null);
}

/** The request whose card is on screen: the one opened from the list, else the oldest one waiting. */
export function shownRequest(value: ConfirmRequests): ConfirmRequest | null {
  const waiting = waitingRequests(value);
  return waiting.find((item) => item.id === value.openedId) ?? waiting[0] ?? null;
}

export function currentCard(): ConfirmCard | null {
  return shownRequest(state)?.card ?? null;
}

function marked(id: number, answer: RequestAnswer): ConfirmRequest[] {
  return state.items.map((item) => (item.id === id ? { ...item, answer } : item));
}

/** Answers one request. Opening it in the composer sets the others aside, since the dialog would cover the composer. */
export function answerRequest(id: number, decision: ConfirmDecision): void {
  const waiting = asking.get(id);
  if (!waiting) return;
  asking.delete(id);
  const opened = state.openedId === id;
  change({
    items: marked(id, decision),
    // A card opened from the list goes back to it.
    view: decision === "review" ? "aside" : opened ? "list" : state.view,
    openedId: opened ? null : state.openedId,
  });
  waiting.resolve(decision);
}

/** Answers every request that has been on screen long enough to be seen, one by one. */
export function answerAll(decision: "once" | "reject", now = Date.now()): void {
  for (const item of waitingRequests(state)) {
    if (now - item.at >= SEEN_AFTER_MS) answerRequest(item.id, decision);
  }
}

/** Answers the card on screen; the next one, if any, takes its place. */
export function answerCard(decision: ConfirmDecision): void {
  const shown = shownRequest(state);
  if (shown) answerRequest(shown.id, decision);
}

/** The main process takes a question back: it can no longer be answered. */
export function takeBackRequest(askId: number, reason: TakenBack): void {
  const found = [...asking].find(([, waiting]) => waiting.askId === askId);
  if (!found) return;
  const [id, waiting] = found;
  asking.delete(id);
  // The card on screen is not swapped for another one under the pointer: the list shows which one went.
  const onScreen = state.view === "card" && shownRequest(state)?.id === id;
  change({ items: marked(id, reason), view: onScreen ? "list" : state.view, openedId: state.openedId === id ? null : state.openedId });
  // Nobody is listening for this answer any more.
  waiting.resolve("reject");
}

export function showRequestList(): void {
  change({ ...state, view: "list", openedId: null });
}

export function openRequest(id: number): void {
  change({ ...state, view: "card", openedId: id });
}

/** Leaves every request waiting and gets the dialog out of the way. */
export function setRequestsAside(): void {
  change({ ...state, view: "aside", openedId: null });
}

export function bringRequestsBack(): void {
  change({ ...state, view: waitingRequests(state).length > 1 ? "list" : "card", openedId: null });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Re-renders the caller whenever a request comes, goes or is looked at differently. */
export function useConfirmRequests(): ConfirmRequests {
  return useSyncExternalStore(subscribe, confirmRequests);
}

/** Whether the dialog is on screen: the keys are its own then, not the mail view's. */
export function useCliDialogOpen(): boolean {
  return useSyncExternalStore(subscribe, () => state.view !== "aside" && state.items.length > 0);
}

/** Whether the requests are waiting as a pill, which takes room in the composers' tray. */
export function useRequestsAside(): boolean {
  return useSyncExternalStore(subscribe, () => state.view === "aside");
}
