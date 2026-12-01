import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MAIL_WINDOW } from "@shared/mail-window";
import { refreshSummary } from "@shared/list-changes";
import type { AccountError, ListChange, MailFolder, MessageSummary } from "@shared/types";

import { api } from "@/lib/api";
import { recordInfo } from "@/lib/events";
import type { MailActions } from "@/lib/mail-actions";
import { keepUnchanged } from "@/lib/merge";
import { mapRows } from "@/lib/stored-rows";
import { useOlderMail, usePreviewFill } from "@/hooks/use-older-mail";

/** Every folder received mail can be in: the same tabs the rail offers. */
export const DASHBOARD_FOLDERS: readonly MailFolder[] = ["inbox", "archive", "spam", "trash"];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const NO_ROWS: MessageSummary[] = [];
const NO_FOLDERS: readonly MailFolder[] = [];

/** The lists' rows plus the stored ones no list holds; a listed row wins. */
function withStored(listed: MessageSummary[], stored: MessageSummary[]): MessageSummary[] {
  if (stored.length === 0) return listed;
  const held = new Set(listed.map((row) => row.id));
  return [...listed, ...stored.filter((row) => !held.has(row.id))];
}

/**
 * The mail the Dashboard counts: every message of Inbox, Archive, Spam and Trash of every account:
 * the lists' window (`MAIL_WINDOW`) from the servers and all the older mail stored here. Loads only
 * while `active`. The windows are painted from the copy on disk, then the servers' answer, and reloaded
 * quietly whenever the main process reports changed mail. The older mail is read once (and again on the
 * refresh button or `reread`) and released when the Dashboard is left.
 */
export function useDashboardMail(
  accountCount: number,
  active: boolean,
  actions: MailActions,
  actionVersion: number,
  /** The address shown for an account in the Log line of a refresh. */
  labelOf: (accountId: string) => string,
) {
  const label = useRef(labelOf);
  label.current = labelOf;
  const [listed, setListed] = useState<MessageSummary[]>(NO_ROWS);
  const [loading, setLoading] = useState(true);
  /** The servers have not answered yet; what is on screen is the copy saved on disk. */
  const [syncing, setSyncing] = useState(false);
  const [errors, setErrors] = useState<AccountError[]>([]);
  const ticket = useRef(0);
  const snapshot = useRef(0);
  const stored = useOlderMail(active ? DASHBOARD_FOLDERS : NO_FOLDERS, "all", accountCount, { everything: true });
  const { follow, reread } = stored;

  const load = useCallback(
    /** `refreshed` is the refresh button: it also leaves one line in the Log about what changed. */
    async (silent: boolean, refreshed = false) => {
      const current = ++ticket.current;
      const started = performance.now();
      const stale = () => current !== ticket.current;
      if (accountCount === 0) {
        setListed(NO_ROWS);
        setErrors([]);
        setLoading(false);
        setSyncing(false);
        return;
      }
      if (refreshed) reread();
      if (!silent) {
        setLoading(true);
        setSyncing(true);
        // The disk copy answers at once; it is replaced by the live answer below.
        void Promise.all(
          DASHBOARD_FOLDERS.map((folder) =>
            api.mail.list({ folder, limit: MAIL_WINDOW, cacheOnly: true }).catch(() => null), // expected: recorded by the main process
          ),
        ).then((results) => {
          if (stale()) return;
          const rows = results.flatMap((result) => result?.messages ?? []);
          if (rows.length === 0) return;
          setListed((onScreen) => (onScreen.length === 0 ? rows : onScreen));
          setLoading(false);
        });
      }

      const byFolder = new Map<MailFolder, MessageSummary[]>();
      const failures: AccountError[] = [];
      const successful = new Set<MailFolder>();
      const changed: ListChange[] = [];
      await Promise.all(
        DASHBOARD_FOLDERS.map(async (folder) => {
          try {
            const result = await api.mail.list({ folder, limit: MAIL_WINDOW, changes: refreshed });
            byFolder.set(folder, result.messages);
            changed.push(...(result.changes ?? []));
            failures.push(...result.errors);
            if (result.errors.length === 0) successful.add(folder);
          } catch (error) {
            // expected: the failed request was recorded by the main process; this feeds the banner.
            failures.push({ accountId: "", message: errorText(error) });
          }
        }),
      );
      if (stale()) return;
      if (refreshed) {
        const { title, context } = refreshSummary(changed, failures, (id) => label.current(id));
        recordInfo("refresh", title, "", { context });
      }
      if (successful.size === DASHBOARD_FOLDERS.length) snapshot.current = started;
      // A folder that failed outright keeps what is on screen rather than emptying the charts.
      setListed((onScreen) =>
        keepUnchanged(
          // In the folders' own order, whichever answered first, so an unchanged answer compares equal.
          DASHBOARD_FOLDERS.flatMap((folder) => byFolder.get(folder) ?? onScreen.filter((m) => m.folder === folder)),
          onScreen,
        ),
      );
      const seen = new Set<string>();
      setErrors(
        failures.filter((failure) => {
          const key = `${failure.accountId}|${failure.message}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        }),
      );
      setLoading(false);
      setSyncing(false);
    },
    [accountCount, actions, reread],
  );
  useEffect(() => {
    if (active) void load(false);
  }, [active, load]);

  useEffect(() => {
    if (!active) return undefined;
    return api.mail.onChanged(() => void load(true));
  }, [active, load]);

  // Leaving releases what was read: every later command would otherwise work through all of it.
  useEffect(() => {
    if (active) return;
    ticket.current += 1;
    setListed(NO_ROWS);
    setLoading(true);
    setSyncing(false);
  }, [active]);

  useEffect(() => follow(listed), [follow, listed, stored.rows]);

  const messages = useMemo(() => withStored(listed, stored.rows), [listed, stored.rows]);
  const projected = useMemo(
    () => actions.project(messages, new Set(DASHBOARD_FOLDERS), undefined, () => snapshot.current),
    [actions, actionVersion, messages],
  );
  const fillPreviews = usePreviewFill((rows) => {
    const filled = new Map(rows.map((row) => [row.id, row]));
    const patch = (held: MessageSummary[]) =>
      mapRows(held, (row) => {
        const found = filled.get(row.id);
        return found && row.partial && !found.partial ? { ...row, snippet: found.snippet, partial: false } : row;
      });
    setListed(patch);
    stored.revise(patch);
  });
  return {
    messages: projected,
    loading,
    syncing,
    errors,
    reload: load,
    fillPreviews,
    /** Nothing whole to show yet: the stored mail or the first lists are still being read. */
    waiting: accountCount > 0 && (!stored.read || (loading && listed.length === 0)),
    reread,
    revise: stored.revise,
    apply: stored.apply,
  };
}

export type DashboardMail = ReturnType<typeof useDashboardMail>;
