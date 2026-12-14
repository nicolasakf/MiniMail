import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { MAIL_WINDOW } from "@shared/mail-window";
import { refreshSummary } from "@shared/list-changes";
import type { Account, AccountError, ListChange, ListResult, MailFolder, MessageSummary } from "@shared/types";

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
 * the lists' window (`MAIL_WINDOW`) and all the older mail stored here. Start on first visit and
 * keep both across tab switches. While away, coalesce change signals into one quiet window refresh
 * on return. Only an explicit refresh or a change to history itself needs another full read.
 */
export function useDashboardMail(
  accounts: readonly Account[],
  active: boolean,
  actions: MailActions,
  actionVersion: number,
) {
  const accountKey = useMemo(
    () => accounts.length ? JSON.stringify(accounts.map(({ id }) => id).sort()) : "",
    [accounts],
  );
  const [openedFor, setOpenedFor] = useState("");
  const currentAccounts = useRef(accounts);
  currentAccounts.current = accounts;
  const [listed, setListed] = useState<MessageSummary[]>(NO_ROWS);
  const [loading, setLoading] = useState(true);
  /** The servers have not answered yet; what is on screen is the copy saved on disk. */
  const [syncing, setSyncing] = useState(false);
  const [errors, setErrors] = useState<AccountError[]>([]);
  const ticket = useRef(0);
  const snapshot = useRef(0);
  const dirty = useRef(false);

  // Never paint another account's rows, even for one frame or a same-size account swap.
  if (openedFor !== accountKey && (active || openedFor)) {
    setOpenedFor(active ? accountKey : "");
    setListed(NO_ROWS);
    setErrors([]);
    setLoading(true);
    setSyncing(false);
  }
  const stored = useOlderMail(openedFor ? DASHBOARD_FOLDERS : NO_FOLDERS, "all", accounts.length, {
    everythingFor: openedFor,
  });
  const { follow, reread, retryIfFailed } = stored;

  const load = useCallback(
    /** `refreshed` is the refresh button: it also leaves one line in the Log about what changed. */
    async (silent: boolean, refreshed = false) => {
      if (!openedFor) return;
      dirty.current = false;
      const current = ++ticket.current;
      const started = performance.now();
      const stale = () => current !== ticket.current;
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

      const byFolder = new Map<MailFolder, ListResult>();
      const failures: AccountError[] = [];
      const changed: ListChange[] = [];
      await Promise.all(
        DASHBOARD_FOLDERS.map(async (folder) => {
          try {
            const result = await api.mail.list({ folder, limit: MAIL_WINDOW, changes: refreshed });
            byFolder.set(folder, result);
            changed.push(...(result.changes ?? []));
            failures.push(...result.errors);
          } catch (error) {
            // expected: the failed request was recorded by the main process; this feeds the banner.
            failures.push({ accountId: "", message: errorText(error) });
          }
        }),
      );
      if (stale()) return;
      if (refreshed) {
        const { title, context } = refreshSummary(changed, failures, (id) =>
          currentAccounts.current.find((account) => account.id === id)?.email ?? id,
        );
        recordInfo("refresh", title, "", { context });
      }
      if (failures.length === 0) snapshot.current = started;
      else dirty.current = true;
      // A failed folder or account keeps its last good rows while the others update.
      setListed((onScreen) =>
        keepUnchanged(
          // In the folders' own order, whichever answered first, so an unchanged answer compares equal.
          DASHBOARD_FOLDERS.flatMap((folder) => {
            const result = byFolder.get(folder);
            if (!result) return onScreen.filter((row) => row.folder === folder);
            if (!result.errors.length) return result.messages;
            const failed = new Set(result.errors.map((error) => error.accountId));
            return result.messages.concat(onScreen.filter((row) => row.folder === folder && failed.has(row.accountId)));
          }),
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
    [openedFor, reread],
  );
  useEffect(() => {
    snapshot.current = 0;
    dirty.current = false;
    void load(false);
    return () => { ticket.current += 1; };
  }, [load]);

  const changed = useCallback(() => {
    if (!openedFor) return;
    if (active) void load(true);
    else dirty.current = true;
  }, [active, openedFor, load]);
  useEffect(() => openedFor ? api.mail.onChanged(changed) : undefined, [openedFor, changed]);

  useEffect(() => {
    if (!active || !openedFor) return;
    if (dirty.current) void load(true);
    retryIfFailed();
  }, [active, openedFor, load, retryIfFailed]);

  useEffect(() => follow(listed), [follow, listed, stored.rows, openedFor]);

  const project = useCallback(
    () => actions.project(
      withStored(listed, stored.rows),
      new Set(DASHBOARD_FOLDERS),
      new Set(accounts.map((account) => account.id)),
      () => snapshot.current,
    ),
    [accounts, actions, actionVersion, listed, stored.rows],
  );
  // A preview, correction or category edit in another view can affect either copy.
  const revise = useCallback((change: (rows: MessageSummary[]) => MessageSummary[]) => {
    if (!openedFor) return;
    setListed(change);
    stored.revise(change);
  }, [openedFor, stored.revise]);
  const fillPreviews = usePreviewFill((rows) => {
    const filled = new Map(rows.map((row) => [row.id, row]));
    const patch = (held: MessageSummary[]) =>
      mapRows(held, (row) => {
        const found = filled.get(row.id);
        return found && row.partial && !found.partial ? { ...row, snippet: found.snippet, partial: false } : row;
      });
    revise(patch);
  });
  const refreshHistory = useCallback(() => {
    if (!openedFor) return;
    reread();
    changed();
  }, [openedFor, reread, changed]);
  return {
    project,
    changed,
    loading,
    syncing: active && syncing,
    errors,
    reload: load,
    fillPreviews,
    /** Nothing whole to show yet: the stored mail or the first lists are still being read. */
    waiting: accounts.length > 0 && (!stored.read || (loading && listed.length === 0)),
    reread: refreshHistory,
    revise,
    apply: stored.apply,
  };
}

export type DashboardMail = ReturnType<typeof useDashboardMail>;
