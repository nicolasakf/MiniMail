import { useSyncExternalStore } from "react";

import type { Contact, Draft, MessageSummary } from "@shared/types";

/**
 * Replies on their way out. Their conversation shows each one from the moment Send is pressed until
 * the sent message itself comes back from the server. Kept in memory only, and only for this window.
 */
export interface OutgoingReply {
  /** The draft id of the composer that sends it, so a second try replaces the first. */
  id: string;
  /** The message it replies to (`inReplyTo.nativeId`), which says the conversation it belongs in. */
  repliesTo: string;
  from: Contact;
  draft: Draft;
  /** What was written, without the quoted history. */
  written: string;
  startedAt: number;
  /** "unconfirmed": the server took too long to answer, so it may or may not have gone. */
  status: "sending" | "sent" | "failed" | "unconfirmed";
  /** Why it is "failed" or "unconfirmed". */
  error?: string;
  /** Brings back the composer of one that did not go out. */
  reopen?: () => void;
}

let replies: readonly OutgoingReply[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly OutgoingReply[]): void {
  replies = next;
  listeners.forEach((listener) => listener());
}

export function startOutgoing(reply: Omit<OutgoingReply, "status" | "startedAt">): void {
  publish([...replies.filter((item) => item.id !== reply.id), { ...reply, status: "sending", startedAt: Date.now() }]);
}

export function settleOutgoing(id: string, status: "sent" | "failed" | "unconfirmed", error?: string): void {
  if (replies.some((item) => item.id === id)) publish(replies.map((item) => (item.id === id ? { ...item, status, error } : item)));
}

/** Removes one that did not go out, once its composer is back on screen (or gone) and speaks for it. */
export function dropUnsent(id: string): void {
  const unsent = (item: OutgoingReply) => item.id === id && (item.status === "failed" || item.status === "unconfirmed");
  if (replies.some(unsent)) publish(replies.filter((item) => !unsent(item)));
}

export const listOutgoing = (): readonly OutgoingReply[] => replies;

export function useOutgoing(): readonly OutgoingReply[] {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, listOutgoing);
}

/** How far the server's clock may be behind this computer's for a message with the same recipients. */
const CLOCK_SLACK_MS = 60_000;
/** The same, for one that also starts with the same words. */
const SAME_TEXT_SLACK_MS = 10 * 60_000;
const SAME_TEXT_LENGTH = 40;

const letters = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const addresses = (contacts: readonly Contact[]): string =>
  contacts.map((contact) => contact.email.toLowerCase()).sort().join(",");

function isSentCopy(message: MessageSummary, reply: OutgoingReply): boolean {
  if (message.id === reply.repliesTo || message.from.email.toLowerCase() !== reply.from.email.toLowerCase()) return false;
  const date = Date.parse(message.date);
  if (date >= reply.startedAt - CLOCK_SLACK_MS && addresses(message.to) === addresses(reply.draft.to)) return true;
  const written = letters(reply.written).slice(0, SAME_TEXT_LENGTH);
  return written !== "" && date >= reply.startedAt - SAME_TEXT_SLACK_MS && letters(message.snippet).startsWith(written);
}

/**
 * The replies that belong in the conversation made of `messages`, oldest first, each with the id of the
 * message it has come back as (null while it has not). One message answers for one reply only.
 */
export function outgoingInThread(
  outgoing: readonly OutgoingReply[],
  messages: readonly MessageSummary[],
): { reply: OutgoingReply; arrivedAs: string | null }[] {
  const ids = new Set(messages.map((message) => message.id));
  const claimed = new Set<string>();
  return outgoing
    .filter((reply) => ids.has(reply.repliesTo))
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((reply) => {
      // One the server refused has no copy to wait for.
      const copy = reply.status === "failed"
        ? undefined
        : messages.find((message) => !claimed.has(message.id) && isSentCopy(message, reply));
      if (copy) claimed.add(copy.id);
      return { reply, arrivedAs: copy?.id ?? null };
    });
}
