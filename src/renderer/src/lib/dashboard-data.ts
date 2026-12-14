import {
  buildDashboardStats,
  dropFolderDuplicates,
  receivedMail,
  startOfDay,
  type DashboardRange,
  type DashboardStats,
} from "@shared/dashboard";
import type { MessageSummary } from "@shared/types";

/**
 * Owned by the mailbox, so leaving the charts doesn't lose their totals. A change to the mail
 * or filters replaces this object, but does no work until a chart or drill-down needs it.
 */
export function dashboardData(
  project: () => MessageSummary[],
  include: (message: MessageSummary) => boolean,
  ownAddresses: readonly string[],
) {
  let rows: MessageSummary[] | undefined;
  let received: MessageSummary[] | undefined;
  let last: { range: DashboardRange; day: number; stats: DashboardStats } | undefined;

  const messages = () => (rows ??= dropFolderDuplicates(project()));
  function summary(range: DashboardRange, now: number) {
    received ??= receivedMail(messages().filter(include), ownAddresses);
    const day = startOfDay(now);
    if (!last || last.range !== range || last.day !== day) {
      last = { range, day, stats: buildDashboardStats(received, range, now) };
    }
    return { count: received.length, stats: last.stats };
  }
  return { messages, summary };
}
