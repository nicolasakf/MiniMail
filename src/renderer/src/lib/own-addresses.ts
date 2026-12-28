import { useSyncExternalStore } from "react";

import { trustKey } from "@shared/trust";

/** The addresses of the user's accounts, for parts that are not handed the accounts, such as a message's body. */
let current: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

export function publishOwnAddresses(addresses: readonly string[]): void {
  current = new Set(addresses.map(trustKey));
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useOwnAddresses(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, () => current);
}
