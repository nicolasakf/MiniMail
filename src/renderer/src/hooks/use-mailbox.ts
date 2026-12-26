import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { toast } from "@/lib/toast";

import { FIRST_PAGE, MAIL_WINDOW } from "@shared/mail-window";
import { dropFolderDuplicates } from "@shared/dashboard";
import { refreshSummary } from "@shared/list-changes";
import { isEmptySearch, parseSearch, searchPredicate, type SearchLookups } from "@shared/search-query";
import { groupThreads, type Thread } from "@shared/threads";
import type {
  Account,
  AccountError,
  HistoryState,
  ListChange,
  MailAction,
  MailFolder,
  MessageSummary,
  SearchResponse,
  ShownFolder,
} from "@shared/types";

import { api } from "@/lib/api";
import { recordInfo } from "@/lib/events";
import { groupByAccount, keepUnchanged, mergeAccountRows, mergeErrors } from "@/lib/merge";
import { pageViews } from "@/lib/search-views";
import { mapRows } from "@/lib/stored-rows";
import { applyCategory } from "@/lib/optimistic";
import { ACTION_LABEL, MailActions, undoRef } from "@/lib/mail-actions";
import { endSnoozesMoved } from "@/lib/snooze";
import { newUndoRef, undoStack } from "@/lib/undo-stack";
import { useOlderMail, usePreviewFill } from "@/hooks/use-older-mail";

/** Every folder whose mail the Inbox list can show, in display order. */
export const SHOWN_FOLDERS: readonly ShownFolder[] = ["inbox", "archive", "trash", "spam"];

/** "all" means every account; otherwise an account id. */
export type AccountScope = "all" | string;

/** What came of a command on messages: its batch, how many it changed, and the `ref` of its Undo (when it has one). */
export interface ActResult {
  batch: number;
  count: number;
  ref?: string;
}

const UNDOABLE: Partial<Record<MailAction, string>> = {
  archive: "archived",
  trash: "moved to Trash",
  spam: "reported as spam",
};

const TAKEOVER_AFTER_MS = 15_000;
/** How long the search box rests before the stored mail is searched; the rows on screen filter at once. */
const SEARCH_PAUSE_MS = 120;
/** While older mail downloads, a search on screen is run again at most this often. */
const HISTORY_SEARCH_MS = 3_000;

/** What the last search of the stored mail found, and for which text and view. */
interface Found extends SearchResponse {
  key: string;
  where: string;
}

const NOTHING_FOUND: Found = { key: "", where: "", messages: [], related: [], capped: false };
const NO_ROWS: MessageSummary[] = [];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The lookups the search box's filters need: the given ones, plus `account:` answered from the accounts. */
export function searchLookupsFor(
  accounts: readonly Account[],
  given: Pick<SearchLookups, "categoryName" | "isPriority" | "isSnoozed"> = {},
): SearchLookups {
  return {
    ...given,
    inView: (name, message) => pageViews.has(name, `${message.accountId}:${message.threadId}`),
    accountNames: (accountId) => {
      const account = accounts.find((item) => item.id === accountId);
      return account ? `${account.alias ?? ""} ${account.email}` : "";
    },
  };
}

/**
 * Loads accounts and the messages for the current folder/account scope, keeps them
 * fresh, and exposes actions that update the list optimistically.
 */
export function useMailbox(
  shownFolders: readonly ShownFolder[] = ["inbox"],
  /** What the search box's `category:` and `is:priority` need; `account:` is answered from the accounts loaded here. */
  searchLookups: Pick<SearchLookups, "categoryName" | "isPriority" | "isSnoozed"> = {},
) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [accountsLoaded, setAccountsLoaded] = useState(false);
  const [scope, setScope] = useState<AccountScope>("all");
  const [folder, setFolder] = useState<MailFolder>("inbox");
  const [messages, setMessages] = useState<MessageSummary[]>([]);
  const [loading, setLoading] = useState(true);
  /** A list the person asked for is still waiting on the servers; whatever is on screen is the saved copy. */
  const [syncing, setSyncing] = useState(false);
  /** The accounts whose servers have not answered the list being synced yet (the rail spinner names them). */
  const [pendingAccounts, setPendingAccounts] = useState<ReadonlySet<string>>(() => new Set());
  const [errors, setErrors] = useState<AccountError[]>([]);
  const [query, setQuery] = useState("");
  const [actionVersion, redrawActions] = useState(0);
  const dashboardChanged = useRef<() => void>(() => undefined);
  const refreshAfterAction = useRef<() => void>(() => undefined);
  const [found, setFound] = useState<Found>(NOTHING_FOUND);
  /** Bumped when the stored mail changed, so a search on screen is run again. */
  const [searchTick, setSearchTick] = useState(0);
  /** Applies a change to every row the last search found. */
  const reviseFound = useCallback((change: (rows: MessageSummary[]) => MessageSummary[]) => {
    setFound((previous) => ({ ...previous, messages: change(previous.messages), related: change(previous.related) }));
  }, []);
  /** The older mail read as the list is scrolled (set once that is made, below). */
  const olderMail = useRef<ReturnType<typeof useOlderMail> | null>(null);
  /** The Dashboard's own copy of old mail takes the same changes (it sets these). */
  const reviseElsewhere = useRef<(change: (rows: MessageSummary[]) => MessageSummary[]) => void>(() => undefined);
  const applyElsewhere = useRef<(before: MessageSummary, after: MessageSummary | null) => void>(() => undefined);
  /** Applies a change to every row held that no folder list will bring again. */
  const reviseUnlisted = useCallback((change: (rows: MessageSummary[]) => MessageSummary[]) => {
    reviseFound(change);
    olderMail.current?.revise(change);
    reviseElsewhere.current(change);
  }, [reviseFound]);
  const [actions] = useState(() => new MailActions(
    api.mail.act,
    () => redrawActions((version) => version + 1),
    () => {
      refreshAfterAction.current();
      dashboardChanged.current();
      setSearchTick((tick) => tick + 1);
    },
    // Old mail is changed here at once: no list holds it to bring the change.
    (before, after) => {
      reviseFound((rows) => rows.flatMap((row) => (row.id !== before.id ? [row] : after ? [{ ...after, unlisted: true }] : [])));
      olderMail.current?.apply(before, after);
      applyElsewhere.current(before, after);
    },
  ));
  const ticket = useRef(0);
  const snapshots = useRef(new Map<string, number>());
  /** The Inbox list's folders besides the inbox; read at refresh time. */
  const extraRef = useRef<readonly MailFolder[]>([]);
  extraRef.current = shownFolders.filter((name) => name !== "inbox");
  const extraKey = [...extraRef.current].sort().join(",");
  const shownKey = [...shownFolders].sort().join(",");
  /** The folders the list on screen is made of: the Inbox adds the ones the user turned on. */
  const foldersOf = (current: MailFolder): MailFolder[] =>
    current === "inbox" ? ["inbox", ...extraRef.current] : [current];
  /** When the running refresh of the current view started (ms), or null when none is running. */
  const runningSince = useRef<number | null>(null);
  /** A background refresh asked for while another was running; it runs right after. */
  const rerun = useRef(false);

  const loadAccounts = useCallback(async (): Promise<Account[]> => {
    const list = await api.accounts.list();
    setAccounts(list);
    setAccountsLoaded(true);
    return list;
  }, []);

  useEffect(() => {
    loadAccounts().catch((error: unknown) => toast.error(errorText(error)));
  }, [loadAccounts]);

  // A removed account must not leave the view pointing at nothing.
  useEffect(() => {
    if (scope !== "all" && accountsLoaded && !accounts.some((account) => account.id === scope)) {
      setScope("all");
    }
  }, [accounts, accountsLoaded, scope]);

  const accountCount = accounts.length;
  // Read at refresh time so renaming an account does not restart the list; only adding or
  // removing one does (through accountCount).
  const accountIds = useRef<string[]>([]);
  accountIds.current = accounts.map((account) => account.id);
  const accountLabels = useRef(new Map<string, string>());
  accountLabels.current = new Map(accounts.map((account) => [account.id, account.email]));

  const refresh = useCallback(
    /**
     * `reload` is the refresh button: the rows on screen stay as they are until the servers answer
     * (no replay of the older copy on disk), and `loading` is on while it runs.
     * `paintCopy` is whether to start from the copy saved on disk; by default every refresh the
     * person asked for does, except the refresh button. `syncing` is on until the servers answer.
     */
    async (silent = false, reload = false, paintCopy = !silent && !reload): Promise<void> => {
      // A background refresh (poll, window focus, new classifications) does not interrupt one
      // that just started: it runs when that one ends. Otherwise the focus event that fires as
      // the window opens would throw away the first paint of the list. A refresh that has been
      // running a long time (a hung server) is taken over so updates never stall behind it.
      const running = runningSince.current;
      if (silent && running !== null && performance.now() - running < TAKEOVER_AFTER_MS) {
        rerun.current = true;
        return;
      }
      const current = ++ticket.current;
      rerun.current = false;
      if (accountCount === 0) {
        runningSince.current = null;
        setMessages([]);
        setErrors([]);
        setLoading(false);
        setSyncing(false);
        setPendingAccounts(new Set());
        return;
      }
      runningSince.current = performance.now();
      // The refresh button reads the old mail held again too.
      if (reload) olderMail.current?.reread();
      if (reload || (!silent && messagesRef.current.length === 0)) setLoading(true);

      const targets = scope === "all" ? [...accountIds.current] : [scope];
      const verification = actions.verification();
      const requestedAccounts = [...new Set([...targets, ...verification.keys()])]
        .filter((id) => accountIds.current.includes(id));
      if (!silent) {
        setSyncing(true);
        setPendingAccounts(new Set(requestedAccounts));
      }
      const started = performance.now();
      const live = new Map<string, MessageSummary[]>();
      const fromDisk = new Map<string, MessageSummary[]>();
      const answered = new Map<string, AccountError[]>();
      /** What the refresh button's lists changed, for its one line in the Log. */
      const changed: ListChange[] = [];
      const failed: AccountError[] = [];
      const stale = () => current !== ticket.current;
      const folders = foldersOf(folder);
      /** Puts what has arrived on screen; the same rows again redraw nothing. */
      const show = () =>
        setMessages((onScreen) => keepUnchanged(mergeAccountRows(targets, [live, fromDisk], onScreen), onScreen));
      const perf = (what: string) => {
        if (import.meta.env.DEV) {
          console.log(`[perf] list ${folder} ${what} (${Math.round(performance.now() - started)}ms)`);
        }
      };

      // A fresh view (first launch, folder or account switch) starts from the copy saved on disk,
      // so rows appear at once instead of after the slowest server answers.
      // It also tells which accounts have never listed this folder here (no copy yet).
      const diskCopy: Promise<ReadonlySet<string> | null> = !paintCopy
        ? Promise.resolve(null)
        : Promise.all(
            folders.map((name) =>
              api.mail.list({ folder: name, accountIds: targets, limit: MAIL_WINDOW, cacheOnly: true }),
            ),
          )
            .then((results) => {
              const rows = results.flatMap((result) => result.messages);
              // Only the primary folder says which accounts have never listed this view here.
              const withCopy = new Set(results[0].messages.map((message) => message.accountId));
              if (stale() || rows.length === 0) return withCopy;
              for (const [id, accountRows] of groupByAccount(rows)) {
                if (!live.has(id)) fromDisk.set(id, accountRows);
              }
              show();
              setLoading(false);
              perf(`painted ${rows.length} rows from disk copy`);
              return withCopy;
            })
            .catch(() => null); // expected: recorded by the main process

      // One request per account, shown as each answers: a slow server only delays its own rows.
      await Promise.all(
        requestedAccounts.map(async (accountId) => {
          try {
            // A folder never listed here shows its newest mail first, then the whole window,
            // instead of waiting for every preview in the window to download.
            const withCopy = await diskCopy;
            if (withCopy && !withCopy.has(accountId)) {
              const first = await api.mail
                .list({ folder: folders[0], accountIds: [accountId], limit: FIRST_PAGE })
                .catch(() => null); // expected: recorded by the main process
              if (stale()) return;
              if (first && first.messages.length > 0) {
                live.set(accountId, first.messages);
                show();
                setLoading(false);
                perf(`account first page of ${first.messages.length}`);
              }
            }
            // The same window the Dashboard and the copy on disk use; see MAIL_WINDOW.
            const names = [...new Set([...folders, ...(verification.get(accountId) ?? [])])];
            const results = await Promise.all(
              names.map((name) =>
                api.mail.list({ folder: name, accountIds: [accountId], limit: MAIL_WINDOW, changes: reload })
                  // expected: the failed request was recorded by the main process; the banner shows it.
                  .catch((error: unknown) => ({ messages: [], changes: [], errors: [{ accountId, message: errorText(error) }] })),
              ),
            );
            if (stale()) return;
            for (const result of results) {
              changed.push(...(result.changes ?? []));
              failed.push(...result.errors);
            }
            const successful = new Set(names.filter((_, index) => results[index].errors.length === 0));
            const previous = live.get(accountId) ?? fromDisk.get(accountId) ??
              rawMessages.current.filter((row) => row.accountId === accountId && !row.unlisted);
            const accountRows = results.flatMap((result, index) => {
              const name = names[index];
              if (!folders.includes(name)) return [];
              return successful.has(name) ? result.messages : previous.filter((row) => row.folder === name);
            });
            if (folders.some((name) => successful.has(name))) {
              live.set(accountId, accountRows);
              if (folders.every((name) => successful.has(name))) snapshots.current.set(accountId, started);
            }
            actions.observe(results.flatMap((result) => result.messages), successful, new Set([accountId]), started);
            answered.set(accountId, results.flatMap((result) => result.errors));
          } catch (error) {
            // expected: the failed request was recorded by the main process; the banner shows it.
            if (stale()) return;
            answered.set(accountId, [{ accountId, message: errorText(error) }]);
          }
          show();
          // Failed lists were recorded by the main process; the banner below is for the person looking.
          setErrors((previous) => mergeErrors(previous, answered));
          setPendingAccounts((pending) => {
            if (!pending.has(accountId)) return pending;
            const rest = new Set(pending);
            rest.delete(accountId);
            return rest;
          });
          setLoading(false);
          perf(`account ${answered.size}/${targets.length} answered`);
        }),
      );
      if (stale()) return;
      if (reload) {
        // A manual refresh can discover changes without a push notification.
        dashboardChanged.current();
        const { title, context } = refreshSummary(changed, failed, (id) => accountLabels.current.get(id) ?? id);
        recordInfo("refresh", title, "", { context });
      }
      setLoading(false);
      setSyncing(false);
      setPendingAccounts(new Set());
      runningSince.current = null;
      if (rerun.current) {
        rerun.current = false;
        void refreshAgain.current(true);
      }
    },
    [accountCount, actions, folder, scope],
  );
  const refreshAgain = useRef(refresh);
  refreshAgain.current = refresh;
  refreshAfterAction.current = () => void refresh(true);

  // Switching folder or account shows a loading state instead of the previous view's rows.
  useEffect(() => {
    snapshots.current.clear();
    setMessages([]);
    void refresh();
  }, [refresh]);

  // Turning an extra folder on or off keeps the rows on screen and brings in (or drops) its mail.
  // The copy saved on disk paints at once, like any other view, so the folder is never empty while
  // the server answers. That copy of Archive, Trash or Spam can be days old: the rail spinner
  // (`syncing`) says so until the live list arrives and replaces it.
  // Turning one off needs no request: the list already hides the rows of unchecked folders (`shownKey`).
  const previousExtras = useRef<readonly MailFolder[]>(extraRef.current);
  useEffect(() => {
    const before = previousExtras.current;
    const now = extraRef.current;
    previousExtras.current = now;
    if (now.every((name) => before.includes(name))) return;
    void refresh();
  }, [extraKey, refresh]);

  useEffect(
    () =>
      api.mail.onChanged(() => {
        void refresh(true);
        setSearchTick((tick) => tick + 1);
      }),
    [refresh],
  );

  // --- Search over everything stored on this computer --------------------------------------------
  const searchFolders: readonly MailFolder[] =
    folder === "inbox" ? SHOWN_FOLDERS : folder === "pinned" || folder === "drafts" ? [] : [folder];
  const search = useMemo(() => parseSearch(query), [query]);
  const searching = searchFolders.length > 0 && !isEmptySearch(search);
  const where = `${folder}|${scope}`;
  const searchKey = searching ? `${where}|${query}` : "";
  useEffect(() => {
    if (searchKey === "") {
      setFound(NOTHING_FOUND);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      api.mail
        .search({ query, folders: [...searchFolders], accountIds: scope === "all" ? [] : [scope] })
        .then((response) => {
          if (!cancelled) setFound({ ...response, key: searchKey, where });
        })
        // expected: recorded by the main process; the rows on screen are still filtered.
        .catch(() => undefined);
    }, SEARCH_PAUSE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // searchKey stands for the text, the folder and the account scope.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchKey, searchTick, accountCount]);

  const [history, setHistory] = useState<HistoryState>({ accounts: [] });
  useEffect(() => {
    let last = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // expected: recorded by the main process; the indicator just stays off.
    api.mail.history().then(setHistory).catch(() => undefined);
    const stop = api.mail.onHistory((state) => {
      setHistory(state);
      timer ??= setTimeout(
        () => {
          timer = undefined;
          last = Date.now();
          setSearchTick((tick) => tick + 1);
          olderMail.current?.look();
        },
        Math.max(0, last + HISTORY_SEARCH_MS - Date.now()),
      );
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  }, []);

  const older = useOlderMail(foldersOf(folder), scope, accountCount);
  olderMail.current = older;
  const { follow } = older;
  useEffect(() => follow(messages), [follow, messages, older.rows]);

  const foundHere = searching && found.where === where ? found : NOTHING_FOUND;
  /** The rows listed plus the older mail read and what the search found; a listed row wins over both. */
  const pool = useMemo(() => {
    if (foundHere.messages.length === 0 && older.rows.length === 0) return messages;
    const held = new Set(messages.map((message) => message.id));
    const folders = new Set(foldersOf(folder));
    const extra: MessageSummary[] = [];
    // An older row moved out of the view's folders is left out, as a refresh would leave it out.
    for (const row of [...older.rows.filter((row) => folders.has(row.folder)), ...foundHere.messages]) {
      if (held.has(row.id)) continue;
      held.add(row.id);
      extra.push(row);
    }
    return [...messages, ...extra];
  }, [messages, older.rows, foundHere.messages, folder, extraKey]);

  const fillPreviews = usePreviewFill((rows) => {
    const filled = new Map(rows.map((row) => [row.id, row]));
    const patch = (held: MessageSummary[]) =>
      mapRows(held, (row) => {
        const found = filled.get(row.id);
        // Only the preview: the flags on screen may be newer than the stored row's.
        return found && row.partial && !found.partial ? { ...row, snippet: found.snippet, partial: false } : row;
      });
    setMessages(patch);
    reviseUnlisted(patch);
  });

  /** Forgets messages the server no longer has (opening one found that out). */
  const forget = useCallback(
    (ids: readonly string[]) => {
      const gone = new Set(ids);
      const keep = (rows: MessageSummary[]) => rows.filter((row) => !gone.has(row.id));
      setMessages(keep);
      reviseUnlisted(keep);
    },
    [reviseUnlisted],
  );

  const projected = useMemo(
    () => actions.project(
      pool, new Set(foldersOf(folder)), new Set(scope === "all" ? accountIds.current : [scope]),
      (accountId) => snapshots.current.get(accountId) ?? 0,
    ),
    [actions, actionVersion, pool, folder, scope, extraKey],
  );
  const rawMessages = useRef(pool);
  rawMessages.current = pool;
  const messagesRef = useRef(projected);
  messagesRef.current = projected;

  useEffect(() => {
    const flush = () => actions.flush();
    window.addEventListener("pagehide", flush);
    window.addEventListener("beforeunload", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      window.removeEventListener("beforeunload", flush);
    };
  }, [actions]);

  /**
   * Runs a command on these messages and says what became of it. `via` is who asked when it was not a
   * click ("CLI"): the command then goes to the server at once (nobody is looking at the 6-second
   * Undo toast), the Log says "via CLI", and the answer comes back to the one that asked.
   */
  const perform = useCallback(
    (action: MailAction, ids: string[], source: readonly MessageSummary[] = messagesRef.current, options: { via?: string } = {}): ActResult => {
      const wanted = new Set(ids);
      const rows = source.filter((row) => wanted.has(row.id));
      const done = UNDOABLE[action];
      const { batch, count, undoable } = actions.enqueue(action, rows, !!done && !options.via, (id) => {
        toast.dismiss(`undo-${id}`);
        // Mail moved out of Sent has no way back once the server has it, so ⌘Z must no longer offer one.
        if (!actions.canRevert(id)) undoStack.drop(undoRef(id));
      }, undefined, options.via);
      // ⌘Z and the Undo on the Log row take it back from here, whether or not it has been sent yet.
      // A move that is still in its 6-second window can always be cancelled.
      const ref = count && (actions.canRevert(batch) || undoable) ? undoRef(batch) : undefined;
      // Filing or deleting a snoozed conversation settles it: no reminder is left. The Undo brings the snooze back too.
      const resnooze = count ? endSnoozesMoved(action, rows) : null;
      if (ref) {
        undoStack.push({
          ref,
          label: `${ACTION_LABEL[action]} (${count === 1 ? "a message" : `${count} messages`})`,
          logged: true,
          run: () => {
            void actions.revert(batch);
            resnooze?.();
          },
        });
      }
      if (count && undoable) {
        toast(count === 1 ? `Message ${done}` : `${count} messages ${done}`, {
          id: `undo-${batch}`,
          duration: 6000,
          action: { label: "Undo", onClick: () => undoStack.undo(undoRef(batch)) },
        });
      }
      return { batch, count, ref };
    },
    [actions],
  );
  const act = useCallback(
    (action: MailAction, ids: string[], source: readonly MessageSummary[] = messagesRef.current) => {
      perform(action, ids, source);
    },
    [perform],
  );
  /** ⌘Z: takes back the newest action that can be undone, mail or not. False when there is none. */
  const undo = useCallback(() => undoStack.undoLast(), []);

  /** Files conversations in the local list and on the server. True when the server took it. */
  const changeCategory = useCallback(
    async (threadIds: string[], categoryId: string | null, ref?: string, via?: "cli"): Promise<boolean> => {
      setMessages((previous) => applyCategory(previous, new Set(threadIds), categoryId));
      reviseUnlisted((rows) => applyCategory(rows, new Set(threadIds), categoryId));
      try {
        await api.categories.assign(threadIds, categoryId, ref, via);
        return true;
      } catch (error) {
        toast.error(`Could not change the category: ${errorText(error)}`);
        dashboardChanged.current();
        void refresh(true);
        return false;
      }
    },
    [refresh, reviseUnlisted],
  );

  /**
   * Files conversations (ids as in `Thread.id`) under a category by hand, or under none (null).
   * Each conversation's category before is kept, so ⌘Z or the Log row's Undo can put it back.
   * `known` gives the category before for conversations that are not loaded here (the CLI knows them from
   * the server) and `elsewhere` the messages of another list on screen; `via` says who asked. Resolves with the `ref` of the Undo, when there is one.
   */
  const assignCategory = useCallback(
    async (
      threadIds: string[],
      categoryId: string | null,
      options: { known?: ReadonlyMap<string, string | null>; elsewhere?: readonly MessageSummary[]; via?: "cli" } = {},
    ): Promise<string | undefined> => {
      if (threadIds.length === 0) return undefined;
      const wanted = new Set(threadIds);
      const before = new Map<string, string | null>(options.known ?? []);
      // The mail held here first: a Dashboard list (`elsewhere`) also shows mail that is not.
      for (const messages of [rawMessages.current, options.elsewhere ?? []]) {
        for (const message of messages) {
          const key = `${message.accountId}:${message.threadId}`;
          if (wanted.has(key) && !before.has(key)) before.set(key, message.categoryId ?? null);
        }
      }
      const changed = [...before].filter(([, previous]) => previous !== categoryId);
      const ref = changed.length > 0 ? newUndoRef("category") : undefined;
      if (!(await changeCategory(threadIds, categoryId, ref, options.via)) || !ref) return undefined;
      undoStack.push({
        ref,
        label: changed.length === 1 ? "a conversation's category" : `the category of ${changed.length} conversations`,
        logged: true,
        run: () => {
          const byPrevious = new Map<string | null, string[]>();
          for (const [key, previous] of changed) byPrevious.set(previous, [...(byPrevious.get(previous) ?? []), key]);
          for (const [previous, keys] of byPrevious) void changeCategory(keys, previous);
        },
      });
      return ref;
    },
    [changeCategory],
  );

  const lookups = useMemo(() => searchLookupsFor(accounts, searchLookups), [accounts, searchLookups]);

  // Typing a search doesn't change the folders or which copy of a message the Inbox shows.
  const inFolders = useMemo(() => {
    if (folder !== "inbox") return projected;
    const shown = shownKey.split(",");
    // Duplicates go first so mail in the Inbox is never shown again from Archive.
    return dropFolderDuplicates(projected).filter(
      (m) => !m.sorting && (!SHOWN_FOLDERS.includes(m.folder as ShownFolder) || shown.includes(m.folder)),
    );
  }, [projected, folder, shownKey]);

  const visibleMessages = useMemo(() => {
    if (isEmptySearch(search)) return inFolders;
    // The stored mail's search also reads saved text, which the page does not have: its word is taken
    // for the words (the filters are checked again, since a row may have changed since).
    const vouched = new Set(foundHere.key === searchKey ? foundHere.messages.map((m) => m.id) : []);
    const words = search.words.join(" ");
    const withText: SearchLookups = { ...lookups, textOf: (m) => (vouched.has(m.id) ? words : "") };
    return inFolders.filter(searchPredicate(search, withText));
  }, [inFolders, search, lookups, foundHere, searchKey]);

  const threads: Thread[] = useMemo(() => groupThreads(visibleMessages), [visibleMessages]);

  return {
    accounts,
    accountsLoaded,
    reloadAccounts: loadAccounts,
    scope,
    setScope,
    folder,
    setFolder,
    messages,
    threads,
    loading,
    syncing,
    pendingAccounts,
    errors,
    query,
    setQuery,
    refresh,
    act,
    perform,
    assignCategory,
    undo,
    actions,
    actionVersion,
    dashboardChanged,
    /** What the search found, in every folder it covered (for the counts of the folders not shown). */
    foundRows: foundHere.messages.length > 0 ? foundHere.messages : NO_ROWS,
    /** The other messages of the conversations found, so an old one opens complete. */
    related: foundHere.related.length > 0 ? foundHere.related : NO_ROWS,
    /** The answer to the text in the box says more matched than it holds. */
    searchCapped: foundHere.key === searchKey && foundHere.capped,
    /** Mail older than the lists' window; a search shows all it finds, so it is not paged. */
    older: {
      since: searching ? undefined : older.since,
      loading: older.loading,
      loadMore: older.loadMore,
      rows: older.rows,
      reread: older.reread,
    },
    reviseElsewhere,
    applyElsewhere,
    fillPreviews,
    forget,
    history,
  };
}

export type Mailbox = ReturnType<typeof useMailbox>;
