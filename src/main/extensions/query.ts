import type { ExtensionManifest, PreviewStats } from "@shared/extensions";
import type { MessageSummary } from "@shared/types";
import type { StoredMail } from "../cli/commands";

const DAY_MS = 24 * 60 * 60 * 1000;

function subtractMonths(now: number, months: number): number {
  const date = new Date(now);
  const totalMonths = date.getUTCMonth() - months;
  const year = date.getUTCFullYear() + Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(date.getUTCDate(), lastDay);
  return Date.UTC(year, month, day, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds());
}

/**
 * Parses a tab lookback window into an inclusive cutoff timestamp (epoch ms), or `null` for no limit.
 * Accepts `"all"`, relative durations (`"90d"`, `"2w"`, `"6m"`, `"1y"`), or calendar-valid `"YYYY-MM-DD"` (local midnight).
 */
export function parseLookback(value?: string, now: number = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "all") return null;

  const duration = /^(\d+)([dwmy])$/i.exec(trimmed);
  if (duration) {
    const amount = Number(duration[1]);
    switch (duration[2]!.toLowerCase()) {
      case "d":
        return now - amount * DAY_MS;
      case "w":
        return now - amount * 7 * DAY_MS;
      case "m":
        return subtractMonths(now, amount);
      case "y":
        return subtractMonths(now, amount * 12);
    }
  }

  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (iso) {
    const year = Number(iso[1]);
    const month = Number(iso[2]);
    const day = Number(iso[3]);
    const date = new Date(year, month - 1, day);
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
    return date.getTime();
  }

  return null;
}

/** Combines `manifest.query` and `manifest.queries` into a deduplicated union list, falling back to `[""]`. */
export function manifestQueries(manifest: Pick<ExtensionManifest, "query" | "queries">): string[] {
  const queries: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    const trimmed = raw?.trim() ?? "";
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    queries.push(trimmed);
  };
  add(manifest.query);
  for (const query of manifest.queries ?? []) add(query);
  return queries.length > 0 ? queries : [""];
}

function timestampOf(date: string): number {
  const parsed = Date.parse(date);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Evaluates a tab's union queries, subtracts exclusion queries, applies any lookback cutoff,
 * deduplicates by message id, and preserves newest-first ordering.
 */
export async function runTabQueries(
  manifest: Pick<ExtensionManifest, "folders" | "query" | "queries" | "exclude" | "lookback">,
  readOne: (query: string, folders: ExtensionManifest["folders"]) => Promise<StoredMail>,
  now?: number,
): Promise<StoredMail> {
  const matched = new Map<string, MessageSummary>();
  let stored = 0;
  let oldest: number | null = null;

  const mergeScope = (scope: StoredMail["scope"]) => {
    if (scope.stored > stored) stored = scope.stored;
    if (scope.oldest !== null) {
      oldest = oldest === null ? scope.oldest : Math.min(oldest, scope.oldest);
    }
  };

  for (const query of manifestQueries(manifest)) {
    const result = await readOne(query, manifest.folders);
    mergeScope(result.scope);
    for (const row of result.messages) {
      if (!matched.has(row.id)) matched.set(row.id, row);
    }
  }

  const seenExclude = new Set<string>();
  for (const raw of manifest.exclude ?? []) {
    const query = raw.trim();
    if (!query || seenExclude.has(query)) continue;
    seenExclude.add(query);
    const result = await readOne(query, manifest.folders);
    mergeScope(result.scope);
    for (const row of result.messages) {
      matched.delete(row.id);
    }
  }

  const cutoff = parseLookback(manifest.lookback, now);
  const messages: MessageSummary[] = [];
  for (const row of matched.values()) {
    if (cutoff !== null) {
      const sent = Date.parse(row.date);
      if (!Number.isFinite(sent) || sent < cutoff) continue;
    }
    messages.push(row);
  }
  messages.sort((a, b) => timestampOf(b.date) - timestampOf(a.date));

  return { messages, scope: { stored, oldest } };
}

/** Pure counts of matched messages for the review panel, with zero mail text. */
export function computePreviewStats(
  messages: readonly MessageSummary[],
  hasBody: (row: MessageSummary) => boolean,
  stored: number,
): PreviewStats {
  let withBody = 0;
  let withAttachments = 0;
  for (const row of messages) {
    if (hasBody(row)) withBody += 1;
    if (row.hasAttachments) withAttachments += 1;
  }
  return {
    matched: messages.length,
    stored,
    withBody,
    missingBody: messages.length - withBody,
    withAttachments,
  };
}
