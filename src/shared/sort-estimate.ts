/**
 * What a sort costs at most. No mail is downloaded to work it out: the number of conversations is
 * what is stored, or the largest it can be (the server's message count for a folder not downloaded
 * yet), and the size of one is that of the longest request the categories make. So the real bill is
 * this or less.
 */
import type { AiProvider } from "./ai-providers";
import type { SortRange } from "./sort-range";
import type { SortFolder } from "./types";

/** The conversations a sort would send, at most, per folder. */
export interface SortCount {
  accounts: number;
  byFolder: Partial<Record<SortFolder, number>>;
}

export interface SortEstimate {
  accounts: number;
  folders: SortFolder[];
  range: SortRange;
  byFolder: Partial<Record<SortFolder, number>>;
  /** All of `byFolder`, for the folders asked about. */
  conversations: number;
  categories: number;
  tokensPerConversation: number;
  /** Input tokens for all `conversations`. */
  tokens: number;
  provider: AiProvider;
  model: string;
  /** US dollars per million input tokens; null when the price of the model is not known. */
  pricePerMillion: number | null;
  /** US dollars; null when the price is not known. */
  cost: number | null;
}

/**
 * Input tokens of one sorting request of `chars` characters (its state and question as JSON).
 * Measured with Jev on the Vercel AI Gateway (2026-11-30): requests of 1,500 to 4,900
 * characters of English billed 630 to 1,330 tokens. This is 7 to 14% above those, which leaves
 * room for languages that take more tokens per character.
 */
export function tokensForRequest(chars: number): number {
  return Math.ceil((300 + chars / 4) / 10) * 10;
}

export function buildSortEstimate(input: {
  count: SortCount;
  folders: readonly SortFolder[];
  range: SortRange;
  categories: number;
  requestChars: number;
  provider: AiProvider;
  model: string;
  pricePerMillion: number | null;
}): SortEstimate {
  const conversations = input.folders.reduce((sum, folder) => sum + (input.count.byFolder[folder] ?? 0), 0);
  const tokensPerConversation = tokensForRequest(input.requestChars);
  const tokens = conversations * tokensPerConversation;
  return {
    accounts: input.count.accounts,
    folders: [...input.folders],
    range: input.range,
    byFolder: input.count.byFolder,
    conversations,
    categories: input.categories,
    tokensPerConversation,
    tokens,
    provider: input.provider,
    model: input.model,
    pricePerMillion: input.pricePerMillion,
    cost: input.pricePerMillion === null ? null : (tokens * input.pricePerMillion) / 1_000_000,
  };
}

/** The same estimate for only some of the folders it was worked out for. */
export function narrowedEstimate(estimate: SortEstimate, folders: readonly SortFolder[]): SortEstimate {
  const conversations = folders.reduce((sum, folder) => sum + (estimate.byFolder[folder] ?? 0), 0);
  const tokens = conversations * estimate.tokensPerConversation;
  return {
    ...estimate,
    folders: [...folders],
    conversations,
    tokens,
    cost: estimate.pricePerMillion === null ? null : (tokens * estimate.pricePerMillion) / 1_000_000,
  };
}

/** An amount in dollars, rounded up to the cent so it never reads lower than it is. */
export function formatDollars(amount: number): string {
  if (amount < 0.01) return "less than $0.01";
  return `$${(Math.ceil(amount * 100 - 1e-9) / 100).toFixed(2)}`;
}

export function formatCount(count: number): string {
  return count.toLocaleString("en-US");
}

/** "newest 500 of each folder", "mail since 1 Jan 2026" or "all mail". */
export function rangeLabel(range: SortRange): string {
  if (range.kind === "recent") return `newest ${formatCount(range.count)} of each folder`;
  if (range.kind === "all") return "all mail";
  return `mail since ${new Date(range.since).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`;
}

/** "up to $0.10", "less than $0.01", or the tokens when the price is not known. */
export function costPhrase(estimate: SortEstimate): string {
  if (estimate.cost === null) return `up to ${formatCount(estimate.tokens)} input tokens`;
  const amount = formatDollars(estimate.cost);
  return estimate.cost < 0.01 ? amount : `up to ${amount}`;
}

/** The one line the card shows while it is closed. */
export function sortEstimateHeadline(estimate: SortEstimate): string {
  if (estimate.cost === null) return `Sorting your mail is estimated to use up to ${formatCount(estimate.tokens)} input tokens`;
  return `Estimated cost of sorting your mail: ${costPhrase(estimate)}`;
}
