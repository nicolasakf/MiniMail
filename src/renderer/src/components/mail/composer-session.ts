import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { toast } from "@/lib/toast";

import {
  MAX_ATTACHMENT_BYTES,
  MAX_DRAFT_ATTACHMENTS,
  type Account,
  type Contact,
  type Draft,
  type DraftAttachment,
  type SavedDraft,
} from "@shared/types";

import { api } from "@/lib/api";
import { composeForward } from "@shared/forward";

import { composeText, type ComposeSeed } from "@/lib/compose";
import {
  attachmentBytes,
  attachmentProblem,
  fieldsChanged,
  formatBytes,
  hasContent,
  resolveRecipients,
  sendProblem,
  sendStatus,
  toSavedDraft,
  type ComposerFields,
} from "@/lib/composer-state";
import { deleteDraft, newDraftId, removeServerDraft, saveDraft, showDraftSavedToast, useDrafts } from "@/lib/drafts";

import { restoreChosenVersion } from "./draft-versions";
import { plainBody, prepareRichBody } from "@/lib/rich-compose";
import { withTimeout } from "@/lib/timeout";
import { noteShownError } from "@/lib/events";
import { settleOutgoing, startOutgoing } from "@/lib/outgoing";

/**
 * What the composer is busy with. Only one thing happens at a time: every action starts by
 * claiming the phase, so a second click, a repeated shortcut or Esc during a save is ignored
 * instead of racing the first.
 */
export type ComposerPhase = "idle" | "attaching" | "saving" | "sending" | "detaching" | "closing";

/** A save, a send or a new window that takes longer than this has failed as far as the user is concerned. */
const SAVE_TIMEOUT_MS = 10_000;
const SEND_TIMEOUT_MS = 90_000;
const WINDOW_TIMEOUT_MS = 20_000;
const CLOSE_TIMEOUT_MS = 5_000;
const SLOW_SEND = "Sending is taking longer than expected. It may still go through, so check Sent before trying again.";

const messageOf = (reason: unknown): string => (reason instanceof Error ? reason.message : String(reason));

/** Reads a picked file into the base64 form a draft carries. */
function readAttachment(file: File): Promise<DraftAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const url = String(reader.result);
      resolve({
        filename: file.name,
        contentType: file.type || "application/octet-stream",
        contentBase64: url.slice(url.indexOf(",") + 1),
        addedViaCli: false,
      });
    };
    reader.readAsDataURL(file);
  });
}

interface SessionOptions {
  seed: ComposeSeed;
  accounts: readonly Account[];
  /** Closes the composer once what it holds has been sent, saved or handed on. */
  onClose: () => void | Promise<void>;
  /** An immediate send starts: the owner minimizes the composer so the user can carry on. */
  onSending?: () => void;
  /** An immediate send that started with `onSending` failed; the message is what the composer shows. */
  onSendFailed?: (message: string) => void;
  /** Brings this composer back on screen, for a reply that did not go out. */
  onReopen?: () => void;
  /** Whether the body holds only what the composer put there itself (the default signature). */
  isBlankBody?: () => boolean;
}

/**
 * Everything the composer holds and does, apart from how it looks: the fields, the draft that
 * Esc keeps, sending (now or later), moving into its own window, and closing.
 */
export function useComposerSession({ seed, accounts, onClose, onSending, onSendFailed, onReopen, isBlankBody }: SessionOptions) {
  const [accountId, setAccountId] = useState(seed.accountId || accounts[0]?.id || "");
  const [to, setTo] = useState<Contact[]>(seed.to);
  const [cc, setCc] = useState<Contact[]>(seed.cc);
  const [bcc, setBcc] = useState<Contact[]>(seed.bcc ?? []);
  const [toText, setToText] = useState(seed.pendingText?.to ?? "");
  const [ccText, setCcText] = useState(seed.pendingText?.cc ?? "");
  const [bccText, setBccText] = useState(seed.pendingText?.bcc ?? "");
  const [showCc, setShowCc] = useState(seed.cc.length > 0 || Boolean(seed.pendingText?.cc));
  const [showBcc, setShowBcc] = useState(Boolean(seed.bcc?.length || seed.pendingText?.bcc));
  const [subject, setSubject] = useState(seed.subject);
  const [sendAt, setSendAt] = useState(seed.sendAt);
  const [quoted, setQuoted] = useState(seed.quoted ?? "");
  const [forwarded, setForwarded] = useState(seed.forwarded);
  const [attachments, setAttachments] = useState<DraftAttachment[]>(seed.attachments ?? []);
  const [error, setError] = useState<string | null>(null);
  const [phase, setPhase] = useState<ComposerPhase>("idle");
  /** The error of the last send that failed; while the composer still shows it, the minimized pill is red. */
  const [failedSend, setFailedSend] = useState<string | null>(null);
  // Read when a send ends, long after the render that started it.
  const hooks = useRef({ onSending, onSendFailed, onReopen, isBlankBody });
  useLayoutEffect(() => {
    hooks.current = { onSending, onSendFailed, onReopen, isBlankBody };
  });

  /** What the editor was last filled with; `revision` goes up to fill it again, when the draft was replaced. */
  const [loaded, setLoaded] = useState({ body: seed.body, bodyHtml: seed.bodyHtml, revision: 0 });
  const loadedBody = useRef(seed.body);
  /** The body lives in the editor; it is read here only when something needs it, never per keystroke. */
  const bodyHtml = useRef<string | undefined>(seed.bodyHtml);
  /** Identifies the draft: stays the same across saves of one opening, so each replaces the last. */
  const draftId = useRef(seed.draftId ?? newDraftId());

  // The handlers below run long after the render that created them (a save awaits the disk), so
  // they read the newest values from here instead of the ones they were created with.
  const current = { accountId, to, cc, bcc, toText, ccText, bccText, subject, quoted, forwarded, sendAt, attachments };
  const latest = useRef(current);
  useLayoutEffect(() => {
    latest.current = current;
  });
  const readFields = useCallback((): ComposerFields => ({ ...latest.current, bodyHtml: bodyHtml.current }), []);
  const readBodyText = useCallback(
    () => (bodyHtml.current === undefined ? loadedBody.current : plainBody(bodyHtml.current)),
    [],
  );

  /** The body as it now stands is what the form opened with: the composer put something in it by itself. */
  const acceptBody = useCallback(() => {
    if (opened.current) opened.current = { ...opened.current, bodyHtml: bodyHtml.current };
  }, []);

  /** Whether there is something the person wrote or chose, so it is worth keeping as a draft. */
  const worthKeeping = useCallback(() => {
    const fields = readFields();
    return hooks.current.isBlankBody?.()
      ? hasContent({ ...fields, bodyHtml: undefined }, "")
      : hasContent(fields, readBodyText());
  }, [readBodyText, readFields]);

  /** What the form held when it opened, so closing an untouched form keeps nothing. */
  const opened = useRef<ComposerFields | null>(null);
  opened.current ??= readFields();
  const isChanged = useCallback(() => fieldsChanged(opened.current ?? readFields(), readFields()), [readFields]);

  const phaseRef = useRef<ComposerPhase>("idle");
  const enter = useCallback((next: Exclude<ComposerPhase, "idle">): boolean => {
    if (phaseRef.current !== "idle") return false;
    phaseRef.current = next;
    setPhase(next);
    return true;
  }, []);
  const leave = useCallback(() => {
    phaseRef.current = "idle";
    setPhase("idle");
  }, []);

  /** Set once the message has been sent, scheduled, discarded or moved to its own window. */
  const finished = useRef(false);
  /** Set when writing the draft failed: the next close discards it instead of failing again. */
  const saveFailed = useRef(false);

  const record = useCallback(
    () => toSavedDraft(readFields(), {
        id: draftId.current,
        mode: seed.mode,
        bodyText: readBodyText(),
        inReplyTo: seed.inReplyTo,
        serverMessageId: seed.serverMessageId,
      }),
    [readBodyText, readFields, seed.inReplyTo, seed.mode, seed.serverMessageId],
  );

  /**
   * Hands over to the owner, which removes the composer. If it cannot, or says it did and this is
   * still on screen a moment later, the composer unlocks instead of staying frozen.
   */
  const closeWatchdog = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(closeWatchdog.current), []);
  const finish = useCallback(async () => {
    phaseRef.current = "closing";
    setPhase("closing");
    try {
      await onClose();
    } catch (reason) {
      setError(`Could not close: ${messageOf(reason)}`);
      noteShownError("Could not close the composer", messageOf(reason));
      leave();
      return;
    }
    clearTimeout(closeWatchdog.current);
    closeWatchdog.current = setTimeout(() => {
      setError("This message could not be closed. Try again.");
      leave();
    }, CLOSE_TIMEOUT_MS);
  }, [leave, onClose]);

  /** Shows another state of this same draft: a version brought back, or what was just saved elsewhere. */
  const load = useCallback((draft: SavedDraft) => {
    setAccountId(draft.accountId);
    setTo(draft.to);
    setCc(draft.cc);
    setBcc(draft.bcc);
    setToText(draft.pendingText.to);
    setCcText(draft.pendingText.cc);
    setBccText(draft.pendingText.bcc);
    setShowCc(draft.cc.length > 0 || Boolean(draft.pendingText.cc));
    setShowBcc(Boolean(draft.bcc.length || draft.pendingText.bcc));
    setSubject(draft.subject);
    setSendAt(draft.sendAt);
    setQuoted(draft.quoted ?? "");
    setForwarded(draft.forwarded);
    setAttachments(draft.attachments ?? []);
    setError(null);
    bodyHtml.current = draft.bodyHtml;
    loadedBody.current = draft.body;
    opened.current = {
      accountId: draft.accountId, to: draft.to, cc: draft.cc, bcc: draft.bcc,
      toText: draft.pendingText.to, ccText: draft.pendingText.cc, bccText: draft.pendingText.bcc,
      subject: draft.subject, quoted: draft.quoted ?? "", forwarded: draft.forwarded,
      sendAt: draft.sendAt, attachments: draft.attachments ?? [], bodyHtml: draft.bodyHtml,
    };
    saveFailed.current = false;
    setLoaded((previous) => ({ body: draft.body, bodyHtml: draft.bodyHtml, revision: previous.revision + 1 }));
  }, []);

  // A draft changed elsewhere (by the CLI, or a restore from its menu) is shown, unless something was
  // typed here since it was opened or saved.
  const stored = useDrafts().find((draft) => draft.id === draftId.current);
  const seenAt = useRef(stored?.savedAt);
  useEffect(() => {
    if (!stored || stored.savedAt === seenAt.current) return;
    const first = seenAt.current === undefined;
    seenAt.current = stored.savedAt;
    // The first sight of it is what this composer opened with, or saved itself.
    if (!first && phaseRef.current === "idle" && !isChanged()) load(stored);
  }, [isChanged, load, stored]);

  /** Brings an earlier version of this draft back. What is on screen is kept as a version first. */
  const restoreVersion = useCallback(async (versionId: string) => {
    if (!enter("saving")) return;
    try {
      if (isChanged() && worthKeeping()) await withTimeout(saveDraft(record()), SAVE_TIMEOUT_MS, "Saving took too long.");
      const draft = await restoreChosenVersion(draftId.current, versionId);
      seenAt.current = draft.savedAt;
      load(draft);
    } catch (reason) {
      setError(`Could not restore the version: ${messageOf(reason)}`);
      noteShownError("Could not restore a version of a draft", messageOf(reason));
    }
    leave();
  }, [enter, isChanged, leave, load, record, worthKeeping]);

  /** Closes, keeping what was written as a draft (or removing the draft if it was emptied out). */
  const requestClose = useCallback(async () => {
    if (finished.current) {
      if (phaseRef.current === "idle") await finish();
      return;
    }
    if (!enter("saving")) return;
    if (!saveFailed.current && isChanged()) {
      try {
        if (worthKeeping()) {
          const saved = record();
          await withTimeout(saveDraft(saved), SAVE_TIMEOUT_MS, "Saving took too long.");
          showDraftSavedToast(saved.id);
        } else {
          // Emptied out on purpose: nothing worth keeping, and an older save of it should go too.
          await deleteDraft(draftId.current);
          await removeServerDraft(seed.serverMessageId, "discarded");
        }
      } catch (reason) {
        saveFailed.current = true;
        setError(`Could not save the draft: ${messageOf(reason)} Close again to discard it.`);
        noteShownError("Could not save the draft", messageOf(reason));
        leave();
        return;
      }
    }
    await finish();
  }, [enter, finish, isChanged, leave, record, seed.serverMessageId, worthKeeping]);

  /**
   * Saves the draft now, so a coding agent can read it by its id, and takes what is here as the new starting point:
   * a change the agent makes to the draft then shows in this composer, unless something was typed since. Resolves to
   * the draft's id, or null when it could not be saved.
   */
  const keepNow = useCallback(async (): Promise<string | null> => {
    if (finished.current || phaseRef.current !== "idle") return null;
    const before = { opened: opened.current, seenAt: seenAt.current };
    const saved = record();
    opened.current = readFields();
    seenAt.current = saved.savedAt;
    try {
      await withTimeout(saveDraft(saved), SAVE_TIMEOUT_MS, "Saving took too long.");
    } catch (reason) {
      opened.current = before.opened;
      seenAt.current = before.seenAt;
      setError(`Could not save the draft: ${messageOf(reason)}`);
      noteShownError("Could not save the draft", messageOf(reason));
      return null;
    }
    return saved.id;
  }, [readFields, record]);

  /** Closes and forgets the draft. */
  const discard = useCallback(async () => {
    if (!enter("saving")) return;
    finished.current = true;
    await deleteDraft(draftId.current);
    await removeServerDraft(seed.serverMessageId, "discarded");
    await finish();
  }, [enter, finish, seed.serverMessageId]);

  const send = useCallback(async () => {
    if (phaseRef.current !== "idle") return;
    const fields = readFields();
    const recipients = resolveRecipients(fields);
    const problem = sendProblem(fields, recipients);
    if (problem) return setError(problem);

    const rich = fields.bodyHtml === undefined ? null : prepareRichBody(fields.bodyHtml, fields.quoted);
    const forward = fields.forwarded ? composeForward(readBodyText(), rich?.html, fields.forwarded) : null;
    const html = forward?.html ?? rich?.html;
    const files = [...fields.attachments, ...(rich?.inline ?? []), ...(forward?.inline ?? [])];
    const fileProblem = attachmentProblem(files);
    if (fileProblem) return setError(fileProblem);
    const draft: Draft = {
      accountId: fields.accountId,
      to: recipients.to,
      cc: recipients.cc,
      bcc: recipients.bcc,
      subject: fields.subject.trim() || "(no subject)",
      text: forward?.text ?? composeText(readBodyText(), fields.quoted),
      ...(html ? { html } : {}),
      ...(files.length ? { attachments: files } : {}),
      inReplyTo: seed.inReplyTo,
    };

    if (!enter("sending")) return;
    setError(null);
    setFailedSend(null);
    // An immediate send goes out while the user keeps working; a scheduled one is only queued here, which is quick.
    const goesOutNow = !fields.sendAt;
    if (goesOutNow) hooks.current.onSending?.();
    // A reply takes its place in the conversation at once; it is told below how the sending went.
    const account = accounts.find((candidate) => candidate.id === draft.accountId);
    if (goesOutNow && account && draft.inReplyTo && draft.inReplyTo.mode !== "forward") {
      startOutgoing({
        id: draftId.current,
        repliesTo: draft.inReplyTo.nativeId,
        from: { name: account.displayName, email: account.email },
        draft,
        written: readBodyText(),
        reopen: hooks.current.onReopen,
      });
    }
    try {
      if (fields.sendAt) {
        // The scheduled copy lives here, so the server's draft goes; cancelling brings back a local draft.
        await withTimeout(api.delivery.schedule(record(), draft, fields.sendAt), SEND_TIMEOUT_MS, SLOW_SEND);
        toast.success("Message scheduled");
        if (api.system.demo) await removeServerDraft(seed.serverMessageId, "discarded");
      } else {
        await withTimeout(api.mail.send(draft, { id: draftId.current, serverMessageId: seed.serverMessageId }), SEND_TIMEOUT_MS, SLOW_SEND);
        settleOutgoing(draftId.current, "sent");
        toast.success("Message sent");
        if (api.system.demo) {
          await deleteDraft(draftId.current);
          await removeServerDraft(seed.serverMessageId, "sent");
        }
      }
    } catch (reason) {
      const message = messageOf(reason);
      setError(message);
      noteShownError("The composer hit an error", message);
      if (goesOutNow) {
        settleOutgoing(draftId.current, message === SLOW_SEND ? "unconfirmed" : "failed", message);
        setFailedSend(message);
        hooks.current.onSendFailed?.(message);
      }
      leave();
      return;
    }
    finished.current = true;
    await finish();
  }, [accounts, enter, finish, leave, readBodyText, readFields, record, seed.inReplyTo, seed.serverMessageId]);

  /** Moves the message into a window of its own; the draft continues there. */
  const detach = useCallback(async () => {
    if (!enter("detaching")) return;
    setError(null);
    try {
      const saved = record();
      if (isChanged() && worthKeeping()) {
        await withTimeout(saveDraft(saved), SAVE_TIMEOUT_MS, "Saving took too long.");
      }
      await withTimeout(api.composerWindow.open(saved), WINDOW_TIMEOUT_MS, "The new window did not open.");
    } catch (reason) {
      setError(messageOf(reason));
      noteShownError("The composer hit an error", messageOf(reason));
      leave();
      return;
    }
    finished.current = true;
    await finish();
  }, [enter, finish, isChanged, leave, record, worthKeeping]);

  const addFiles = useCallback(
    async (files: File[]) => {
      if (!files.length || !enter("attaching")) return;
      try {
        const have = latest.current.attachments;
        const bytes = have.reduce((sum, file) => sum + attachmentBytes(file), 0) + files.reduce((sum, file) => sum + file.size, 0);
        if (have.length + files.length > MAX_DRAFT_ATTACHMENTS || bytes > MAX_ATTACHMENT_BYTES) {
          setError(`Use up to ${MAX_DRAFT_ATTACHMENTS} attachments totaling ${formatBytes(MAX_ATTACHMENT_BYTES)}.`);
          return;
        }
        const added = await Promise.all(files.map(readAttachment));
        setError(null);
        setAttachments((previous) => [...previous, ...added]);
      } catch (reason) {
        setError(messageOf(reason));
      noteShownError("The composer hit an error", messageOf(reason));
      } finally {
        leave();
      }
    },
    [enter, leave],
  );

  const removeAttachment = useCallback((index: number) => {
    setAttachments((previous) => previous.filter((_, position) => position !== index));
  }, []);

  return {
    fields: { accountId, to, cc, bcc, toText, ccText, bccText, showCc, showBcc, subject, sendAt, quoted, forwarded, attachments },
    set: { setAccountId, setTo, setCc, setBcc, setToText, setCcText, setBccText, setShowCc, setShowBcc, setSubject, setSendAt, setQuoted, setForwarded },
    bodyHtml,
    acceptBody,
    loaded,
    draftId: draftId.current,
    restoreVersion,
    error,
    setError,
    phase,
    /** For the minimized pill: "sending" while the message goes out, "failed" while its error is still shown. */
    sendStatus: sendStatus(phase, failedSend, error),
    /** The form is locked while it saves, sends, moves or closes. Reading files in does not lock it. */
    locked: phase !== "idle" && phase !== "attaching",
    send,
    requestClose,
    discard,
    detach,
    keepNow,
    addFiles,
    removeAttachment,
    hasContent: worthKeeping,
  };
}

export type ComposerSession = ReturnType<typeof useComposerSession>;
