/**
 * Accounts that cannot be pushed to (Outlook), or whose push connection is down, are polled this
 * often. The rest rely on the server and only get the slow safety refresh below.
 */
export const POLL_INTERVAL_MS = 15_000;
/** Refresh at least this often even when every account is pushing, in case a push was missed. */
export const SAFETY_POLL_MS = 5 * 60_000;
/**
 * After the computer wakes, the network is often "up" before names resolve and connections open,
 * so a refresh right away only fails. Wait this long first.
 */
export const RESUME_GRACE_MS = 5_000;
/**
 * Awake this long with the timer on time is a real wake, even if the system never said so. A Mac
 * that wakes by itself goes back to sleep within seconds, well under this.
 */
export const AWAKE_ANYWAY_MS = 5 * 60_000;

/**
 * Decides when MiniMail asks the accounts for new mail on its own (the timer, the window coming
 * to the front). Offline, or just after waking, every request would only time out and log an
 * error, so it waits; the first chance after the network is back refreshes at once.
 *
 * Nothing is asked from "suspend" until a real wake. With the lid closed a Mac still wakes by
 * itself for a few seconds at a time: timers run, but a request begun then is cut off by the next
 * sleep. macOS sends "resume" only for a real wake, not for these.
 */
export class Polling {
  /** What is on screen may be out of date: something wanted a refresh and could not have one. */
  private stale = false;
  private lastRefresh: number;
  private resumedAt = Number.NEGATIVE_INFINITY;
  private online = true;
  private asleep = false;
  private lastTick = Number.NEGATIVE_INFINITY;
  /** Since when the timer has been on time: reset by a sleep and by a late tick. */
  private steadySince = 0;

  constructor(
    private readonly now: () => number = Date.now,
    /** Called once each time the network goes away or comes back. */
    private readonly onNetwork: (online: boolean) => void = () => undefined,
    /** Called once each time the computer goes to sleep or really wakes. */
    private readonly onSleep: (asleep: boolean) => void = () => undefined,
  ) {
    this.lastRefresh = now();
  }

  /** A refresh was sent, by whichever route (the timer, a push from a server). */
  refreshed(): void {
    this.lastRefresh = this.now();
    this.stale = false;
  }

  /** False while the computer sleeps, including the moments it wakes by itself to sleep again. */
  get awake(): boolean {
    return !this.asleep;
  }

  /** Whether what must not be cut off (a scheduled send) can start now. Unlike `tick`, it changes nothing. */
  ready(online: boolean): boolean {
    return !this.asleep && online && this.now() - this.resumedAt >= RESUME_GRACE_MS;
  }

  /** The computer is going to sleep. */
  suspended(): void {
    this.stale = true;
    this.steadySince = this.now();
    if (this.asleep) return;
    this.asleep = true;
    this.onSleep(true);
  }

  /** The computer woke up: what was loaded before is old, and the network needs a moment. */
  resumed(): void {
    this.woke();
    this.stale = true;
    this.resumedAt = this.now();
  }

  /** Someone is evidently there (the screen was unlocked, the window came to the front). */
  woke(): void {
    if (!this.asleep) return;
    this.asleep = false;
    this.stale = true;
    this.onSleep(false);
  }

  /** A server pushed a change. False while asleep: the refresh is then owed to the first tick after waking. */
  pushed(): boolean {
    if (this.asleep) this.stale = true;
    return !this.asleep;
  }

  /** The timer fired. True when accounts should be asked for new mail now. */
  tick(online: boolean, allPushing: boolean): boolean {
    this.noticeMissedWake();
    if (!this.allowed(online)) return false;
    if (this.stale || !allPushing || this.now() - this.lastRefresh >= SAFETY_POLL_MS) return true;
    return false;
  }

  /** The window came to the front. True when it may refresh; if not, the next tick does. */
  focused(online: boolean): boolean {
    this.woke();
    if (this.allowed(online)) return true;
    this.stale = true;
    return false;
  }

  /** A "resume" that never arrived must not stop mail from being checked for good. */
  private noticeMissedWake(): void {
    const now = this.now();
    if (now - this.lastTick > 2 * POLL_INTERVAL_MS) this.steadySince = now;
    this.lastTick = now;
    if (this.asleep && now - this.steadySince >= AWAKE_ANYWAY_MS) this.woke();
  }

  /** Whether a request can work right now; remembers that a refresh is owed when it cannot. */
  private allowed(online: boolean): boolean {
    if (this.asleep) {
      this.stale = true;
      return false;
    }
    if (online !== this.online) {
      this.online = online;
      this.onNetwork(online);
    }
    if (!online) {
      this.stale = true;
      return false;
    }
    if (this.now() - this.resumedAt < RESUME_GRACE_MS) {
      this.stale = true;
      return false;
    }
    return true;
  }
}
