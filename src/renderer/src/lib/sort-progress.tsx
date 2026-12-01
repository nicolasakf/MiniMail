import { toast } from "@/lib/toast";

import { accountLabel } from "@shared/accounts";
import { DEFAULT_RANGE, type SortRange } from "@shared/sort-range";
import { SORT_FOLDERS, type Account, type SortFolder, type SortProgress } from "@shared/types";

import { api } from "./api";

const TOAST_ID = "sort-mail-again";
const POLL_MS = 600;
/** Gives up watching (not sorting) after this long, so a stuck run cannot leave a toast spinning forever. */
const WATCH_LIMIT_MS = 10 * 60_000;

let watching = false;
/** What the toast says while it follows the sort asked for last. */
let title = "";
/** The person pressed Stop: the toast then says so and is left to say it. */
let stopped = false;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const plural = (count: number) => `${count} conversation${count === 1 ? "" : "s"}`;

function Bar({ label, done, total }: { label: string; done: number; total: number }) {
  const percent = total === 0 ? 0 : Math.min(100, Math.round((done / total) * 100));
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className="min-w-0 truncate text-foreground">{label}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">
          {done} / {total}
        </span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={done}
        className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${percent}%` }} />
      </div>
    </div>
  );
}

/** One bar per account, in the order the accounts are listed in the app. */
function Bars({ progress, accounts }: { progress: SortProgress; accounts: Account[] }) {
  const order = new Map(accounts.map((account, index) => [account.id, index]));
  const rows = [...progress.accounts].sort(
    (a, b) => (order.get(a.accountId) ?? accounts.length) - (order.get(b.accountId) ?? accounts.length),
  );
  return (
    <div className="mt-2 w-full space-y-2.5">
      {rows.map((row) => {
        const account = accounts.find((candidate) => candidate.id === row.accountId);
        return (
          <Bar
            key={row.accountId}
            label={account ? accountLabel(account) : "Account"}
            done={row.done}
            total={row.total}
          />
        );
      })}
    </div>
  );
}

/** Gives up the unfinished sort. */
export async function stopSorting(): Promise<void> {
  try {
    stopped = true;
    await api.categories.stopSorting();
    toast.info("Sorting stopped", { id: TOAST_ID, description: undefined, action: undefined, duration: 4000 });
  } catch (error) {
    toast.error(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Starts "sort mail again" and keeps one toast up to date with how far it has got, then
 * replaces it with the outcome. Each account gets its own bar. A total is what has been found
 * to sort so far: it can grow while older mail is still downloading. The sort goes on in the
 * background when the toast is closed or gives up watching; `folders` picks which folders
 * (Inbox, Archive, Spam, Trash) are sorted, and `unsortedOnly` leaves sorted mail alone.
 */
export async function sortMailAgain(
  range: SortRange = DEFAULT_RANGE,
  folders: SortFolder[] = [...SORT_FOLDERS],
  unsortedOnly = false,
): Promise<void> {
  stopped = false;
  try {
    await api.categories.reclassify({ range, folders, unsortedOnly });
  } catch (error) {
    toast.error(error instanceof Error ? error.message : String(error));
    return;
  }
  title = unsortedOnly ? "Sorting your unsorted mail…" : "Sorting your mail again…";
  // A second click restarts the run in the main process; the loop below already follows it.
  if (watching) return;
  watching = true;

  const stop = { label: "Stop", onClick: () => void stopSorting() };
  toast.loading(title, { id: TOAST_ID, duration: Infinity, action: stop });
  const startedAt = Date.now();
  const done = { id: TOAST_ID, description: undefined, action: undefined };
  try {
    const accounts = await api.accounts.list().catch((): Account[] => []); // expected: recorded by the main process
    while (Date.now() - startedAt < WATCH_LIMIT_MS) {
      await sleep(POLL_MS);
      const { ai } = await api.categories.get();

      if (!ai.configured) {
        toast.info("Add an AI key in Categories to sort mail.", { ...done, duration: 5000 });
        return;
      }
      const progress = ai.sorting;
      // Nothing left to follow: stopped, or the main process was restarted.
      if (!progress && !ai.job) {
        if (!stopped) toast.dismiss(TOAST_ID);
        return;
      }
      if (!progress) continue;
      if (progress.finished) {
        if (progress.total === 0) toast.info("Nothing to sort.", { ...done, duration: 4000 });
        else toast.success(`Sorted ${plural(progress.done)}`, { ...done, duration: 4000 });
        return;
      }
      if (progress.error) {
        toast.error(`Sorting paused after ${progress.done} of ${progress.total}`, {
          ...done,
          description: `${progress.error} It tries again later.`,
          duration: 8000,
        });
        return;
      }
      toast.loading(progress.total > 0 ? title : `${title} waiting for your mail`, {
        id: TOAST_ID,
        duration: Infinity,
        action: stop,
        description: progress.total > 0 ? <Bars progress={progress} accounts={accounts} /> : undefined,
      });
    }
    toast.dismiss(TOAST_ID);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : String(error), done);
  } finally {
    watching = false;
  }
}
