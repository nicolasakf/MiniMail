import { describe, expect, it, vi } from "vitest";

import type { MessageSummary } from "@shared/types";
import { dashboardData } from "./dashboard-data";

const noon = new Date(2026, 10, 11, 12).getTime();
const row: MessageSummary = {
  id: "a|inbox|1",
  accountId: "a",
  folder: "inbox",
  threadId: "1",
  from: { name: "Ann", email: "ann@example.com" },
  to: [],
  subject: "Hello",
  snippet: "",
  date: new Date(noon).toISOString(),
  unread: true,
  pinned: false,
  answered: false,
  hasAttachments: false,
  categoryId: null,
  signal: "person",
};

describe("Dashboard data between visits", () => {
  it("does no work offscreen and reuses the same totals and rows on return", () => {
    const project = vi.fn(() => [row]);
    const data = dashboardData(project, () => true, []);
    expect(project).not.toHaveBeenCalled();
    const first = data.summary("today", noon);
    expect(first.stats.total).toBe(1);
    expect(data.summary("today", noon + 5 * 60_000).stats).toBe(first.stats);
    expect(data.messages()).toEqual([row]);
    expect(project).toHaveBeenCalledTimes(1);
  });

  it("updates the range and local day without reading the mail again", () => {
    const project = vi.fn(() => [row]);
    const data = dashboardData(project, () => true, []);
    const midnight = new Date(2026, 10, 12).getTime();
    expect(data.summary("today", midnight - 1).stats.today).toBe(1);
    expect(data.summary("today", midnight).stats.total).toBe(0);
    expect(data.summary("7d", midnight).stats).toMatchObject({ today: 0, yesterday: 1, total: 1 });
    expect(project).toHaveBeenCalledTimes(1);
  });

  it("keeps full conversations for drill-downs while counting only selected received mail", () => {
    const copy = { ...row, id: "a|archive|1", folder: "archive" as const };
    const own = { ...row, id: "a|inbox|2", from: { name: "Me", email: "me@example.com" } };
    const older = { ...row, id: "a|archive|3", folder: "archive" as const, threadId: "3", unlisted: true };
    const project = () => [copy, row, own, older];
    const inbox = dashboardData(project, (m) => m.folder === "inbox", ["me@example.com"]);
    expect(inbox.messages()).toEqual([row, own, older]);
    expect(inbox.summary("all", noon).count).toBe(1);
    const all = dashboardData(project, () => true, ["me@example.com"]);
    expect(all.summary("all", noon).count).toBe(2);
  });
});
