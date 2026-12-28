import { useSyncExternalStore } from "react";

import { toast } from "@/lib/toast";

import type { DraftVersionInfo } from "@shared/draft-versions";
import type { DraftAttachment, MessageDetail, SavedDraft } from "@shared/types";

import { api } from "./api";
import { isTypingTarget } from "./keyboard";
import { messageToText, type ComposeSeed } from "./compose";
import { reportError } from "@/lib/events";

export type { SavedDraft };

/**
 * Drafts live in a file on this computer, written by the main process, so they survive closing
 * the app and do not depend on which address the page was loaded from. They never reach the mail
 * server. This module keeps the list in memory for the screen and mirrors every change to disk.
 */
let cache: SavedDraft[] = [];
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
/** The earlier versions of each draft, read again whenever the drafts change. */
let versions: Record<string, DraftVersionInfo[]> = {};
let versionReads = 0;

/** The drafts the old version kept in the page's local storage; moved to disk once, then removed. */
const LEGACY_KEY = "minimail.drafts";

function publish(next: SavedDraft[]): void {
  cache = next;
  listeners.forEach((listener) => listener());
  void readVersions();
}

async function readVersions(): Promise<void> {
  const read = ++versionReads;
  try {
    const next = await api.drafts.versions();
    // A later read may have answered first.
    if (read !== versionReads) return;
    versions = next;
    listeners.forEach((listener) => listener());
  } catch (error) {
    reportError("drafts", "Could not read the earlier versions of drafts", error);
  }
}

function readLegacy(): SavedDraft[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(LEGACY_KEY) ?? "[]");
    return Array.isArray(parsed) ? (parsed as SavedDraft[]) : [];
  } catch (error) {
    reportError("storage", "Could not read the old local drafts", error);
    return [];
  }
}

async function loadFromDisk(): Promise<void> {
  let list = await api.drafts.list();
  if (!api.system.demo) {
    const legacy = readLegacy();
    if (legacy.length > 0) {
      try {
        // Oldest first, so the newest ends up first in the list.
        for (const draft of legacy.reverse()) list = await api.drafts.save(draft);
        window.localStorage.removeItem(LEGACY_KEY);
      } catch (error) {
        // Kept where it was and tried again next launch; nothing is lost.
        reportError("drafts", "Could not move the old local drafts to the new storage", error);
      }
    }
  }
  publish(list);
}

/** Starts reading the drafts (once). Safe to call from anywhere, any number of times. */
function ready(): Promise<void> {
  loading ??= loadFromDisk().catch((error) => {
    loading = null; // try again next time something asks
    reportError("drafts", "Could not load the drafts", error);
  });
  return loading;
}

/** Saved drafts, most recently saved first. */
export function listDrafts(): SavedDraft[] {
  void ready();
  return cache;
}

/**
 * Saves a draft to disk, replacing the one with the same id. Resolves only once the file is
 * written, and rejects when it could not be, so the caller never tells the user "saved" falsely.
 */
export async function saveDraft(draft: SavedDraft, expected?: string | null, by?: "cli"): Promise<void> {
  await ready();
  publish(await api.drafts.save(draft, expected, by));
}

/** Brings an earlier version of a draft back, keeping what was there as a version. */
export async function restoreDraft(id: string, versionId: string, expected?: string): Promise<{ previous: SavedDraft; draft: SavedDraft }> {
  await ready();
  const { drafts, previous, draft } = await api.drafts.restore(id, versionId, expected);
  publish(drafts);
  return { previous, draft };
}

export async function removeDraft(id: string, expected?: string | null): Promise<void> {
  await ready();
  publish(await api.drafts.remove(id, expected));
}

/** Removes a draft from disk. Never rejects: a failure is reported to the user with a toast. */
export async function deleteDraft(id: string): Promise<void> {
  try {
    await removeDraft(id);
  } catch (error) {
    toast.error(`Could not delete the draft: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function newDraftId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  void ready();
  const stop = api.drafts.onChanged(() => {
    void api.drafts.list().then(publish).catch((error) => reportError("drafts", "Could not refresh the drafts", error));
  });
  return () => { listeners.delete(listener); stop(); };
}

/** Re-renders the caller whenever a draft is saved or deleted. */
export function useDrafts(): SavedDraft[] {
  return useSyncExternalStore(subscribe, listDrafts);
}

/** The earlier versions of each draft that has any, newest first. */
export function useDraftVersions(): Record<string, DraftVersionInfo[]> {
  return useSyncExternalStore(subscribe, () => versions);
}

/** What the composer opens with to continue a saved draft. */
export function seedFromDraft(draft: SavedDraft): ComposeSeed {
  return {
    mode: draft.mode,
    accountId: draft.accountId,
    to: draft.to,
    cc: draft.cc,
    bcc: draft.bcc,
    pendingText: draft.pendingText,
    draftId: draft.id,
    subject: draft.subject,
    body: draft.body,
    bodyHtml: draft.bodyHtml,
    sendAt: draft.sendAt,
    attachments: draft.attachments,
    quoted: draft.quoted,
    forwarded: draft.forwarded,
    inReplyTo: draft.inReplyTo,
    serverMessageId: draft.serverMessageId,
  };
}

/**
 * What the composer opens with to continue a draft that sits in the mail server's Drafts folder
 * (started in a webmail or on a phone). The quoted original of a reply stays in the body text.
 */
export function seedFromServerDraft(message: MessageDetail, attachments: DraftAttachment[]): ComposeSeed {
  return {
    mode: "new",
    accountId: message.accountId,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject === "(no subject)" ? "" : message.subject,
    body: messageToText(message),
    attachments: attachments.map((file) => ({ ...file, addedViaCli: false })),
    serverMessageId: message.id,
  };
}

/**
 * Removes the server's copy of a draft once the composer is done with it: trashed when the user
 * discards it (so it can still be found), deleted for good once the message has been sent. Never
 * rejects; the draft is already dealt with locally, so a failure only gets a note.
 */
export async function removeServerDraft(id: string | undefined, how: "sent" | "discarded"): Promise<void> {
  if (!id) return;
  try {
    const [result] = await api.mail.act(how === "sent" ? "deleteForever" : "trash", [id]);
    if (result?.status === "failed") throw new Error(result.error);
  } catch (error) {
    toast.error(`The draft is still in your server's Drafts folder: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const DRAFT_TOAST_MS = 6000;

/** The draft the toast on screen offers to delete, so Backspace can act on it. */
let offered: { draftId: string; toastId: string } | null = null;
let removeKeyListener: (() => void) | null = null;

function forgetOffer(toastId: string): void {
  if (offered?.toastId !== toastId) return;
  offered = null;
  removeKeyListener?.();
  removeKeyListener = null;
}

function discardOffered(): void {
  if (!offered) return;
  const { draftId, toastId } = offered;
  forgetOffer(toastId);
  deleteDraft(draftId);
  toast.dismiss(toastId);
  toast("Draft deleted", { duration: 2500 });
}

/**
 * Tells the user the draft was kept. While that toast is up, Backspace (or its button) deletes the
 * draft. The key is caught before the app's own shortcuts, where Backspace would trash a
 * conversation, and is left alone while the user is typing in a field.
 */
export function showDraftSavedToast(draftId: string): void {
  if (offered) forgetOffer(offered.toastId);
  const toastId = `draft-saved-${draftId}`;
  offered = { draftId, toastId };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Backspace" && event.key !== "Delete") return;
    if (event.metaKey || event.ctrlKey || event.altKey || isTypingTarget(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    discardOffered();
  };
  window.addEventListener("keydown", onKeyDown, true);
  removeKeyListener = () => window.removeEventListener("keydown", onKeyDown, true);

  toast("Draft saved", {
    id: toastId,
    description: "Press Backspace to delete it",
    duration: DRAFT_TOAST_MS,
    action: { label: "Delete draft", onClick: discardOffered },
    onDismiss: () => forgetOffer(toastId),
    onAutoClose: () => forgetOffer(toastId),
  });
}
