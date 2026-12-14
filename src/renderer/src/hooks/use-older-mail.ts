import { useCallback, useEffect, useRef, useState } from "react";

import { FIRST_DATE } from "@shared/older-mail";
import type { MailFolder, MessageSummary } from "@shared/types";

import { api } from "@/lib/api";
import { leftTheList, withAdded, withApplied, withoutListed } from "@/lib/stored-rows";

/** Folders with a stored history to page back through. Drafts and Pinned have none. */
const PAGED = ["inbox", "archive", "sent", "trash", "spam"] as const;
type PagedFolder = (typeof PAGED)[number];

/** How long the rows on screen rest before the previews they lack are asked for. */
const PREVIEW_PAUSE_MS = 250;
/** The most ids one question about stored rows carries: the bridge takes no more. */
const STORED_BATCH = 500;
/** The most previews one request asks for; the rest follow as the list is looked at. */
const PREVIEW_BATCH = 50;

interface Older {
  /** The view these belong to. */
  key: string;
  rows: MessageSummary[];
  horizon: number;
  more: boolean;
  /** The person has gone further back than the lists' window. */
  extended: boolean;
}

const NOTHING: Older = { key: "", rows: [], horizon: FIRST_DATE, more: false, extended: false };
const NO_ROWS: MessageSummary[] = [];

/**
 * The stored mail behind a list, read once and then kept up to date with what changes: a command on one
 * of its messages changes it here, and mail that newer arrivals push past the lists' window is taken in
 * (`follow`). It is read again only on request (`reread`). With `everythingFor`, read it all for that set of accounts.
 */
export function useOlderMail(
  folders: readonly MailFolder[],
  scope: string,
  accountCount: number,
  { everythingFor }: { everythingFor?: string } = {},
) {
  const paged = folders.filter((folder): folder is PagedFolder => (PAGED as readonly string[]).includes(folder));
  const everything = everythingFor !== undefined;
  const key = paged.length > 0 ? JSON.stringify([scope, [...paged].sort(), everythingFor]) : "";
  const view = useRef({ key, paged, scope });
  view.current = { key, paged, scope };

  const state = useRef(NOTHING);
  const [older, setOlder] = useState(NOTHING);
  const put = useCallback((next: Older) => {
    state.current = next;
    setOlder(next);
  }, []);
  /** One request at a time, so an answer never lands on top of a newer one. */
  const queue = useRef<Promise<void>>(Promise.resolve());
  const inTurn = useCallback(
    (task: () => Promise<void> | void) =>
      // expected: a request that failed was recorded by the main process; the next one still runs.
      (queue.current = queue.current.then(task).catch(() => undefined)),
    [],
  );
  const [loading, setLoading] = useState(false);
  const extending = useRef(false);
  /** What the lists beside these rows hold, as last told. */
  const listed = useRef<{ key: string; ids: ReadonlySet<string> } | null>(null);

  const failed = useRef<string | null>(null);
  const request = useCallback(
    (extend: boolean) =>
      inTurn(async () => {
        const { key, paged, scope } = view.current;
        if (key === "") return;
        const known = state.current.key === key ? state.current : undefined;
        if (extend && !known?.more) return;
        failed.current = null;
        const reached = everything ? FIRST_DATE : known && (extend || known.extended) ? known.horizon : undefined;
        try {
          const response = await api.mail.older({
            folders: [...paged],
            accountIds: scope === "all" ? [] : [scope],
            ...(reached === undefined ? {} : { reached, extend }),
          });
          if (view.current.key !== key) return;
          let rows = response.messages;
          if (extend && state.current.key === key) {
            const added = new Set(rows.map((row) => row.id));
            rows = [...state.current.rows.filter((row) => !added.has(row.id)), ...rows];
          }
          put({
            key,
            rows,
            horizon: response.horizon,
            more: response.more,
            extended: extend || (known?.extended ?? false),
          });
        } catch {
          // expected: recorded by the main process; the rows on screen stay, and scrolling asks again.
          // A view waiting for everything must not wait for ever for what could not be read.
          if (everything && view.current.key === key) {
            failed.current = key;
            if (state.current.key !== key) put({ ...NOTHING, key });
          }
        }
      }),
    [everything, inTurn, put],
  );

  useEffect(() => {
    failed.current = null;
    // No view to read for: what was held is released.
    if (key === "") {
      listed.current = null;
      put(NOTHING);
      return;
    }
    if (accountCount === 0) return;
    void request(false);
  }, [key, accountCount, request, put]);

  const loadMore = useCallback(() => {
    if (extending.current) return;
    extending.current = true;
    setLoading(true);
    void request(true).finally(() => {
      extending.current = false;
      setLoading(false);
    });
  }, [request]);

  const revisePresent = useCallback(
    (change: (rows: MessageSummary[]) => MessageSummary[]) => {
      const current = state.current;
      if (current.key === "") return;
      const rows = change(current.rows);
      if (rows !== current.rows) put({ ...current, rows });
    },
    [put],
  );
  /** Applies a change to the rows held: now, and again after any answer still on its way. */
  const revise = useCallback(
    (change: (rows: MessageSummary[]) => MessageSummary[]) => {
      revisePresent(change);
      void inTurn(() => revisePresent(change));
    },
    [revisePresent, inTurn],
  );

  /** A command was carried out on a message no list holds. */
  const apply = useCallback(
    (before: MessageSummary, after: MessageSummary | null) =>
      revise((rows) => withApplied(rows, before, after, view.current.paged)),
    [revise],
  );

  /** Told what the lists hold, each time it changes. */
  const follow = useCallback(
    (rows: readonly MessageSummary[]) => {
      const { key } = view.current;
      if (key === "") return;
      const ids = new Set(rows.map((row) => row.id));
      const left = leftTheList(listed.current?.key === key ? listed.current.ids : null, ids);
      listed.current = { key, ids };
      void inTurn(async () => {
        const held = () => listed.current?.ids ?? ids;
        if (view.current.key !== key) return;
        revisePresent((older) => withoutListed(older, held()));
        // Which of those that left are still stored where they were: the rest were moved or deleted.
        for (let from = 0; from < left.length; from += STORED_BATCH) {
          const found = await api.mail.stored(left.slice(from, from + STORED_BATCH));
          if (view.current.key !== key) return;
          revisePresent((older) => withAdded(older, found, view.current.paged, held()));
        }
      });
    },
    [inTurn, revisePresent],
  );

  /** What is stored changed in a way the rows held cannot tell: read down to where the view is again. */
  const reread = useCallback(() => void request(false), [request]);
  const retryIfFailed = useCallback(() => {
    if (failed.current === view.current.key) reread();
  }, [reread]);
  /** More mail is being stored: only a list not yet scrolled back looks again. */
  const look = useCallback(() => {
    if (!everything && !state.current.extended) void request(false);
  }, [everything, request]);

  const current = key !== "" && older.key === key;
  return {
    rows: current ? older.rows : NO_ROWS,
    /** The list is only complete down to this date; undefined when nothing older is left to read. */
    since: current && older.more ? older.horizon : undefined,
    /** The stored mail of this view has been read at least once. */
    read: current,
    loading,
    loadMore,
    reread,
    retryIfFailed,
    look,
    follow,
    apply,
    revise,
  };
}

/** Asks for the previews of rows saved from headers alone, as they come into sight. */
export function usePreviewFill(apply: (rows: MessageSummary[]) => void) {
  const asked = useRef(new Set<string>());
  const waiting = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(apply);
  latest.current = apply;
  useEffect(() => () => clearTimeout(timer.current), []);

  return useCallback((ids: readonly string[]) => {
    for (const id of ids) if (!asked.current.has(id)) waiting.current.add(id);
    if (waiting.current.size === 0) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      // The newest asked are the ones on screen now.
      const batch = [...waiting.current].slice(-PREVIEW_BATCH);
      waiting.current.clear();
      for (const id of batch) asked.current.add(id);
      api.mail
        .previews(batch)
        .then((rows) => latest.current(rows))
        // expected: recorded by the main process; the rows just stay without a preview.
        .catch(() => undefined);
    }, PREVIEW_PAUSE_MS);
  }, []);
}
