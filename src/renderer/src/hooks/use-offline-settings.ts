import { useCallback, useEffect, useSyncExternalStore } from "react";

import type { OfflineSettings } from "@shared/offline";

import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/**
 * The offline settings (what is kept on this computer, and whether older mail is downloaded), shared by every part
 * of the window that shows them: the Advanced page, the setup guide and the sort card. The whole object is replaced
 * on each change, so one copy is what keeps a change from one place from being undone by another. Saved the moment
 * a choice changes; if saving fails the stored value comes back and a toast says why.
 */
let current: OfflineSettings | null = null;
let loading = false;
const listeners = new Set<() => void>();

function publish(next: OfflineSettings | null): void {
  current = next;
  listeners.forEach((listener) => listener());
}

function load(): void {
  if (current || loading) return;
  loading = true;
  api.offline
    .settings()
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

async function update(change: (current: OfflineSettings) => OfflineSettings): Promise<void> {
  const before = current;
  if (!before) return;
  const next = change(before);
  publish(next);
  try {
    const saved = await api.offline.setSettings(next);
    if (current === next) publish(saved);
  } catch (error) {
    if (current === next) publish(before);
    toast.error(error instanceof Error ? error.message : String(error));
  }
}

export function useOfflineSettings() {
  const settings = useSyncExternalStore(subscribe, () => current);
  useEffect(load, []);
  const change = useCallback(update, []);
  return { settings, update: change };
}
