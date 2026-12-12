import { useCallback, useEffect, useSyncExternalStore } from "react";

import { cliCommandAllowed, type CliSettings, type CliState } from "@shared/cli";

import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/**
 * The CLI's state, shared by the CLI page in Settings and the last step of the setup guide, so a
 * choice made in one shows in the other. A change shows at once and is saved in the background; if
 * saving fails the earlier state comes back and a toast says why.
 */
let current: CliState | null = null;
let loading = false;
const listeners = new Set<() => void>();

function publish(next: CliState | null): void {
  current = next;
  listeners.forEach((listener) => listener());
}

function load(): void {
  if (current || loading) return;
  loading = true;
  api.cli
    .get()
    .then((loaded) => {
      if (!current) publish(loaded);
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

/** Changes run one after another, each from what the one before left. */
let queue: Promise<void> = Promise.resolve();

function update(change: (settings: CliSettings) => CliSettings): Promise<void> {
  queue = queue.then(async () => {
    if (!current) return;
    // The main process also changes these settings (an "Always allow" on a card adds an address), so the change
    // starts from what is saved now, never from this page's older copy, which would put those answers back.
    const saved = await api.cli.get().catch(() => null); // expected: recorded by the main process
    const before = saved ?? current;
    if (saved) publish(saved);
    const next = change(before.settings);
    publish({ ...before, settings: next });
    try {
      publish(await api.cli.set(next));
    } catch (error) {
      publish(before);
      toast.error(error instanceof Error ? error.message : String(error));
    }
  });
  return queue;
}

/** Reads the saved state again, so a change made from a card in the meantime shows. */
function refresh(): void {
  api.cli
    .get()
    .then(publish)
    .catch(() => undefined); // expected: recorded by the main process
}

export function useCli() {
  const state = useSyncExternalStore(subscribe, () => current);
  useEffect(load, []);
  useEffect(() => {
    // Answers given on a card change the lists below while the page is open; coming back to it shows them.
    window.addEventListener("focus", refresh);
    refresh();
    return () => window.removeEventListener("focus", refresh);
  }, []);
  const change = useCallback(update, []);
  return { state, update: change };
}

/**
 * Whether the CLI is on and `command` is not turned off: null until the state is known. It reads the state the CLI page
 * shares and asks for it once, so a button in every conversation does not ask again each time it appears.
 */
export function useCliCommandAllowed(command: string): boolean | null {
  const allowed = useSyncExternalStore(subscribe, () => (current === null ? null : cliCommandAllowed(current.settings, command)));
  useEffect(load, []);
  return allowed;
}
