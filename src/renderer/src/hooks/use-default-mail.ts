import { useCallback, useEffect, useState } from "react";

import type { DefaultMailState } from "@shared/mailto";

import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/** How often the answer is read again while macOS may still be asking the person to confirm, and for how long. */
const CHECK_MS = 1_500;
const CHECKS = 40;

/**
 * Whether MiniMail is the default mail app, and asking for it. macOS says nothing when it changes, so it is
 * read again when the window comes back to the front, and for a minute after asking.
 */
export function useDefaultMail() {
  const [state, setState] = useState<DefaultMailState | null>(null);
  /** Asked, and not the default yet. */
  const [asked, setAsked] = useState(false);

  const read = useCallback(() => {
    api.defaultMail.get().then(setState, () => undefined /* expected: recorded by the main process */);
  }, []);

  useEffect(() => {
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [read]);

  const waiting = asked && !state?.isDefault;
  useEffect(() => {
    if (!waiting) return;
    let checks = 0;
    const timer = window.setInterval(() => {
      read();
      if (++checks >= CHECKS) window.clearInterval(timer);
    }, CHECK_MS);
    return () => window.clearInterval(timer);
  }, [waiting, read]);

  const makeDefault = useCallback(() => {
    api.defaultMail.set().then(
      (next) => {
        setState(next);
        setAsked(true);
      },
      (error) => toast.error(error instanceof Error ? error.message : String(error)),
    );
  }, []);

  return { state, asked: waiting, makeDefault };
}
