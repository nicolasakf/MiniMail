import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchRates, RateFeed, sampleRates } from "./exchange-rates";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("tab exchange rates", () => {
  it("only reads a fixed public table, with dated positive USD quotes", async () => {
    const quote = { date: "2026-12-11", base: "USD", quote: "BRL", rate: 5.2 };
    const get = vi.fn().mockResolvedValueOnce(Response.json([quote]))
      .mockResolvedValueOnce(Response.json([{ ...quote, rate: 0 }]))
      .mockResolvedValueOnce(Response.json([{ ...quote, base: "EUR" }]))
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal("fetch", get);
    expect(await fetchRates()).toEqual({ status: "ready", dates: { BRL: quote.date }, rates: { USD: 1, BRL: 5.2 } });
    expect(get).toHaveBeenCalledWith("https://api.frankfurter.dev/v2/rates?base=USD",
      expect.objectContaining({ credentials: "omit", redirect: "error" }));
    for (let i = 0; i < 3; i++) await expect(fetchRates()).rejects.toThrow();
  });

  it("coalesces renders, refreshes while visible and retains the last good quotes through failures", async () => {
    vi.useFakeTimers();
    let active = false;
    let online = true;
    const read = vi.fn(async () => ({ ...sampleRates, status: "ready" as const }));
    const changed = vi.fn();
    const feed = new RateFeed(() => active, () => online, changed, read);
    feed.refresh();
    active = true;
    online = false;
    feed.refresh();
    expect(feed.current().status).toBe("offline");
    expect(read).not.toHaveBeenCalled();
    online = true;
    feed.refresh();
    feed.refresh();
    expect(feed.current().status).toBe("loading");
    await vi.advanceTimersByTimeAsync(10);
    expect(changed).toHaveBeenCalledOnce();
    expect(feed.current().status).toBe("ready");
    feed.refresh();
    expect(read).toHaveBeenCalledOnce();
    read.mockRejectedValueOnce(new Error("503"));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(feed.current()).toMatchObject({ status: "error", rates: sampleRates.rates });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(feed.current().status).toBe("ready");
    feed.refresh(true);
    await vi.advanceTimersByTimeAsync(10);
    active = false;
    feed.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(read).toHaveBeenCalledTimes(4);
  });
});
