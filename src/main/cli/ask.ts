import type { ConfirmCard, ConfirmDecision } from "@shared/cli-page";

import { reportError } from "../events";
import { PageGoneError, PageTimeoutError, type PageBridge } from "./page-bridge";

/** How long a question waits for the person while a command is waiting for the answer. */
export const ANSWER_TIMEOUT_MS = 5 * 60_000;

/**
 * Asks the person through the page. Several questions can wait at once, and the page lists them.
 *
 * A message to send waits as long as it takes, since `send` has returned already: when the window closes or
 * reloads it is asked again once there is a page, and `signal` takes it back. The other questions have a command
 * waiting, so they give up after a while and their card is taken back, so it can no longer be answered to no effect.
 */
export function askThroughPage(deps: {
  page: Pick<PageBridge, "request" | "nextReady">;
  /** Tells the person a question is waiting: called for the first of those open at the same time. */
  announce: (card: ConfirmCard) => void;
  /** A question went unanswered. */
  expired: (card: ConfirmCard) => void;
}): (card: ConfirmCard, signal?: AbortSignal) => Promise<ConfirmDecision | "no-answer"> {
  let open = 0;
  let serial = 0;

  const takeBack = (askId: number, reason: "expired" | "withdrawn"): void => {
    deps.page.request({ kind: "withdraw", askId, reason }).catch((cause: unknown) => reportError("cli", "Could not take back a question", cause));
  };

  return async (card, signal) => {
    if (open === 0) deps.announce(card);
    open += 1;
    try {
      const waits = card.action === "send";
      while (!signal?.aborted) {
        const askId = ++serial;
        const onAbort = (): void => takeBack(askId, "withdrawn");
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          const answer = await deps.page.request({ kind: "confirm", card, askId }, waits ? Infinity : ANSWER_TIMEOUT_MS);
          return answer.decision ?? "reject";
        } catch (error) {
          if (error instanceof PageTimeoutError) {
            deps.expired(card);
            takeBack(askId, "expired");
            return "no-answer";
          }
          if (!waits || !(error instanceof PageGoneError)) throw error;
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
        // The window went away with the card on it: ask again when there is a page, without opening one for that.
        await deps.page.nextReady(signal);
      }
      return "no-answer";
    } finally {
      open -= 1;
    }
  };
}
