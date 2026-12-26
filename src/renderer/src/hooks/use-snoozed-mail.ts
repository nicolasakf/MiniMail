import { useEffect, useMemo, useState } from "react";

import { snoozeKey } from "@shared/snooze";
import type { Thread } from "@shared/threads";
import type { MailFolder, MessageSummary } from "@shared/types";

import { api } from "@/lib/api";
import type { MailActions } from "@/lib/mail-actions";
import { useSnoozes } from "@/lib/snooze";
import { snoozedThreads } from "@/lib/snooze-list";

/** Several changes at once (a batch of commands, a burst of mail) are one read. */
const PAUSE_MS = 200;
const FOLDERS: ReadonlySet<MailFolder> = new Set(["inbox", "archive", "sent"]);
const NO_THREADS: Thread[] = [];

/**
 * The snoozed conversations, read from the stored mail: the lists may not hold them (sent mail, a folder that is not shown,
 * mail older than what was read). Read again when one is snoozed, when mail arrives and after a command; commands
 * still on their way are applied to them, as in the lists. Nothing is read while none is snoozed.
 */
export function useSnoozedThreads(actions: MailActions, actionVersion: number, scope: string): Thread[] {
  const snoozes = useSnoozes();
  const key = [...snoozes.keys()].sort().join("\n");
  const [rows, setRows] = useState<MessageSummary[]>([]);
  const [mailVersion, setMailVersion] = useState(0);
  useEffect(() => api.mail.onChanged(() => setMailVersion((version) => version + 1)), []);
  useEffect(() => {
    if (key === "") {
      setRows((held) => (held.length === 0 ? held : []));
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.snooze
        .rows()
        .then((found) => {
          if (!cancelled) setRows(found);
        })
        // expected: recorded by the main process; the rows held stay.
        .catch(() => undefined);
    }, PAUSE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [key, mailVersion, actionVersion]);

  return useMemo(() => {
    if (rows.length === 0 || snoozes.size === 0) return NO_THREADS;
    // The projection also brings messages of other conversations being moved right now.
    const shown = actions.project(rows, FOLDERS).filter((row) => (scope === "all" || row.accountId === scope) && snoozes.has(snoozeKey(row)));
    return snoozedThreads(shown);
    // actionVersion stands for what `actions` holds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actions, actionVersion, rows, scope, snoozes]);
}
