import type { Thread } from "./threads";
import type { MessageSummary } from "./types";

/**
 * Which search results are likely the ones wanted, for the "Top results" block above the date-ordered
 * list: where the words matched, how recent the mail is, and what the person did with it.
 */

/** A match this many days old is worth half the recency points of one from today. */
const RECENCY_HALF_LIFE_DAYS = 90;
const RECENCY_POINTS = 8;
const DAY_MS = 24 * 60 * 60_000;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface Term {
  word: string;
  wholeWord?: RegExp;
}

/** `whole` points when the word stands alone in the text, `part` when it is inside a longer one, else 0. */
function wordPoints(text: string, term: Term, whole: number, part: number): number {
  if (!text.includes(term.word)) return 0;
  term.wholeWord ??= new RegExp(`(^|[^\\p{L}\\p{N}])${escape(term.word)}($|[^\\p{L}\\p{N}])`, "u");
  return term.wholeWord.test(text) ? whole : part;
}

/** Share the phrase and whole-word patterns across all the messages of one search. */
export function messageScorer(words: readonly string[]) {
  const terms: Term[] = words.map((word) => ({ word }));
  const phrase = words.length > 1 ? words.join(" ") : null;
  return (message: MessageSummary, now: number = Date.now()): number => {
    const subject = message.subject.toLowerCase();
    const from = `${message.from.name} ${message.from.email}`.toLowerCase();
    const to = message.to.map((contact) => `${contact.name} ${contact.email}`).join(" ").toLowerCase();
    const snippet = message.snippet.toLowerCase();
    let score = 0;
    for (const term of terms) {
      // A word found nowhere here was found in the saved text.
      score += Math.max(wordPoints(subject, term, 10, 6), wordPoints(from, term, 8, 5), wordPoints(to, term, 3, 2), wordPoints(snippet, term, 2, 1), 0.5);
    }
    if (phrase !== null && subject.includes(phrase)) score += 8;
    const age = Math.max(0, now - (Date.parse(message.date) || 0)) / DAY_MS;
    score += RECENCY_POINTS * 0.5 ** (age / RECENCY_HALF_LIFE_DAYS);
    if (message.answered) score += 3;
    if (message.pinned) score += 3;
    if (message.folder === "spam" || message.folder === "trash") score -= 6;
    return score;
  };
}

/** The `count` best conversations for these words, best first; a conversation scores as its best message. */
export function topThreads(
  threads: readonly Thread[],
  words: readonly string[],
  count: number,
  options: { now?: number; isPriority?: (thread: Thread) => boolean } = {},
): Thread[] {
  const now = options.now ?? Date.now();
  const score = messageScorer(words);
  return threads
    .map((thread) => ({
      thread,
      score: Math.max(...thread.messages.map((message) => score(message, now))) + (options.isPriority?.(thread) ? 3 : 0),
    }))
    .sort((a, b) => b.score - a.score || Date.parse(b.thread.latest.date) - Date.parse(a.thread.latest.date))
    .slice(0, count)
    .map((entry) => entry.thread);
}
