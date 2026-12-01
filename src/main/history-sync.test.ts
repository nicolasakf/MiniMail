import { describe, expect, it, vi } from "vitest";

import type { MailFolder } from "@shared/types";

import { HISTORY_ADDED_MS, HISTORY_FOLDERS, HistorySync, LIMIT_RETRY_MS, PREVIEW_BATCH } from "./history-sync";
import type { HistoryControl, MailProvider } from "./providers/types";

const failures: string[] = [];
vi.mock("./sync-failures", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./sync-failures")>()),
  reportSyncFailure: (title: string) => void failures.push(title),
}));

function provider(fill: (folder: MailFolder, control: HistoryControl) => Promise<void>) {
  const listed: MailFolder[] = [];
  const value = {
    list: async (folder: MailFolder) => {
      listed.push(folder);
      return [];
    },
    fillHistory: fill,
  } as unknown as MailProvider;
  return { value, listed };
}

describe("HistorySync", () => {
  it("lists and fills every folder, counting up across them, and ends with nothing to show", async () => {
    const seen: [number, number][] = [];
    const { value, listed } = provider(async (_folder, control) => {
      control.progress(0, 10);
      control.progress(10, 10);
    });
    const sync = new HistorySync(
      () => [{ id: "a", provider: value }],
      () => true,
      (state) => void (state.accounts[0] && seen.push([state.accounts[0].done, state.accounts[0].total])),
    );

    await sync.run();

    expect(listed).toEqual(HISTORY_FOLDERS);
    expect(seen.at(-1)).toEqual([HISTORY_FOLDERS.length * 10, HISTORY_FOLDERS.length * 10]);
    expect(sync.state()).toEqual({ accounts: [] });
  });

  it("carries on past a folder that fails, and asks nothing without a network", async () => {
    const { value, listed } = provider(async (folder) => {
      if (folder === "inbox") throw new Error("boom");
    });
    await new HistorySync(() => [{ id: "a", provider: value }], () => true).run();
    expect(listed).toEqual(HISTORY_FOLDERS);
    expect(failures).toEqual(["Could not download older mail (inbox)"]);

    const offline = provider(async () => undefined);
    const sync = new HistorySync(() => [{ id: "a", provider: offline.value }], () => false);
    await sync.run();
    sync.stop();
    expect(offline.listed).toEqual([]);
  });

  it("says an account is downloaded in full only when nothing failed and nothing was cut short", async () => {
    let runs = 0;
    const run = async (fill: (folder: MailFolder, control: HistoryControl) => Promise<void>, online: () => boolean = () => true) => {
      const sync = new HistorySync(() => [{ id: "a", provider: provider(fill).value }], online);
      sync.onRunEnd = () => void (runs += 1);
      await sync.run();
      sync.stop();
      return sync.complete("a");
    };

    expect(await run(async () => undefined)).toBe(true);
    expect(
      await run(async (folder) => {
        if (folder === "inbox") throw new Error("boom");
      }),
    ).toBe(false);
    // The network drops inside one folder and is back before the run ends.
    let online = true;
    expect(
      await run(
        async (folder, control) => {
          if (folder !== "inbox") return;
          online = false;
          control.keepGoing();
          online = true;
        },
        () => online,
      ),
    ).toBe(false);
    expect(runs).toBe(3);
  });

  it("downloads an account added mid-run without waiting for the one already downloading", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const slow = provider(() => new Promise<void>((resolve) => (release = resolve)));
    const added = provider(async () => undefined);
    const accounts = [{ id: "a", provider: slow.value }];
    const sync = new HistorySync(() => accounts, () => true);

    void sync.run();
    await vi.advanceTimersByTimeAsync(0);
    accounts.push({ id: "b", provider: added.value });
    sync.accountAdded();
    // Not at once: the window asks for the first page of the new Inbox before the history lists it.
    expect(added.listed).toEqual([]);
    await vi.advanceTimersByTimeAsync(HISTORY_ADDED_MS);

    expect(added.listed).toEqual(HISTORY_FOLDERS);
    expect(slow.listed).toEqual(["inbox"]);
    sync.stop();
    release();
    vi.useRealTimers();
  });
});

describe("previews of older mail", () => {
  /** A provider whose inbox has `count` messages saved without a preview; `fail` may refuse a batch. */
  function withMissing(count: number, fail: () => Error | undefined = () => undefined) {
    let missing = Array.from({ length: count }, (_, index) => `${count - index}`);
    const batches: string[][] = [];
    const bulk: (boolean | undefined)[] = [];
    const value = {
      list: async () => [],
      fillHistory: async () => undefined,
      previewsMissing: async (folder: MailFolder) => (folder === "inbox" ? [...missing] : []),
      fillPreviews: async (_folder: MailFolder, nativeIds: string[], inBulk?: boolean) => {
        bulk.push(inBulk);
        const error = fail();
        if (error) throw error;
        batches.push(nativeIds);
        missing = missing.filter((id) => !nativeIds.includes(id));
        return nativeIds.length;
      },
    } as unknown as MailProvider;
    return { value, batches, bulk, left: () => missing.length };
  }

  it("downloads every missing preview after the history, newest first, a few at a time", async () => {
    const { value, batches, bulk, left } = withMissing(PREVIEW_BATCH * 2 + 3);
    const seen: boolean[] = [];
    const sync = new HistorySync(
      () => [{ id: "a", provider: value }],
      () => true,
      (state) => void seen.push(state.accounts.some((account) => account.previews)),
    );
    await sync.run();
    await sync.previewsSettled();
    expect(batches.map((batch) => batch.length)).toEqual([PREVIEW_BATCH, PREVIEW_BATCH, 3]);
    expect(batches[0]![0]).toBe(`${PREVIEW_BATCH * 2 + 3}`);
    // Nobody is looking at these, so they never hold up what the person asks for.
    expect(bulk).toEqual([true, true, true]);
    expect(left()).toBe(0);
    expect(seen).toContain(true);
    expect(sync.state()).toEqual({ accounts: [] });
    sync.stop();
  });

  it("waits a day when the server's download limit is used up, then carries on where it was", async () => {
    vi.useFakeTimers();
    let asked = 0;
    let refuse = true;
    const { value, batches, left } = withMissing(PREVIEW_BATCH * 3, () => {
      asked += 1;
      return refuse && asked === 2 ? Object.assign(new Error("Command failed"), { responseText: "Account exceeded command or bandwidth limits." }) : undefined;
    });
    const sync = new HistorySync(() => [{ id: "a", provider: value }], () => true);
    await sync.run();
    await sync.previewsSettled();
    expect(batches).toHaveLength(1);
    expect(sync.limited("a")).toBe(true);

    await sync.run();
    await sync.previewsSettled();
    expect(asked).toBe(2);

    refuse = false;
    vi.advanceTimersByTime(LIMIT_RETRY_MS + 1);
    expect(sync.limited("a")).toBe(false);
    await sync.run();
    await sync.previewsSettled();
    expect(left()).toBe(0);
    sync.stop();
    vi.useRealTimers();
  });
});
