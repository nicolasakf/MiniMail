import { describe, expect, it, vi } from "vitest";

import type { ConfirmCard, PageRequest, PageResult } from "@shared/cli-page";

import { ANSWER_TIMEOUT_MS, askThroughPage } from "./ask";
import { PageGoneError, PageTimeoutError } from "./page-bridge";

const card: ConfirmCard = { action: "invitation", answer: "accept", title: "Review", when: null, organizer: null, location: null };

/** A page whose answers the test gives by hand. */
function setup() {
  const sent: { request: PageRequest; timeoutMs: number | undefined; resolve: (result: PageResult) => void; reject: (error: Error) => void }[] = [];
  const readyAgain: (() => void)[] = [];
  const page = {
    request: (request: PageRequest, timeoutMs?: number) =>
      new Promise<PageResult>((resolve, reject) => sent.push({ request, timeoutMs, resolve, reject })),
    nextReady: (signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        readyAgain.push(resolve);
        signal?.addEventListener("abort", () => resolve());
      }),
  };
  const announce = vi.fn();
  const expired = vi.fn();
  return { ask: askThroughPage({ page, announce, expired }), sent, announce, expired, readyAgain };
}

const message: ConfirmCard = { action: "send", draftId: "d", from: "me@x.test", to: ["a@x.test"], cc: [], bcc: [], subject: "Hi", preview: "", previewHidden: 0, files: [], filesFromCli: false, sendAt: null, newRecipients: ["a@x.test"], canAlways: true };

const answered = (decision: PageResult["decision"]): PageResult => ({ outcome: "applied", count: 0, decision });

describe("askThroughPage", () => {
  it("sends every question to the page at once, each with its own id, and announces only the first", async () => {
    const { ask, sent, announce } = setup();
    const first = ask(card);
    const second = ask(card);
    expect(sent.map((item) => item.request)).toMatchObject([{ kind: "confirm", askId: 1 }, { kind: "confirm", askId: 2 }]);
    expect(sent[0]!.timeoutMs).toBe(ANSWER_TIMEOUT_MS);
    expect(announce).toHaveBeenCalledTimes(1);
    sent[1]!.resolve(answered("once"));
    sent[0]!.resolve(answered("reject"));
    expect([await first, await second]).toEqual(["reject", "once"]);
    // With nothing left open, the next one is announced again.
    void ask(card);
    expect(announce).toHaveBeenCalledTimes(2);
  });

  it("takes an unanswered question back from the page and says nobody answered", async () => {
    const { ask, sent, expired } = setup();
    const answer = ask(card);
    sent[0]!.reject(new PageTimeoutError("late"));
    expect(await answer).toBe("no-answer");
    expect(expired).toHaveBeenCalledWith(card);
    expect(sent[1]!.request).toEqual({ kind: "withdraw", askId: 1, reason: "expired" });
    sent[1]!.resolve({ outcome: "nothing", count: 0 });
  });

  it("passes on any other failure", async () => {
    const { ask, sent, expired } = setup();
    const answer = ask(card);
    sent[0]!.reject(new Error("the window closed"));
    await expect(answer).rejects.toThrow("the window closed");
    expect(expired).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });

  it("lets a message to send wait as long as it takes, and asks again once a closed window is back", async () => {
    const { ask, sent, readyAgain, expired } = setup();
    const answer = ask(message);
    expect(sent[0]!.timeoutMs).toBe(Infinity);
    sent[0]!.reject(new PageGoneError("closed"));
    await vi.waitFor(() => expect(readyAgain).toHaveLength(1));
    // Nothing is asked while there is no page: that would open one.
    expect(sent).toHaveLength(1);
    readyAgain[0]!();
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]!.request).toMatchObject({ kind: "confirm", askId: 2 });
    sent[1]!.resolve(answered("once"));
    expect(await answer).toBe("once");
    expect(expired).not.toHaveBeenCalled();
  });

  it("gives up on another question when the window closes, since a command is waiting for it", async () => {
    const { ask, sent } = setup();
    const answer = ask(card);
    sent[0]!.reject(new PageGoneError("closed"));
    await expect(answer).rejects.toThrow("closed");
  });

  it("takes the card off the page when the request is taken back", async () => {
    const { ask, sent } = setup();
    const stop = new AbortController();
    void ask(message, stop.signal);
    stop.abort();
    expect(sent[1]!.request).toEqual({ kind: "withdraw", askId: 1, reason: "withdrawn" });
  });

  it("opens no window to take back a request while there is none", async () => {
    const { ask, sent, readyAgain } = setup();
    const stop = new AbortController();
    const answer = ask(message, stop.signal);
    sent[0]!.reject(new PageGoneError("closed"));
    await vi.waitFor(() => expect(readyAgain).toHaveLength(1));
    stop.abort();
    expect(await answer).toBe("no-answer");
    expect(sent).toHaveLength(1);
  });
});
