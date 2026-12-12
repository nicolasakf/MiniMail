import { mentionAppLabel, type MentionApp } from "@shared/mention";
import type { Thread } from "@shared/threads";

import { api } from "@/lib/api";
import { recordAction } from "@/lib/events";
import { savePref } from "@/lib/saved-prefs";
import { toast } from "@/lib/toast";

const subjectsOf = (threads: readonly Thread[]): string => threads.map((thread) => thread.latest.subject.trim() || "(no subject)").join(" · ");

/**
 * "Mention to AI": opens the app with these conversations named in its prompt (the person adds what they want and sends it).
 * The app that opened becomes the one the button offers first. Nothing in the mail changes, so there is nothing to undo.
 */
export async function mentionThreads(threads: readonly Thread[], app: MentionApp): Promise<void> {
  const ids = [...new Set(threads.map((thread) => thread.latest.id))];
  if (ids.length === 0) return;
  try {
    await api.mention.open(app.id, ids);
  } catch (error) {
    toast.error(`Could not open ${mentionAppLabel(app.id)}`, { description: error instanceof Error ? error.message : String(error) });
    return;
  }
  savePref("mentionApp", app.id);
  recordAction("mention", `Mentioned ${ids.length === 1 ? "a conversation" : `${ids.length} conversations`} in ${app.label}`, "", { context: subjectsOf(threads) });
}
