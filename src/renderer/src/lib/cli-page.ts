import { aiRequestTouched, type AiRequestPatch } from "@shared/ai-request";
import { isBlockedEntry, type BlockKind } from "@shared/blocklist";
import { formattedHtml, htmlToMarkup, plainTextOf, replaceInHtml } from "@shared/draft-markup";
import { DraftRefusal, FORWARD_MARKER, imageSources, maskDraft, plainEditorHtml, restoreHidden } from "@shared/draft-passage";
import { draftInfo, type ConfirmCard, type ConfirmDecision, type DraftChanges, type DraftCompose, type PageRequest, type PageResult, type UnsubscribeOutcome } from "@shared/cli-page";
import type { NotificationSettings } from "@shared/notifications";
import type { PriorityKind } from "@shared/priority";
import { notificationChanges, notificationsAfter, notificationValues, shortcutsAfter } from "@shared/cli-settings";
import { groupThreads } from "@shared/threads";
import { draftCarriesCode } from "@shared/verification-code";
import type { Account, Category, ComposeMode, DraftAttachment, MailAction, MessageSummary, SaveCategoriesOptions, SavedDraft } from "@shared/types";

import type { ActResult } from "@/hooks/use-mailbox";
import { getBlockList } from "@/lib/blocklist";
import { buildReplySeed, loadForwardFiles, newMessageSeed, withForwardFiles } from "@/lib/compose";
import { attachmentProblem } from "@/lib/composer-state";
import { countedTargets, recordAction, recordInfo, reportError } from "@/lib/events";
import { mutedCheck, withMute } from "@/lib/mute";
import { applyColorMode, currentColorMode } from "@/lib/color-mode";
import { setBlockedClearingPriority, setPriority } from "@/lib/priority";
import { savedPref, savePref } from "@/lib/saved-prefs";
import { snoozeConversations, stopSnoozing } from "@/lib/snooze";
import { mergeConversations, splitConversations, type LinkDeps } from "@/lib/thread-links";
import { newUndoRef, undoStack } from "@/lib/undo-stack";
import { restoreDraftVersion } from "@/lib/draft-versions";
import { seedFromServerDraft } from "@/lib/drafts";
import type { DraftText } from "@/lib/editor-html";
import { prepareRichBody } from "@/lib/rich-compose";

/** How long to wait for the server to take a command before saying it is still waiting. */
const SETTLE_MS = 20_000;
const VIA = "CLI";

/** What the page offers the CLI: the same functions its buttons and menus use. */
export interface PageDeps {
  perform: (action: MailAction, ids: string[], rows: readonly MessageSummary[], options: { via: string }) => ActResult;
  settle: (batch: number, timeoutMs: number) => Promise<"applied" | "failed" | "undone" | "timeout">;
  assignCategory: (
    threadKeys: string[],
    categoryId: string | null,
    options: { known: ReadonlyMap<string, string | null>; via: "cli" },
  ) => Promise<string | undefined>;
  saveCategories: (categories: Category[], options: SaveCategoriesOptions) => Promise<void>;
  /** The notification settings (where muting lives), or null until they have loaded. */
  notifySettings: () => NotificationSettings | null;
  updateNotify: (change: (current: NotificationSettings) => NotificationSettings) => Promise<void>;
  /** Changes the extra fields of the AI requests and answers with the change that takes it back. */
  applyAiRequest: (patch: AiRequestPatch) => Promise<AiRequestPatch>;
  /** Shows a card and waits for the person's answer. */
  ask: (card: ConfirmCard, askId: number) => Promise<ConfirmDecision>;
  /** The card can no longer be answered. */
  withdraw: (askId: number, reason: "expired" | "withdrawn") => void;
  /** What merging and splitting conversations need of the page. */
  links: LinkDeps;
  /** Unsubscribes from the lists behind these messages (the person was asked first). */
  unsubscribe: (rows: readonly MessageSummary[]) => Promise<UnsubscribeOutcome>;
  /** The connected accounts, for the composer's own rules about who a reply goes to. */
  accounts: () => Account[];
  /** The text with the account's default signature under it, where Settings add it to this kind of message (see `signedBody`); null when none goes there. */
  signedBody: (
    accountId: string,
    mode: ComposeMode,
    written: string,
    options?: { below?: string; keepFrom?: string; html?: boolean },
  ) => Promise<{ body: string; bodyHtml: string } | null>;
  /** The formatted editor's side of a draft, which needs a page to read HTML. */
  draftText: DraftText;
  /** Downloads one file of a message, for a forward that includes them. */
  attachmentContent: (messageId: string, attachmentId: string) => Promise<DraftAttachment>;
  /** The drafts kept on this computer. `save` and `remove` reject when the file could not be written. */
  drafts: {
    list: () => Promise<SavedDraft[]> | SavedDraft[];
    save: (draft: SavedDraft, expected?: string | null, by?: "cli") => Promise<void>;
    restore: (id: string, versionId: string, expected?: string) => Promise<{ previous: SavedDraft; draft: SavedDraft }>;
    remove: (id: string, expected?: string | null) => Promise<void>;
    trashServer: (id: string) => Promise<void>;
    newId: () => string;
  };
}

const NOTHING: PageResult = { outcome: "nothing", count: 0 };

async function block(request: Extract<PageRequest, { kind: "list" }>, deps: PageDeps): Promise<PageResult> {
  const kind = request.entry as BlockKind;
  const list = getBlockList();
  const changing = request.values.filter((value) => isBlockedEntry(list, kind, value) !== request.on);
  if (changing.length === 0) return NOTHING;
  setBlockedClearingPriority(kind, changing, request.on);
  const title = `${request.on ? "Blocked" : "Unblocked"} ${countedTargets(kind, changing.length)} via ${VIA}`;
  const ref = newUndoRef("block");
  const context = changing.join(", ");
  recordAction("mail", title, "", { context, ref });
  const entry = { ref, label: title, context, run: () => setBlockedClearingPriority(kind, changing, !request.on) };
  const moving = request.on ? request.trash : [];
  if (moving.length === 0) {
    undoStack.push(entry);
    return { outcome: "applied", count: changing.length, ref };
  }
  // One Undo takes back the block and the move to the Trash it caused (unblocking first, or the sweep would undo the restore).
  let batch: number | undefined;
  undoStack.group(entry, () => {
    batch = deps.perform("trash", moving.map((row) => row.id), moving, { via: VIA }).batch;
  });
  if (batch !== undefined) await deps.settle(batch, SETTLE_MS);
  return { outcome: "applied", count: changing.length, ref };
}

async function mute(request: Extract<PageRequest, { kind: "list" }>, deps: PageDeps): Promise<PageResult> {
  const settings = deps.notifySettings();
  if (!settings) throw new Error("The notification settings have not loaded yet. Try again in a moment.");
  const kind = request.entry;
  const isMuted = mutedCheck(settings, request.accountIds);
  const changing = request.values.filter((value) => isMuted(kind, value) !== request.on);
  if (changing.length === 0) return NOTHING;
  await deps.updateNotify((current) => withMute(current, request.accountIds, kind, changing, request.on));
  const title = `${request.on ? "Muted" : "Unmuted"} ${countedTargets(kind, changing.length)} via ${VIA}`;
  const ref = newUndoRef("mute");
  const context = changing.join(", ");
  recordAction("notifications", title, "", { context, ref });
  undoStack.push({
    ref,
    label: title,
    context,
    run: () => void deps.updateNotify((current) => withMute(current, request.accountIds, kind, changing, !request.on)),
  });
  return { outcome: "applied", count: changing.length, ref };
}

async function snooze(request: Extract<PageRequest, { kind: "snooze" }>): Promise<PageResult> {
  const threads = groupThreads(request.rows);
  const { count, ref } = request.until === null
    ? await stopSnoozing(threads, { via: VIA })
    : await snoozeConversations(threads, request.until, { via: VIA });
  return ref ? { outcome: "applied", count, ref } : NOTHING;
}

async function merge(request: Extract<PageRequest, { kind: "merge" }>, deps: PageDeps): Promise<PageResult> {
  const outcome = await mergeConversations(groupThreads(request.rows), deps.links, { via: VIA });
  return outcome.status === "done" ? { outcome: "applied", count: outcome.count, ref: outcome.ref } : NOTHING;
}

async function split(request: Extract<PageRequest, { kind: "split" }>, deps: PageDeps): Promise<PageResult> {
  const outcome = await splitConversations(groupThreads(request.rows), request.which ?? undefined, deps.links, { via: VIA });
  return outcome.status === "done" ? { outcome: "applied", count: outcome.count, ref: outcome.ref } : NOTHING;
}

/**
 * Changes the settings of a patch the way the Settings pages do, each through the page's own setter, and records one
 * Log row "via CLI" with one Undo that puts every one of them back. What is already as asked is left alone.
 */
async function applySettings(request: Extract<PageRequest, { kind: "settings" }>, deps: PageDeps): Promise<PageResult> {
  const { patch } = request;
  const undos: (() => void | Promise<void>)[] = [];
  const touched: string[] = [];
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

  // First, since it is the one that can be refused: nothing else is changed then.
  if (patch.aiRequest) {
    const wanted = patch.aiRequest;
    const back = await deps.applyAiRequest(wanted);
    const paths = aiRequestTouched(wanted, back);
    if (paths.length > 0) {
      undos.push(async () => void (await deps.applyAiRequest(back)));
      touched.push(...paths);
    }
  }

  if (patch.notifications) {
    const current = deps.notifySettings();
    if (!current) throw new Error("The notification settings have not loaded yet. Try again in a moment.");
    const { changes, undo } = notificationChanges(notificationValues(current), patch.notifications);
    if (changes.length > 0) {
      const notifications = patch.notifications;
      await deps.updateNotify((now) => notificationsAfter(now, notifications));
      undos.push(() => deps.updateNotify((now) => notificationsAfter(now, undo)));
      touched.push(...changes.map(({ path }) => path));
    }
  }

  if (patch.shortcuts) {
    const before = savedPref("shortcuts");
    const next = shortcutsAfter(before, patch.shortcuts);
    if (!same(before, next)) {
      savePref("shortcuts", next);
      undos.push(() => savePref("shortcuts", before));
      touched.push("shortcuts");
    }
  }
  if (patch.view) {
    for (const key of ["view", "unreadOnly", "shownFolders"] as const) {
      const wanted = patch.view[key];
      const before = savedPref(key);
      if (wanted === undefined || same(before, wanted)) continue;
      savePref(key, wanted as never);
      undos.push(() => savePref(key, before as never));
      touched.push(`view.${key}`);
    }
  }
  if (patch.appearance?.colorMode !== undefined) {
    const before = currentColorMode();
    if (before !== patch.appearance.colorMode) {
      applyColorMode(patch.appearance.colorMode);
      undos.push(() => applyColorMode(before));
      touched.push("appearance.colorMode");
    }
  }
  if (touched.length === 0) return NOTHING;
  const title = `Changed ${touched.length === 1 ? "a setting" : `${touched.length} settings`} via ${VIA}`;
  const ref = newUndoRef("settings");
  const context = touched.join(", ");
  recordAction("settings", title, "", { context, ref });
  undoStack.push({
    ref,
    label: title,
    context,
    run: () => {
      for (const undo of undos.slice().reverse()) void undo();
    },
  });
  return { outcome: "applied", count: touched.length, ref };
}

/** The draft a reply, forward or new message starts from, built the way the composer builds it. */
async function draftFromCompose(compose: DraftCompose, deps: PageDeps): Promise<SavedDraft> {
  let seed =
    compose.mode === "new" || !compose.original
      ? newMessageSeed(compose.accountId)
      : buildReplySeed(compose.original, compose.mode, deps.accounts());
  // As in the composer, a forward carries the original's files only when asked to.
  if (compose.mode === "forward" && compose.original && compose.original.attachments.length > 0) {
    const files = compose.withAttachments ? await loadForwardFiles(compose.original, deps.attachmentContent) : [];
    seed = withForwardFiles(seed, files.map((file) => ({ ...file, addedViaCli: true })));
  }
  const files = [...(seed.attachments ?? []), ...(compose.attachments ?? [])];
  const problem = attachmentProblem(files);
  if (problem) throw new Error(problem);
  const written = compose.body ?? "";
  // The default signature goes in as in the composer; a plain-text forward keeps its original under it.
  const plainForward = seed.mode === "forward" && !seed.forwarded;
  const below = plainForward ? seed.body : "";
  const html = compose.literal ? null : formattedHtml(written);
  const signed = html !== null
    ? await htmlBody(seed.accountId, seed.mode, html, new Set(), { below }, deps)
    : await deps.signedBody(seed.accountId, seed.mode, written, { below });
  return {
    id: deps.drafts.newId(),
    savedAt: new Date().toISOString(),
    mode: seed.mode,
    accountId: seed.accountId,
    to: compose.to ?? seed.to,
    // A reply-all keeps the original's other recipients; anything given is added to them.
    cc: compose.mode === "replyAll" ? [...seed.cc, ...(compose.cc ?? [])] : (compose.cc ?? seed.cc),
    bcc: compose.bcc ?? [],
    pendingText: { to: "", cc: "", bcc: "" },
    subject: compose.subject ?? seed.subject,
    // A plain-text forward carries the original in the body; an HTML one and a reply's quote are kept apart, as in the composer.
    body: compose.mode === "forward" ? `${written}${seed.body}` : written,
    ...signed,
    ...(files.length > 0 ? { attachments: files } : {}),
    ...(seed.quoted ? { quoted: seed.quoted } : {}),
    ...(seed.forwarded ? { forwarded: seed.forwarded } : {}),
    ...(seed.inReplyTo ? { inReplyTo: seed.inReplyTo } : {}),
  };
}

/** The original that a plain-text forward carries inside its body, from the marker line on. */
function forwardedBelow(previous: SavedDraft): string {
  if (previous.mode !== "forward" || previous.forwarded) return "";
  const at = previous.body.indexOf(FORWARD_MARKER);
  return at < 0 ? "" : previous.body.slice(at);
}

type DraftBody = Pick<SavedDraft, "body" | "bodyHtml">;

/** A body with formatting: as the composer would hold it, with the signature and a plain-text forward's original under it. */
async function htmlBody(
  accountId: string,
  mode: ComposeMode,
  written: string,
  images: ReadonlySet<string>,
  options: { below: string; keepFrom?: string },
  deps: PageDeps,
): Promise<DraftBody> {
  const above = deps.draftText.normalize(written, images);
  const signed = await deps.signedBody(accountId, mode, above, { ...options, html: true });
  if (signed) return signed;
  const original = options.below.replace(/^\n+/, "");
  const bodyHtml = original ? `${above}<p></p>${plainEditorHtml(original)}` : above;
  return { bodyHtml, body: deps.draftText.plain(bodyHtml) };
}

/** The draft's text with only the one passage changed. A plain draft stays plain unless formatting went into it. */
function changedPassage(previous: SavedDraft, changes: DraftChanges, hideLinks: boolean, deps: PageDeps): DraftBody {
  const { find, replace } = changes.passage!;
  const source = previous.bodyHtml ?? plainEditorHtml(previous.body);
  const next = replaceInHtml(source, find, replace, hideLinks, changes.literal);
  const text = previous.bodyHtml === undefined ? plainTextOf(next) : null;
  if (text !== null) return { body: text, bodyHtml: undefined };
  const bodyHtml = deps.draftText.normalize(next, imageSources(source));
  return { bodyHtml, body: deps.draftText.plain(bodyHtml) };
}

/** The draft's text after `draft edit`, or nothing when the text is not changed. */
async function editedBody(previous: SavedDraft, changes: DraftChanges, hideLinks: boolean, deps: PageDeps): Promise<DraftBody | undefined> {
  if (changes.passage) return changedPassage(previous, changes, hideLinks, deps);
  if (changes.body === undefined) return undefined;
  // What the agent read with placeholders comes back with them, numbered as `draft show` numbers them.
  const shown = previous.bodyHtml === undefined ? previous.body : htmlToMarkup(previous.bodyHtml);
  const written = restoreHidden(changes.body, maskDraft(shown, hideLinks).hidden, hideLinks);
  // A plain-text forward carries the original inside its body, so what was written replaces only what is above it.
  const below = forwardedBelow(previous);
  const html = changes.literal ? null : formattedHtml(written);
  // A signature the draft held stays under the new text.
  if (html !== null) return htmlBody(previous.accountId, previous.mode, html, imageSources(previous.bodyHtml ?? ""), { below, keepFrom: previous.body }, deps);
  const signed = await deps.signedBody(previous.accountId, previous.mode, written, { below, keepFrom: previous.body });
  return signed ?? { body: below ? `${written}\n\n${below}` : written, bodyHtml: undefined };
}

function changedDraft(previous: SavedDraft, changes: DraftChanges, body: DraftBody | undefined): SavedDraft {
  return {
    ...previous,
    savedAt: new Date(Math.max(Date.now(), (Date.parse(previous.savedAt) || 0) + 1)).toISOString(),
    ...(changes.to ? { to: changes.to } : {}),
    ...(changes.cc ? { cc: changes.cc } : {}),
    ...(changes.bcc ? { bcc: changes.bcc } : {}),
    pendingText: {
      to: changes.to ? "" : previous.pendingText.to,
      cc: changes.cc ? "" : previous.pendingText.cc,
      bcc: changes.bcc ? "" : previous.pendingText.bcc,
    },
    ...(changes.subject !== undefined ? { subject: changes.subject } : {}),
    ...body,
    ...(changes.attachments && changes.attachments.length > 0 ? { attachments: [...(previous.attachments ?? []), ...changes.attachments] } : {}),
  };
}

async function draft(request: Extract<PageRequest, { kind: "draft" }>, deps: PageDeps): Promise<PageResult> {
  if (request.op === "import") {
    const message = request.message;
    const files = await Promise.all(message.attachments.map((file) => deps.attachmentContent(message.id, file.id)));
    const existing = (await deps.drafts.list()).find((draft) => draft.serverMessageId === message.id);
    if (existing) return { outcome: "nothing", count: 0, draft: draftInfo(existing) };
    const seed = seedFromServerDraft(message, files);
    const imported: SavedDraft = {
      id: deps.drafts.newId(), savedAt: new Date().toISOString(), mode: seed.mode, accountId: seed.accountId,
      to: seed.to, cc: seed.cc, bcc: seed.bcc ?? [], subject: seed.subject, body: seed.body,
      pendingText: { to: "", cc: "", bcc: "" }, attachments: seed.attachments, serverMessageId: message.id,
    };
    await deps.drafts.save(imported, null);
    return { outcome: "applied", count: 1, draft: draftInfo(imported) };
  }
  const ref = newUndoRef("draft");
  if (request.op === "create") {
    const created = await draftFromCompose(request.compose, deps);
    await deps.drafts.save(created);
    const context = draftCarriesCode(created) ? undefined : created.subject || "(no subject)";
    recordAction("drafts", "Wrote a draft via CLI", "", { context, ref, accountId: created.accountId });
    undoStack.push({ ref, label: "Wrote a draft", context, run: () => {
      void deps.drafts.remove(created.id, created.savedAt).catch((error) => reportError("undo", "Could not undo writing a draft", error));
    } });
    return { outcome: "applied", count: 1, ref, draft: draftInfo(created) };
  }
  if (request.op === "restore") {
    const restored = await restoreDraftVersion(deps.drafts, request.id, request.versionId, { expected: request.expected, via: VIA });
    return { outcome: "applied", count: 1, ref: restored.ref, draft: draftInfo(restored.draft) };
  }
  const previous = (await deps.drafts.list()).find((candidate) => candidate.id === request.id);
  if (previous?.savedAt !== request.expected) throw new Error("The draft changed meanwhile. Run minimail draft list again.");
  if (request.op === "delete") {
    await deps.drafts.remove(previous.id, request.expected);
    if (previous.serverMessageId) {
      try {
        await deps.drafts.trashServer(previous.serverMessageId);
      } catch (error) {
        await deps.drafts.save(previous, null);
        throw error;
      }
    }
    const context = draftCarriesCode(previous) ? undefined : previous.subject || "(no subject)";
    recordAction("drafts", "Deleted a draft via CLI", "", { context, ref, accountId: previous.accountId });
    undoStack.push({ ref, label: "Deleted a draft", context, run: () => {
      void deps.drafts.save({ ...previous, serverMessageId: undefined }, null).catch((error) => reportError("undo", "Could not restore the draft", error));
    } });
    return { outcome: "applied", count: 1, ref, draft: draftInfo(previous) };
  }
  const next = changedDraft(previous, request.changes, await editedBody(previous, request.changes, request.hideLinks, deps));
  if (request.check) return NOTHING;
  await deps.drafts.save(next, request.expected, "cli");
  const context = draftCarriesCode(next) ? undefined : next.subject || "(no subject)";
  recordAction("drafts", "Changed a draft via CLI", "", { context, ref, accountId: next.accountId });
  undoStack.push({ ref, label: "Changed a draft", context, run: () => {
    void deps.drafts.save(previous, next.savedAt).catch((error) => reportError("undo", "Could not restore the previous draft", error));
  } });
  return { outcome: "applied", count: 1, ref, draft: draftInfo(next) };
}

/**
 * Does what the main process asked for the CLI, the way a click would: through the page's own
 * functions, so the Log gets a row "via CLI" and the undo stack gets an entry. Resolves with how it
 * ended; throws when it could not be done at all (the main process records and reports that).
 */
export async function handlePageRequest(request: PageRequest, deps: PageDeps): Promise<PageResult> {
  switch (request.kind) {
    case "mail": {
      const { batch, count, ref } = deps.perform(request.action, request.rows.map((row) => row.id), request.rows, { via: request.extension ? `extension ${request.extension}` : VIA });
      if (count === 0) return NOTHING;
      return { outcome: await deps.settle(batch, request.settleMs ?? SETTLE_MS), count, ref };
    }
    case "category": {
      const changed = request.threads.filter((thread) => thread.before !== request.categoryId);
      if (changed.length === 0) return NOTHING;
      const known = new Map(request.threads.map((thread) => [thread.key, thread.before] as const));
      const ref = await deps.assignCategory(
        request.threads.map((thread) => thread.key),
        request.categoryId,
        { known, via: "cli" },
      );
      return ref ? { outcome: "applied", count: changed.length, ref } : { outcome: "failed", count: 0 };
    }
    case "category-definitions": {
      const { before, after, deleted } = request;
      await deps.saveCategories(after, { expected: before, ...(deleted ? { orphans: "none" } : {}) });
      if (deleted) {
        recordAction("categories", "Deleted a category via CLI", "", { context: deleted });
        return { outcome: "applied", count: 1 };
      }
      const ref = newUndoRef("categories");
      recordAction("categories", "Changed category definitions via CLI", "", { ref });
      undoStack.push({
        ref,
        label: "Changed category definitions",
        run: () => {
          const removesCategory = after.some(({ id }) => !before.some((category) => category.id === id));
          void deps.saveCategories(before, { expected: after, ...(removesCategory ? { orphans: "none" } : {}) })
            .catch((error) => reportError("undo", "Could not restore category definitions", error));
        },
      });
      return { outcome: "applied", count: 1, ref };
    }
    case "list": {
      if (request.list === "block") return block(request, deps);
      if (request.list === "mute") return mute(request, deps);
      const { applied, ref } = setPriority(request.entry as PriorityKind, request.values, request.on, { via: VIA });
      return applied === 0 ? NOTHING : { outcome: "applied", count: applied, ref };
    }
    case "settings":
      return applySettings(request, deps);
    case "snooze":
      return snooze(request);
    case "merge":
      return merge(request, deps);
    case "split":
      return split(request, deps);
    case "draft":
      try {
        return await draft(request, deps);
      } catch (error) {
        // expected: the caller asked for something that cannot be written; it is told why, and nothing was saved.
        if (error instanceof DraftRefusal) return { outcome: "nothing", count: 0, refused: error.message };
        throw error;
      }
    case "draft-body":
      return { outcome: "applied", count: 0, draftBody: prepareRichBody(request.html, request.quoted) };
    case "confirm":
      return { outcome: "applied", count: 0, decision: await deps.ask(request.card, request.askId) };
    case "withdraw":
      deps.withdraw(request.askId, request.reason);
      return NOTHING;
    case "unsubscribe": {
      const outcome = await deps.unsubscribe(request.rows);
      if (outcome.done > 0) {
        recordInfo("unsubscribe", `Unsubscribed from ${outcome.done === 1 ? "a list" : `${outcome.done} lists`} via ${VIA}`, "", { context: request.rows.map((row) => row.from.email).join(", ") });
      }
      return { outcome: outcome.done > 0 ? "applied" : "nothing", count: outcome.done, unsubscribe: outcome };
    }
    case "undo": {
      const undone = undoStack.undo(request.ref);
      return undone ? { outcome: "applied", count: 1 } : NOTHING;
    }
  }
}
