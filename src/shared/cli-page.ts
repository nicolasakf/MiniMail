import type { SettingsPatch } from "./cli-settings";
import type { Category, Contact, DraftAttachment, MailAction, MessageDetail, MessageSummary, SavedDraft } from "./types";

/**
 * A draft the CLI asks the page to write. A reply or forward is built by the page the way the composer
 * builds it (quoted original, `Re:`, who it goes to); what is given here is added to or replaces that.
 */
export interface DraftCompose {
  mode: "new" | "reply" | "replyAll" | "forward";
  /** For a new message: the account it is written from. A reply uses the account of the original. */
  accountId: string;
  /** The message being answered or forwarded. */
  original?: MessageDetail;
  to?: Contact[];
  cc?: Contact[];
  bcc?: Contact[];
  subject?: string;
  body?: string;
  attachments?: DraftAttachment[];
  /** A forward that includes the original's files. */
  withAttachments?: boolean;
  /** `body` is taken as typed: no Markdown or HTML is read in it. */
  literal?: boolean;
}

/** What `draft edit` changes: recipients and subject are replaced, the body or one passage of it is replaced, files are added. */
export interface DraftChanges {
  to?: Contact[];
  cc?: Contact[];
  bcc?: Contact[];
  subject?: string;
  body?: string;
  /** `body`, or what `passage` puts in, is taken as typed: no Markdown or HTML is read in it. */
  literal?: boolean;
  /** The one place in the text that changes, and what goes there; the rest is left as it is. */
  passage?: { find: string; replace: string };
  attachments?: DraftAttachment[];
}

/**
 * What the person is asked about before something that cannot be taken back. The card shows exactly what
 * will happen; "via CLI" and who asked are part of it.
 */
export type ConfirmCard =
  | {
      action: "send";
      /** The draft being sent, so the card can open it in the composer. */
      draftId: string;
      from: string;
      to: string[];
      cc: string[];
      bcc: string[];
      subject: string;
      /** The start of the message, so the person sees what is going out. */
      preview: string;
      /** How many characters of the message come after the preview and are not shown. */
      previewHidden: number;
      files: { filename: string; size: number }[];
      /** The agent attached files to this draft: it always asks, and "always allow" is not offered. */
      filesFromCli: boolean;
      filesFromUnknownSource?: boolean;
      /** When it goes out, for a scheduled send; null for now. */
      sendAt: number | null;
      /** Recipients that are not on the allowed list yet: what "always allow" would add. */
      newRecipients: string[];
      canAlways: boolean;
    }
  | { action: "code"; sender: string; email: string; subject: string }
  | {
      action: "save-attachment";
      sender: string;
      email: string;
      subject: string;
      file: { filename: string; contentType: string; size: number; kind: string };
      /** The receiving server could not verify the sender: the address may be forged. */
      unverified: boolean;
    }
  | { action: "delete"; count: number; sample: { sender: string; subject: string }[]; search: string | null }
  | { action: "categories delete"; name: string }
  | { action: "unsubscribe"; lists: { sender: string; email: string; messages: number }[]; skipped: number }
  | { action: "invitation"; answer: "accept" | "maybe" | "decline"; title: string; when: string | null; organizer: string | null; location: string | null };

/**
 * "review" is a send card's "open it in the composer": the agent is told no, and the person looks over the draft
 * and sends it themselves. "always" is for what is not about people (unsubscribing, invitations). A message is
 * allowed for good address by address: `allow` sends it and stops asking for those.
 */
export type ConfirmDecision = "reject" | "once" | "always" | "review" | { allow: string[] };

/** How an unsubscribe went, per list. A sender that only has a web page is reported, never opened for the agent. */
export interface UnsubscribeOutcome {
  done: number;
  manual: { sender: string; host: string }[];
  failed: { sender: string; error: string }[];
  /** Messages with no way to unsubscribe. */
  skipped: number;
  /** Lists the person had already unsubscribed from. */
  alreadyDone: number;
}

/** A draft as the CLI is told about it: who it goes to and what it is called, never its text. */
export interface DraftInfo {
  id: string;
  accountId: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  files: string[];
}

export function draftInfo(draft: SavedDraft): DraftInfo {
  return {
    id: draft.id,
    accountId: draft.accountId,
    to: draft.to.map(({ email }) => email),
    cc: draft.cc.map(({ email }) => email),
    bcc: draft.bcc.map(({ email }) => email),
    subject: draft.subject,
    files: (draft.attachments ?? []).map(({ filename }) => filename),
  };
}

export interface PreparedDraftBody {
  html: string;
  inline: DraftAttachment[];
}

/**
 * What the main process asks the page to do for the CLI. The page does it with the same code as a
 * click (the mail actions, the lists, the undo stack), so each thing the CLI does has a Log row marked
 * "via CLI" and an Undo, and the lists it changes (the block list, priority) are the page's own.
 * The main process resolves everything it can first (which messages, which conversations), so the page
 * only has to act.
 */
export type PageRequest =
  /** Move, flag or pin these messages. `settleMs` is how long to wait for the server to take them all (a large change waits longer). */
  | { kind: "mail"; action: MailAction; rows: MessageSummary[]; settleMs?: number; extension?: string }
  /** File conversations under a category (or none). `before` is where each is now, for the Undo. */
  | { kind: "category"; categoryId: string | null; threads: { key: string; before: string | null }[] }
  | { kind: "category-definitions"; before: Category[]; after: Category[]; deleted?: string }
  /**
   * Block, mark as priority or mute senders, domains or conversations. Blocking also moves the mail
   * already here from them to the Trash (`trash`), as one action with the block.
   */
  | {
      kind: "list";
      list: "block" | "priority" | "mute";
      entry: "senders" | "domains" | "threads";
      values: string[];
      on: boolean;
      accountIds: string[];
      trash: MessageSummary[];
    }
  /** Snooze the conversations of these messages until a time (ms), or end their snoozes (null). */
  | { kind: "snooze"; rows: MessageSummary[]; until: number | null }
  /**
   * Show conversations as one. `rows` hold every stored message of each conversation named, so the page can tell
   * which one started first.
   */
  | { kind: "merge"; rows: MessageSummary[] }
  /**
   * Take merged conversations apart. `rows` are as for a merge; `which` names the conversations to take out (the
   * thread ids the server gave them), or is null to split each one completely.
   */
  | { kind: "split"; rows: MessageSummary[]; which: string[] | null }
  /** Write, change or delete a draft. They live on this computer; nothing is sent. */
  | { kind: "draft"; op: "create"; compose: DraftCompose }
  /** `hideLinks` says how the agent was shown the draft. With `check`, nothing is saved: it only says whether it could be. */
  | { kind: "draft"; op: "edit"; id: string; expected: string; changes: DraftChanges; hideLinks: boolean; check?: boolean }
  | { kind: "draft"; op: "delete"; id: string; expected: string }
  | { kind: "draft"; op: "restore"; id: string; versionId: string; expected: string }
  | { kind: "draft"; op: "import"; message: MessageDetail }
  | { kind: "draft-body"; html: string; quoted: string }
  /** Change settings the way the Settings pages do. The main process has validated the patch against `settingsEditSchema`. */
  | { kind: "settings"; patch: SettingsPatch }
  /** Ask the person, with a card in the app, before something that cannot be taken back. */
  | { kind: "confirm"; card: ConfirmCard; askId: number }
  /** Its card can no longer be answered: nobody did in time, or what it asked about is no longer wanted. */
  | { kind: "withdraw"; askId: number; reason: "expired" | "withdrawn" }
  /** Unsubscribe from the lists behind these messages. The person was asked first. */
  | { kind: "unsubscribe"; rows: MessageSummary[] }
  /** Take back one of the CLI's own actions. */
  | { kind: "undo"; ref: string };

/** How it ended: "nothing" when there was nothing to change, "timeout" when the server never answered. */
export type PageOutcome = "applied" | "failed" | "undone" | "timeout" | "nothing";

export interface PageResult {
  outcome: PageOutcome;
  /** How many messages, conversations or entries it changed. */
  count: number;
  /** The Undo of what was done, when it can be undone. */
  ref?: string;
  /** The draft that was written, changed or deleted. */
  draft?: DraftInfo;
  /** Why a draft was not written: a mistake in what was asked, said back to the caller. */
  refused?: string;
  draftBody?: PreparedDraftBody;
  /** The person's answer to a card. */
  decision?: ConfirmDecision;
  unsubscribe?: UnsubscribeOutcome;
}

/** The page's answer to a request, by the id the request carried. */
export type PageReply = { id: number; ok: true; result: PageResult } | { id: number; ok: false; error: string };
