import { parseSearch, isEmptySearch, matchesSearch, type SearchQuery } from "@shared/search-query";
import { scoreMessage } from "@shared/search-rank";
import { parseMessageId } from "@shared/ids";
import { htmlToText } from "@shared/verification-code";
import type { MailFolder, MessageSummary, SearchResponse } from "@shared/types";

import type { BodyStore } from "./body-store";
import type { RowStore } from "./row-store";
import type { ThreadLinks } from "./thread-links";

/** The most results one search answers with; the best matches are among them however old they are. */
export const MAX_RESULTS = 2000;
const BEST_KEPT = 10;
/** How much of one message's text is searched, and of all of them together (characters). */
const TEXT_PER_MESSAGE = 20_000;
const TEXT_IN_ALL = 60_000_000;
/** Saved texts read per turn of the event loop while the index is built. */
const TEXT_BATCH = 50;

export interface SearchScope {
  query: string;
  folders: readonly MailFolder[];
  accounts: readonly { id: string; name: string }[];
  /** What `category:` needs: gives rows their category and names one. Without it the filter is left to the page. */
  categories?: {
    label: (rows: readonly MessageSummary[]) => MessageSummary[];
    name: (categoryId: string) => string;
  };
}

/** Rows given their category per turn of the event loop. */
const LABEL_BATCH = 500;

const textKey = (account: string, folder: string, native: string): string =>
  `${account}\u0000${folder === "pinned" ? "inbox" : folder}\u0000${native}`;
const byNewest = (a: MessageSummary, b: MessageSummary): number => Date.parse(b.date) - Date.parse(a.date);

/**
 * `is:priority` needs a list only the page has, so it is left to it, and so is `category:` when no
 * categories are given: dropping them here only widens what comes back.
 */
function withoutPageFilters(query: SearchQuery, categories: boolean): SearchQuery {
  return {
    words: query.words,
    filters: query.filters.flatMap((filter) => {
      if (filter.field === "category" && !categories) return [];
      if (filter.field !== "is") return [filter];
      const values = filter.values.filter((value) => value !== "priority");
      return values.length === filter.values.length ? [filter] : [];
    }),
  };
}

async function labelled(rows: MessageSummary[], label: (rows: readonly MessageSummary[]) => MessageSummary[]): Promise<MessageSummary[]> {
  const found: MessageSummary[] = [];
  for (let from = 0; from < rows.length; from += LABEL_BATCH) {
    found.push(...label(rows.slice(from, from + LABEL_BATCH)));
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return found;
}

/**
 * Searches every stored row, and the saved text of the messages that have one. The text is read into
 * memory only (never written anywhere unencrypted), in the background, and kept up to date by
 * comparing with what the store holds at each search.
 */
export class MailSearch {
  private readonly texts = new Map<string, { saved: number; text: string }>();
  private size = 0;
  private indexing: Promise<void> | null = null;

  constructor(
    private readonly rows: RowStore,
    private readonly bodies?: Pick<BodyStore, "entries" | "peek">,
    /** The conversations merged by hand: a result brings the rest of its merged conversation along. */
    private readonly links?: Pick<ThreadLinks, "key">,
  ) {}

  /** Reads the saved text that is new since the last time. Callers need not wait: a search uses what is ready. */
  indexText(): Promise<void> {
    this.indexing ??= this.readText().finally(() => (this.indexing = null));
    return this.indexing;
  }

  private async readText(): Promise<void> {
    const bodies = this.bodies;
    if (!bodies) return;
    const entries = bodies.entries().sort((a, b) => b.saved - a.saved);
    const present = new Set(entries.map((entry) => textKey(entry.account, entry.folder, entry.native)));
    for (const [key, held] of this.texts) {
      if (present.has(key)) continue;
      this.size -= held.text.length;
      this.texts.delete(key);
    }
    let read = 0;
    for (const entry of entries) {
      const key = textKey(entry.account, entry.folder, entry.native);
      const held = this.texts.get(key);
      if (held?.saved === entry.saved) continue;
      if (this.size >= TEXT_IN_ALL) break;
      const body = bodies.peek(entry.account, entry.folder, entry.native);
      if (body) {
        const text = (body.text?.trim() ? body.text : htmlToText(body.html ?? "")).slice(0, TEXT_PER_MESSAGE).toLowerCase();
        this.size += text.length - (held?.text.length ?? 0);
        this.texts.set(key, { saved: entry.saved, text });
      }
      if (++read % TEXT_BATCH === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  async search({ query, folders, accounts, categories }: SearchScope): Promise<SearchResponse> {
    const parsed = withoutPageFilters(parseSearch(query), categories !== undefined);
    if (isEmptySearch(parseSearch(query))) return { messages: [], related: [] };
    void this.indexText();
    const names = new Map(accounts.map((account) => [account.id, account.name]));
    const ids = accounts.map((account) => account.id);
    const lookups = {
      categoryName: categories?.name,
      accountNames: (accountId: string) => names.get(accountId) ?? "",
      textOf: (message: MessageSummary) => this.texts.get(textKey(message.accountId, message.folder, parseMessageId(message.id)?.nativeId ?? ""))?.text ?? "",
    };
    let stored = await this.rows.all(ids, folders);
    if (categories && parsed.filters.some((filter) => filter.field === "category")) stored = await labelled(stored, categories.label);
    const matched = stored.filter((row) => matchesSearch(row, parsed, lookups)).sort(byNewest);
    let messages = matched.slice(0, MAX_RESULTS);
    if (matched.length > MAX_RESULTS && parsed.words.length > 0) {
      const best = matched
        .slice(MAX_RESULTS)
        .map((row) => ({ row, score: scoreMessage(row, parsed.words) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, BEST_KEPT);
      messages = [...messages, ...best.map((entry) => entry.row)].sort(byNewest);
    }

    const conversation = (row: MessageSummary): string => this.links?.key(row) ?? `${row.accountId}:${row.threadId}`;
    const threads = new Set(messages.map(conversation));
    const found = new Set(messages.map((row) => row.id));
    const others = await this.rows.all(ids, [...new Set<MailFolder>([...folders, "inbox", "archive", "sent"])]);
    const related = others.filter((row) => threads.has(conversation(row)) && !found.has(row.id));
    return { messages, related };
  }
}
