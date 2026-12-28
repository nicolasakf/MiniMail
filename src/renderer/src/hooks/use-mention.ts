import { useEffect, useSyncExternalStore } from "react";

import { MENTION_APP_CHOICES, type MentionApp } from "@shared/mention";

import { useCliCommandAllowed } from "@/hooks/use-cli";
import { api } from "@/lib/api";
import { savedPref, subscribePref } from "@/lib/saved-prefs";

/** The coding agents installed on this computer, shared by every button. `null` until they were looked for. */
let installed: MentionApp[] | null = null;
let loading = false;
const listeners = new Set<() => void>();

function load(): void {
  if (loading) return;
  loading = true;
  api.mention
    .apps()
    .then((found) => {
      if (JSON.stringify(found) === JSON.stringify(installed)) return;
      installed = found;
      listeners.forEach((listener) => listener());
    })
    .catch(() => undefined) // expected: recorded by the main process
    .finally(() => {
      loading = false;
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const subscribeLast = (listener: () => void) => subscribePref("mentionApp", listener);

export interface MentionState {
  /** The installed apps, in a fixed order. */
  apps: readonly MentionApp[];
  /** What the button shows: the app used last, else the first installed; null when there is none. */
  face: MentionApp | null;
  /** Everything needed is there: the CLI is on (the agent reads the conversation through it) and an app is installed. */
  ready: boolean;
  /** Why it cannot be used, when that is known. */
  note?: string;
}

/** The state of "Mention to AI" (or "Search with AI"), the same in every place it is offered. */
export function useMention(command: "thread" | "search" = "thread"): MentionState {
  const apps = useSyncExternalStore(subscribe, () => installed);
  const last = useSyncExternalStore(subscribeLast, () => savedPref("mentionApp"));
  const cli = useCliCommandAllowed(command);
  useEffect(() => {
    load();
    // An app installed while MiniMail is open shows when the window is next in front.
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, []);

  const list = apps ?? [];
  const face = list.find((app) => app.id === last) ?? list[0] ?? null;
  const ready = cli === true && face !== null;
  let note: string | undefined;
  if (cli === false) {
    note =
      command === "search"
        ? "Turn on the CLI in Settings so the agent can search your mail."
        : "Turn on the CLI in Settings so the agent can read the conversation.";
  } else if (apps !== null && apps.length === 0) note = `Install ${MENTION_APP_CHOICES} to use this.`;
  return { apps: list, face, ready, ...(note ? { note } : {}) };
}
