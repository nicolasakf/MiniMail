import { describe, expect, it, vi } from "vitest";

import type { MessageSummary } from "@shared/types";
import type { StoredMail } from "../cli/commands";
import { evaluate } from "./evaluate";
import { computePreviewStats, manifestQueries, parseLookback, runTabQueries } from "./query";

function message(id: string, date: string, patch: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id,
    accountId: "acc",
    threadId: `t-${id}`,
    folder: "inbox",
    subject: `Subject ${id}`,
    snippet: `Snippet ${id}`,
    date,
    from: { name: "Sender", email: "sender@example.com" },
    to: [],
    unread: false,
    pinned: false,
    answered: false,
    hasAttachments: false,
    categoryId: null,
    signal: "person",
    ...patch,
  };
}

describe("parseLookback", () => {
  const now = Date.UTC(2026, 11, 12, 15, 30, 0); // 2026-12-12T15:30:00Z

  it("returns null for undefined, empty, and 'all'", () => {
    expect(parseLookback(undefined, now)).toBeNull();
    expect(parseLookback("", now)).toBeNull();
    expect(parseLookback("   ", now)).toBeNull();
    expect(parseLookback("all", now)).toBeNull();
    expect(parseLookback(" ALL ", now)).toBeNull();
  });

  it("parses relative day, week, month, and year lookbacks", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(parseLookback("90d", now)).toBe(now - 90 * day);
    expect(parseLookback("2w", now)).toBe(now - 14 * day);
    expect(parseLookback("6m", now)).toBe(Date.UTC(2026, 5, 12, 15, 30, 0));
    expect(parseLookback("1y", now)).toBe(Date.UTC(2025, 11, 12, 15, 30, 0));
    expect(parseLookback("2y", now)).toBe(Date.UTC(2024, 11, 12, 15, 30, 0));
  });

  it("clamps month-end and leap-day rollovers cleanly", () => {
    const march31 = Date.UTC(2026, 2, 31, 10, 0, 0);
    expect(parseLookback("1m", march31)).toBe(Date.UTC(2026, 1, 28, 10, 0, 0));

    const leapDay = Date.UTC(2024, 1, 29, 8, 0, 0);
    expect(parseLookback("1y", leapDay)).toBe(Date.UTC(2023, 1, 28, 8, 0, 0));
  });

  it("parses calendar-valid YYYY-MM-DD at local midnight and rejects invalid dates", () => {
    expect(parseLookback("2026-01-15", now)).toBe(new Date(2026, 0, 15).getTime());
    expect(parseLookback("2024-02-29", now)).toBe(new Date(2024, 1, 29).getTime());
    expect(parseLookback("2026-02-29", now)).toBeNull();
    expect(parseLookback("2026-02-31", now)).toBeNull();
    expect(parseLookback("2026-04-31", now)).toBeNull();
    expect(parseLookback("2026-13-01", now)).toBeNull();
    expect(parseLookback("not-a-date", now)).toBeNull();
  });
});

describe("manifestQueries", () => {
  it("combines, trims, and deduplicates query and queries", () => {
    expect(manifestQueries({ query: "from:stripe.com", queries: [] })).toEqual(["from:stripe.com"]);
    expect(
      manifestQueries({
        query: "  subject:invoice ",
        queries: ["subject:receipt", "subject:invoice", "  ", "from:billing@acme.com"],
      }),
    ).toEqual(["subject:invoice", "subject:receipt", "from:billing@acme.com"]);
  });

  it("falls back to [''] when both query and queries are empty", () => {
    expect(manifestQueries({ query: "", queries: [] })).toEqual([""]);
    expect(manifestQueries({ query: "   ", queries: ["  "] })).toEqual([""]);
  });
});

describe("runTabQueries", () => {
  it("unions multiple queries, deduplicates by id, sorts newest-first, and combines scope", async () => {
    const m1 = message("m1", "2026-12-01T10:00:00Z");
    const m2 = message("m2", "2026-12-10T10:00:00Z");
    const m3 = message("m3", "2026-12-05T10:00:00Z");

    const responses: Record<string, StoredMail> = {
      "subject:invoice": { messages: [m1, m2], scope: { stored: 500, oldest: Date.UTC(2025, 0, 1) } },
      "subject:receipt": { messages: [m2, m3], scope: { stored: 650, oldest: Date.UTC(2024, 5, 1) } },
    };
    const readOne = vi.fn(async (q: string) => responses[q]!);

    const out = await runTabQueries(
      { folders: ["inbox", "archive"], query: "subject:invoice", queries: ["subject:receipt"], exclude: [] },
      readOne,
    );

    expect(readOne).toHaveBeenCalledTimes(2);
    expect(readOne).toHaveBeenNthCalledWith(1, "subject:invoice", ["inbox", "archive"]);
    expect(readOne).toHaveBeenNthCalledWith(2, "subject:receipt", ["inbox", "archive"]);
    expect(out.messages.map((m) => m.id)).toEqual(["m2", "m3", "m1"]);
    expect(out.scope).toEqual({ stored: 650, oldest: Date.UTC(2024, 5, 1) });
  });

  it("removes messages matched by any exclusion query", async () => {
    const m1 = message("m1", "2026-12-10T10:00:00Z");
    const m2 = message("m2", "2026-12-09T10:00:00Z");
    const m3 = message("m3", "2026-12-08T10:00:00Z");

    const responses: Record<string, StoredMail> = {
      "subject:receipt": { messages: [m1, m2, m3], scope: { stored: 100, oldest: null } },
      "from:noreply@promo.example": { messages: [m2], scope: { stored: 100, oldest: Date.UTC(2026, 0, 1) } },
      "subject:canceled": { messages: [m3], scope: { stored: 120, oldest: null } },
    };

    const out = await runTabQueries(
      {
        folders: ["inbox"],
        query: "subject:receipt",
        queries: [],
        exclude: ["from:noreply@promo.example", "subject:canceled", "subject:canceled"],
      },
      async (q) => responses[q]!,
    );

    expect(out.messages.map((m) => m.id)).toEqual(["m1"]);
    expect(out.scope).toEqual({ stored: 120, oldest: Date.UTC(2026, 0, 1) });
  });

  it("applies relative duration and ISO date lookbacks inclusively", async () => {
    const now = Date.UTC(2026, 11, 12, 12, 0, 0);
    const recent = message("recent", new Date(now - 5 * 86_400_000).toISOString());
    const exactCutoff = message("exact", new Date(now - 30 * 86_400_000).toISOString());
    const tooOld = message("old", new Date(now - 31 * 86_400_000).toISOString());

    const readOne = async (): Promise<StoredMail> => ({
      messages: [tooOld, recent, exactCutoff],
      scope: { stored: 3, oldest: Date.parse(tooOld.date) },
    });

    const rel = await runTabQueries(
      { folders: ["inbox"], query: "", queries: [], exclude: [], lookback: "30d" },
      readOne,
      now,
    );
    expect(rel.messages.map((m) => m.id)).toEqual(["recent", "exact"]);

    const localCutoff = new Date(2026, 11, 1);
    const onIso = message("on-iso", new Date(localCutoff.getTime()).toISOString());
    const beforeIso = message("before-iso", new Date(localCutoff.getTime() - 1000).toISOString());
    const isoResult = await runTabQueries(
      { folders: ["inbox"], query: "", queries: [], exclude: [], lookback: "2026-12-01" },
      async () => ({ messages: [beforeIso, onIso], scope: { stored: 2, oldest: null } }),
      now,
    );
    expect(isoResult.messages.map((m) => m.id)).toEqual(["on-iso"]);
  });

  it("falls back to empty query string when query and queries are empty", async () => {
    const readOne = vi.fn(async (): Promise<StoredMail> => ({
      messages: [message("m1", "2026-12-12T00:00:00Z")],
      scope: { stored: 1, oldest: null },
    }));

    const out = await runTabQueries({ folders: ["inbox"], query: "", queries: [], exclude: [] }, readOne);
    expect(readOne).toHaveBeenCalledWith("", ["inbox"]);
    expect(out.messages).toHaveLength(1);
    expect(out.scope).toEqual({ stored: 1, oldest: null });
  });
});

describe("computePreviewStats", () => {
  it("computes pure counts without including any mail text", () => {
    const rows = [
      message("1", "2026-12-12T00:00:00Z", { hasAttachments: true }),
      message("2", "2026-12-11T00:00:00Z", { hasAttachments: false }),
      message("3", "2026-12-10T00:00:00Z", { hasAttachments: true }),
    ];
    const bodies = new Set(["1", "3"]);

    const stats = computePreviewStats(rows, (row) => bodies.has(row.id), 18_400);
    expect(stats).toEqual({
      matched: 3,
      stored: 18_400,
      withBody: 2,
      missingBody: 1,
      withAttachments: 2,
    });
    expect(Object.keys(stats).sort()).toEqual(["matched", "missingBody", "stored", "withAttachments", "withBody"]);
  });

  it("handles empty matches", () => {
    expect(computePreviewStats([], () => false, 42)).toEqual({
      matched: 0,
      stored: 42,
      withBody: 0,
      missingBody: 0,
      withAttachments: 0,
    });
  });
});

describe("sdk helpers in QuickJS", () => {
  it("preserves v1 ui helpers and renders escaped declarative form controls", async () => {
    const source = `
      function render() {
        const v1 = [
          ui.escape('<a & "b">'),
          ui.open('id|1', 'Open <mail>'),
          ui.event('sort', 'Sort'),
          ui.infer('bill', 'id|1', 'Read'),
          ui.action('archive', 'id|1', 'Archive'),
        ].join('|');
        const form = ui.form('add"x',
          ui.input('q', { type: 'search', value: '"hi"', placeholder: 'Find <item>', changeEvent: 'filter', ariaLabel: 'Search' }) +
          ui.input('bad', { type: 'password', value: 'x' }) +
          ui.input('count', { type: 'number', value: 0, min: 0, max: 10, step: 1 }) +
          ui.input('active', { type: 'checkbox', checked: true }) +
          ui.select('status', [{ value: 'all', label: 'All <items>' }, 'paid'], { selected: 'paid', changeEvent: 'status' }) +
          ui.textarea('notes', { value: '<b>note</b>', rows: 3, placeholder: 'Notes' }),
          { className: 'row' }
        );
        return { html: v1 + '||' + form };
      }
    `;
    const out = (await evaluate({
      source,
      arrival: false,
      input: { messages: [], state: {}, event: null, coverage: {}, limits: {} },
    })) as { result: { html: string } };
    const [v1, form] = out.result.html.split("||");

    expect(v1).toBe(
      '&lt;a &amp; &quot;b&quot;&gt;|' +
      '<button data-open="id|1">Open &lt;mail&gt;</button>|' +
      '<button data-event="sort">Sort</button>|' +
      '<button data-task="bill" data-id="id|1">Read</button>|' +
      '<button data-action="archive" data-id="id|1">Archive</button>',
    );
    expect(form).toContain('<form data-event="add&quot;x" class="row">');
    expect(form).toContain('<input type="search" name="q" value="&quot;hi&quot;" placeholder="Find &lt;item&gt;" data-change-event="filter" aria-label="Search">');
    expect(form).toContain('<input type="text" name="bad" value="x">');
    expect(form).toContain('<input type="number" name="count" value="0" min="0" max="10" step="1">');
    expect(form).toContain('<input type="checkbox" name="active" checked>');
    expect(form).toContain('<select name="status" data-change-event="status"><option value="all">All &lt;items&gt;</option><option value="paid" selected>paid</option></select>');
    expect(form).toContain('<textarea name="notes" placeholder="Notes" rows="3">&lt;b&gt;note&lt;/b&gt;</textarea>');
  });
});
