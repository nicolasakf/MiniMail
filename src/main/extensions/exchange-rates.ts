import { z } from "zod";
import { reportWarning } from "../events";

/** One fixed, public request across tabs. No query parameters from the guest or the mail. */
const endpoint = "https://api.frankfurter.dev/v2/rates?base=USD";
const refreshMs = 60 * 60_000;
const retryMs = 5 * 60_000;
const quotes = z.array(z.object({
  date: z.iso.date(), base: z.literal("USD"), quote: z.string().regex(/^[A-Z0-9]+$/), rate: z.number().positive(),
})).nonempty();

export interface ExchangeRates {
  rates: Record<string, number>;
  dates: Record<string, string>;
  status: "sample" | "ready" | "loading" | "offline" | "error";
}

export const sampleRates: ExchangeRates = {
  rates: { USD: 1, BRL: 5, EUR: 0.8, GBP: 0.75 }, dates: {}, status: "sample",
};

export async function fetchRates(): Promise<ExchangeRates> {
  const response = await fetch(endpoint, { signal: AbortSignal.timeout(10_000), redirect: "error", credentials: "omit" });
  if (!response.ok) throw new Error("Frankfurter returned HTTP " + response.status);
  const snapshot: ExchangeRates = { rates: { USD: 1 }, dates: {}, status: "ready" };
  for (const { quote, rate, date } of quotes.parse(await response.json())) {
    snapshot.rates[quote] = rate;
    snapshot.dates[quote] = date;
  }
  return snapshot;
}

/** Refresh only while an approved tab using rates is open. Rendering never waits for a network read. */
export class RateFeed {
  private snapshot: ExchangeRates = { rates: {}, dates: {}, status: "loading" };
  private next = 0;
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly active: () => boolean,
    private readonly ready: () => boolean,
    private readonly changed: () => void,
    private readonly read = fetchRates,
  ) {}

  current(): ExchangeRates {
    return this.ready() ? this.snapshot : { ...this.snapshot, status: "offline" };
  }

  stop() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  refresh(force = false) {
    if (this.running || !this.active() || !this.ready()) return;
    if (!force && this.next > Date.now()) {
      this.schedule();
      return;
    }
    this.stop();
    this.running = true;
    void this.read().then((snapshot) => {
      this.snapshot = snapshot;
      this.next = Date.now() + refreshMs;
    }, (cause) => {
      this.snapshot = { ...this.snapshot, status: "error" };
      this.next = Date.now() + retryMs;
      reportWarning("extensions", "Could not refresh exchange rates", cause);
    }).finally(() => {
      this.running = false;
      if (this.active()) {
        this.schedule();
        this.changed();
      }
    });
  }

  private schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, this.next - Date.now());
    this.timer.unref?.();
  }
}
