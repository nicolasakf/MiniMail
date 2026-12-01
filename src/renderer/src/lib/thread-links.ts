import { withMutedThreads, type NotificationSettings } from "@shared/notifications";
import { isMerged, mergedTitle, mergeTarget, splitTitle, type ThreadLinkChange } from "@shared/thread-links";
import type { Thread } from "@shared/threads";

import { api } from "@/lib/api";
import { recordAction } from "@/lib/events";
import { hasPriorityMark, setPriority } from "@/lib/priority";
import { toast } from "@/lib/toast";
import { newUndoRef, undoStack } from "@/lib/undo-stack";

/** What merging and splitting need of the page. */
export interface LinkDeps {
  /** The notification settings (where muting lives), or null until they have loaded. */
  notifySettings: () => NotificationSettings | null;
  updateNotify: (change: (current: NotificationSettings) => NotificationSettings) => Promise<void>;
  /**
   * Called after every change, and after taking one back: the main process now gives the rows other thread
   * ids, so the stored mail held here is read again and the lists refresh.
   */
  changed: () => void;
}

/** `done` carries the Undo; `nothing` is when the conversations were one already (or none was merged). */
export type LinkOutcome = { status: "done"; ref: string; title: string; count: number } | { status: "nothing" };

const subjectsOf = (threads: readonly Thread[]): string => threads.map((thread) => thread.latest.subject.trim() || "(no subject)").join(" · ");

/** Puts the links as they were, newest change first. Reports a failure itself. */
function takeBack(changes: readonly ThreadLinkChange[], title: string, deps: LinkDeps): void {
  void (async () => {
    try {
      for (const change of [...changes].reverse()) await api.threads.revert(change);
    } catch (error) {
      toast.error(`Could not take back "${title}": ${error instanceof Error ? error.message : String(error)}`);
    }
    deps.changed();
  })();
}

/**
 * Shows these conversations as one: the one that started first stays, the others show under it. Nothing
 * on the server changes, so it can be taken back. A priority or mute mark on a conversation that joined goes
 * to the merged one (and a category chosen by hand, in the main process, when it has none). `via` says who
 * asked when it was not a click. Rejects with what the main process said when it refused.
 */
export async function mergeConversations(targets: readonly Thread[], deps: LinkDeps, options: { via?: string } = {}): Promise<LinkOutcome> {
  const main = mergeTarget(targets);
  const joining = targets.filter((thread) => thread.id !== main.id);
  const change = await api.threads.merge({
    accountId: main.accountId,
    main: main.latest.threadId,
    joining: joining.map((thread) => thread.latest.threadId),
  });
  if (!change) return { status: "nothing" };
  const by = options.via ? ` via ${options.via}` : "";
  const title = `${mergedTitle(targets.length)}${by}`;
  const context = subjectsOf(targets);
  const ref = newUndoRef("merge");
  recordAction("mail", title, "", { context, ref });
  // One ⌘Z takes back the merge and the marks it carried over.
  undoStack.group({ ref, label: title, context, run: () => takeBack([change], title, deps) }, () => {
    if (!hasPriorityMark("threads", main.id) && joining.some((thread) => hasPriorityMark("threads", thread.id))) {
      setPriority("threads", [main.id], true, options.via ? { via: options.via } : {});
    }
    const settings = deps.notifySettings();
    if (settings && !settings.mutedThreads.includes(main.id) && joining.some((thread) => settings.mutedThreads.includes(thread.id))) {
      void deps.updateNotify((current) => withMutedThreads(current, [main.id], true));
      const muteTitle = `Muted the merged conversation${by}`;
      const muteRef = newUndoRef("mute");
      recordAction("notifications", muteTitle, "", { context, ref: muteRef });
      undoStack.push({ ref: muteRef, label: muteTitle, context, run: () => void deps.updateNotify((current) => withMutedThreads(current, [main.id], false)) });
    }
  });
  deps.changed();
  return { status: "done", ref, title: mergedTitle(targets.length), count: targets.length };
}

/**
 * Takes merged conversations apart again: everything each is made of, or, with `which`, only the conversations
 * named (the thread ids the server gave them). Conversations that are not merged are left alone. Rejects with
 * what the main process said when it refused, unless an earlier one of them was already split.
 */
export async function splitConversations(
  targets: readonly Thread[],
  which: readonly string[] | undefined,
  deps: LinkDeps,
  options: { via?: string } = {},
): Promise<LinkOutcome> {
  const merged = targets.filter(isMerged);
  const changes: ThreadLinkChange[] = [];
  try {
    for (const thread of merged) {
      const change = await api.threads.split({ accountId: thread.accountId, main: thread.latest.threadId, ...(which ? { which: [...which] } : {}) });
      if (change) changes.push(change);
    }
  } catch (error) {
    // What was split before the failure still has its Undo.
    if (changes.length === 0) throw error;
    toast.error(`Could not split every conversation: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (changes.length === 0) return { status: "nothing" };
  const by = options.via ? ` via ${options.via}` : "";
  const title = `${splitTitle(changes.length)}${by}`;
  const context = subjectsOf(merged);
  const ref = newUndoRef("split");
  recordAction("mail", title, "", { context, ref });
  undoStack.push({ ref, label: title, context, run: () => takeBack(changes, title, deps) });
  deps.changed();
  return { status: "done", ref, title: splitTitle(changes.length), count: changes.length };
}
