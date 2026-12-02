import { useEffect, useRef, useState } from "react";

import type { Account } from "@shared/types";

import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/**
 * Says, after an account is added, that its older mail is still downloading. It waits for the setup
 * guide or Settings to close, since a toast cannot be clicked over a dialog, and stays until closed.
 */
export function useHistoryNotice(accounts: readonly Account[], loaded: boolean, dialogOpen: boolean): void {
  /** The accounts already seen; null until the first load, whose accounts are not new. */
  const seen = useRef<Set<string> | null>(null);
  const [owed, setOwed] = useState(false);

  useEffect(() => {
    if (!loaded) return;
    const before = seen.current;
    seen.current = new Set(accounts.map((account) => account.id));
    if (before && accounts.some((account) => !before.has(account.id))) setOwed(true);
  }, [accounts, loaded]);

  useEffect(() => {
    if (!owed || dialogOpen) return;
    setOwed(false);
    // Only when older mail is downloading: with the switch off there is nothing to wait for.
    api.offline
      .settings()
      .then((settings) => {
        if (!settings.downloadOlder) return;
        toast("Downloading your mail history", {
          id: "history-notice",
          description:
            "This runs in the background and can take a while. Until it finishes, some older mail may be missing. You can use MiniMail meanwhile.",
          duration: Infinity,
          action: { label: "OK", onClick: () => undefined },
        });
      })
      .catch(() => undefined); // expected: recorded by the main process
  }, [owed, dialogOpen]);
}
