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

/**
 * "Search with AI": opens the app with a prompt asking it to search for the person's typed query through the CLI
 * and show the matching conversations in MiniMail via `minimail view`. Shares the last-used app with Mention.
 */
export async function mentionSearch(query: string, app: MentionApp): Promise<void> {
  const trimmed = query.trim();
  if (!trimmed) return;
  try {
    await api.mention.search(app.id, trimmed);
  } catch (error) {
    toast.error(`Could not open ${mentionAppLabel(app.id)}`, { description: error instanceof Error ? error.message : String(error) });
    return;
  }
  savePref("mentionApp", app.id);
  recordAction("mention", `Searched mail with ${app.label}`, "", { context: trimmed });
}

/** Opens the app with text highlighted in the composer quoted in its prompt. Shares the last-used app with Mention. */
export async function mentionQuote(text: string, app: MentionApp, draftId?: string): Promise<void> {
  if (!text.trim()) return;
  try {
    await api.mention.quote(app.id, text, draftId);
  } catch (error) {
    toast.error(`Could not open ${mentionAppLabel(app.id)}`, { description: error instanceof Error ? error.message : String(error) });
    return;
  }
  savePref("mentionApp", app.id);
  // The text is mail, so the Log says that a quote was made and not what it held.
  recordAction("mention", `Quoted text in ${app.label}`);
}
