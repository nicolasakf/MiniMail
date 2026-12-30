import { useCallback, useEffect, useState } from "react";

import type { DefaultMailState } from "@shared/mailto";

import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/** How often the answer is read again while macOS may still be asking the person to confirm, and for how long. */
const CHECK_MS = 1_500;
const CHECKS = 40;

/**
 * Whether MiniMail is the default mail app, and changing it. macOS says nothing when it changes, so it is
 * read again when the window comes back to the front, and for a minute after asking.
 */
export function useDefaultMail() {
  const [state, setState] = useState<DefaultMailState | null>(null);
  /** What was last asked for, until the state says so too. */
  const [wanted, setWanted] = useState<boolean | null>(null);

  const read = useCallback(() => {
    api.defaultMail.get().then(setState, () => undefined /* expected: recorded by the main process */);
  }, []);

  useEffect(() => {
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [read]);

  const waiting = wanted !== null && state !== null && state.isDefault !== wanted;
  useEffect(() => {
    if (!waiting) return;
    let checks = 0;
    const timer = window.setInterval(() => {
      read();
      if (++checks >= CHECKS) window.clearInterval(timer);
    }, CHECK_MS);
    return () => window.clearInterval(timer);
  }, [waiting, read]);

  const change = useCallback((isDefault: boolean) => {
    api.defaultMail.set(isDefault).then(
      (next) => {
        setState(next);
        setWanted(isDefault);
      },
      (error) => toast.error(error instanceof Error ? error.message : String(error)),
    );
  }, []);

  return { state, waiting, change };
}
