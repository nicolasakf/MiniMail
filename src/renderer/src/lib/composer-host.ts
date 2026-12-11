/**
 * Where an open composer is shown ("hosted"), and how that changes. Kept apart from the components so the
 * rules can be tested; `mail-app.tsx` holds the state and the components only draw it.
 *
 * A composer is one session (`useComposerSession`, mounted once in `mail-app.tsx`) and has one host at a time:
 *
 *  - **tray**: minimized, a pill with the other minimized ones.
 *  - **inline**: a card at the end of the conversation it replies to, while that conversation is on screen
 *    (`inlineIn` names the slot of that conversation's `ThreadView`).
 *  - **floating**: the card over the mail at the bottom corner (also expanded, over the whole window).
 *
 * Only `inlineIn` and `minimized` change when the host changes, never the session, so nothing typed, attached
 * or saved is touched: the composer's panel is moved to its new place, not created again.
 *
 * The transitions: a reply starts inline when it starts from the conversation on screen. It moves out when the
 * conversation leaves the screen, on Minimize, Expand, the move-out key or another composer opening, and it moves
 * back in only when the person asks (`popIn`, the move-into-the-conversation key of the floating composer). The key
 * is there for every floating reply or forward, wherever the person is: when the conversation it replies to is not on
 * screen, the key opens it first (`conversationRequest`) and the composer moves in as soon as it is shown (`repliesIn`).
 */

import { NOTIFY_FOLDERS, type OpenConversationRequest } from "@shared/notifications";
import type { MessageSummary } from "@shared/types";

/** How a composer is asked for: `inline` when it starts from the conversation on screen and belongs at its end. */
export interface ComposeOptions {
  inline?: boolean;
}

/** What a composer's host depends on. */
export interface HostedCompose {
  id: number;
  minimized: boolean;
  /** The conversation slot it replies in, or null when it floats. */
  inlineIn: number | null;
}

export type ComposerHost = "tray" | "inline" | "floating";

/** Where this composer is drawn, given the slot of the conversation on screen (null when none is). */
export function hostOf(item: Pick<HostedCompose, "minimized" | "inlineIn">, shownSlot: number | null): ComposerHost {
  if (item.minimized) return "tray";
  return item.inlineIn !== null && item.inlineIn === shownSlot ? "inline" : "floating";
}

/**
 * The conversation on screen changed (Back, Esc, another conversation, another folder, the split pane closed):
 * every composer that was inline in a conversation that is no longer shown pops out into the floating one, with
 * the same session. Returns the same array when nothing pops out.
 */
export function popOutAway<T extends Pick<HostedCompose, "inlineIn">>(items: readonly T[], shownSlot: number | null): readonly T[] {
  const leaves = (item: T) => item.inlineIn !== null && item.inlineIn !== shownSlot;
  return items.some(leaves) ? items.map((item) => (leaves(item) ? { ...item, inlineIn: null } : item)) : items;
}

/** Takes one composer out of its conversation into the floating one (Expand does this). */
export function popOut<T extends Pick<HostedCompose, "id" | "inlineIn">>(items: readonly T[], id: number): readonly T[] {
  return items.some((item) => item.id === id && item.inlineIn !== null)
    ? items.map((item) => (item.id === id ? { ...item, inlineIn: null } : item))
    : items;
}

/** Moves a floating composer to the end of the conversation on screen (the person asked for it). */
export function popIn<T extends Pick<HostedCompose, "id" | "minimized" | "inlineIn">>(items: readonly T[], id: number, slot: number): readonly T[] {
  return items.some((item) => item.id === id && !item.minimized && item.inlineIn !== slot)
    ? items.map((item) => (item.id === id ? { ...item, inlineIn: slot } : item))
    : items;
}

/**
 * Whether a composer is a reply (or forward) to a message of the conversation on screen, so it can be moved into it.
 * `repliedTo` is the message's id (`inReplyTo.nativeId`), `messageIds` those of the conversation's messages.
 */
export function repliesIn(repliedTo: string | undefined, messageIds: readonly string[]): boolean {
  return Boolean(repliedTo) && messageIds.includes(repliedTo as string);
}

/**
 * What to ask the page to open so the conversation of `message` (the one a floating composer replies to) is on
 * screen: its own folder when the lists have it (a folder that has no list of its own opens in the Inbox, and
 * the stored mail shows the conversation if the list does not hold it).
 */
export function conversationRequest(message: Pick<MessageSummary, "id" | "accountId" | "threadId" | "folder">): OpenConversationRequest {
  const folder = message.folder === "sent" || (NOTIFY_FOLDERS as readonly string[]).includes(message.folder) ? message.folder : "inbox";
  return { accountId: message.accountId, threadId: message.threadId, folder: folder as OpenConversationRequest["folder"], messageId: message.id };
}

/**
 * Minimizes every composer but `exceptId` (at most one is out of the tray). One that was inline pops out of its
 * conversation as it goes to the tray, so restoring it brings it back floating.
 */
export function minimizeOthers<T extends HostedCompose>(items: readonly T[], exceptId?: number): T[] {
  return items.map((item) => (item.id === exceptId ? item : { ...item, minimized: true, inlineIn: null }));
}

/** Minimizes one composer (leaving its conversation), or restores it (floating) and minimizes the others. */
export function setMinimized<T extends HostedCompose>(items: readonly T[], id: number, minimized: boolean): T[] {
  if (!minimized) return minimizeOthers(items, id).map((item) => (item.id === id ? { ...item, minimized: false } : item));
  return items.map((item) => (item.id === id ? { ...item, minimized: true, inlineIn: null } : item));
}

/**
 * Brings a composer that is already open back (a draft opened again): it is the one out of the tray, in the
 * slot it was asked for (null: floating), and the others are minimized.
 */
export function showExisting<T extends HostedCompose>(items: readonly T[], id: number, slot: number | null): T[] {
  return minimizeOthers(items, id).map((item) => (item.id === id ? { ...item, minimized: false, inlineIn: slot } : item));
}

/**
 * Where to scroll a conversation so that a card is in the middle of the view (a reply that just opened), or at its
 * top when it is taller than the view, so that its beginning stays visible. Positions are viewport coordinates; the
 * answer is the new `scrollTop`, never above the start (the end is the scroller's own limit: it keeps room below).
 */
export function scrollToCenter(
  card: { top: number; bottom: number },
  view: { top: number; bottom: number },
  scrollTop: number,
  margin = 16,
): number {
  const cardHeight = card.bottom - card.top;
  const viewHeight = view.bottom - view.top;
  if (cardHeight + 2 * margin > viewHeight) return Math.max(0, scrollTop + card.top - view.top - margin);
  return Math.max(0, scrollTop + card.top - view.top - (viewHeight - cardHeight) / 2);
}
