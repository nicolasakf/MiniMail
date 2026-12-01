import { describe, expect, it, vi } from "vitest";

import type { ConfirmCard } from "@shared/cli-page";

import {
  answerAll,
  answerCard,
  answerRequest,
  askPerson,
  bringRequestsBack,
  confirmRequests,
  currentCard,
  openRequest,
  SEEN_AFTER_MS,
  setRequestsAside,
  showRequestList,
  takeBackRequest,
  waitingRequests,
} from "./cli-confirm";

const card = (title: string): ConfirmCard => ({ action: "invitation", answer: "accept", title, when: null, organizer: null, location: null });
const titleOf = (value: ConfirmCard | null) => (value?.action === "invitation" ? value.title : null);

describe("askPerson", () => {
  it("shows the first card, resolves with what the person answered, and then shows the next", async () => {
    const first = askPerson(card("one"));
    const second = askPerson(card("two"));
    expect(titleOf(currentCard())).toBe("one");
    answerCard("once");
    expect(await first).toBe("once");
    expect(titleOf(currentCard())).toBe("two");
    answerCard("reject");
    expect(await second).toBe("reject");
    expect(currentCard()).toBeNull();
  });

  it("does nothing when there is no card to answer", () => {
    expect(() => answerCard("once")).not.toThrow();
    expect(currentCard()).toBeNull();
  });

  it("keeps each answer with its own card", async () => {
    const a = askPerson(card("a"));
    const b = askPerson(card("b"));
    const c = askPerson(card("c"));
    answerCard("always");
    answerCard("reject");
    answerCard("once");
    expect([await a, await b, await c]).toEqual(["always", "reject", "once"]);
  });
});

const view = () => confirmRequests().view;
const answers = () => confirmRequests().items.map((item) => item.answer);
const idOf = (title: string) => confirmRequests().items.find((item) => titleOf(item.card) === title)!.id;
/** Rejects whatever is left, so a test starts with nothing waiting. */
const clear = () => waitingRequests(confirmRequests()).forEach((item) => answerRequest(item.id, "reject"));

describe("several requests", () => {
  it("answers any of them from the list, keeps the answered ones in place, and starts afresh once none waits", async () => {
    const a = askPerson(card("a"));
    const b = askPerson(card("b"));
    const c = askPerson(card("c"));
    showRequestList();
    answerRequest(idOf("b"), "once");
    expect(await b).toBe("once");
    expect(answers()).toEqual([null, "once", null]);
    expect(view()).toBe("list");
    // Answering the same one again does nothing.
    answerRequest(idOf("b"), "reject");
    expect(answers()).toEqual([null, "once", null]);
    answerRequest(idOf("a"), "reject");
    answerRequest(idOf("c"), "always");
    expect([await a, await c]).toEqual(["reject", "always"]);
    expect(confirmRequests()).toEqual({ items: [], view: "card", openedId: null });
  });

  it("opens a card from the list and goes back to the list once it is answered", async () => {
    void askPerson(card("a"));
    const b = askPerson(card("b"));
    openRequest(idOf("b"));
    expect(titleOf(currentCard())).toBe("b");
    answerCard("once");
    expect(await b).toBe("once");
    expect(view()).toBe("list");
    clear();
  });

  it("waits aside without answering, and comes back as a list, or as the card when one is left", async () => {
    const a = askPerson(card("a"));
    void askPerson(card("b"));
    setRequestsAside();
    // One that arrives meanwhile does not bring the dialog back over what the person is doing.
    void askPerson(card("c"));
    expect(view()).toBe("aside");
    expect(waitingRequests(confirmRequests())).toHaveLength(3);
    bringRequestsBack();
    expect(view()).toBe("list");
    answerRequest(idOf("b"), "reject");
    answerRequest(idOf("c"), "reject");
    setRequestsAside();
    bringRequestsBack();
    expect(view()).toBe("card");
    answerCard("once");
    expect(await a).toBe("once");
  });

  it("sets the others aside when one is opened in the composer", async () => {
    const a = askPerson(card("a"));
    void askPerson(card("b"));
    answerCard("review");
    expect(await a).toBe("review");
    expect(view()).toBe("aside");
    clear();
  });

  it("marks an expired one, and shows the list instead of swapping the card on screen", async () => {
    const a = askPerson(card("a"), 11);
    const b = askPerson(card("b"), 12);
    takeBackRequest(11, "expired");
    expect(await a).toBe("reject");
    expect(answers()).toEqual(["expired", null]);
    expect(view()).toBe("list");
    // A question that is gone already is ignored.
    takeBackRequest(11, "expired");
    takeBackRequest(12, "expired");
    expect(await b).toBe("reject");
    expect(currentCard()).toBeNull();
  });

  it("leaves the card on screen alone when another one expires", async () => {
    void askPerson(card("a"), 21);
    void askPerson(card("b"), 22);
    takeBackRequest(22, "withdrawn");
    expect(view()).toBe("card");
    expect(titleOf(currentCard())).toBe("a");
    clear();
  });

  it("answers a message with the addresses to allow from now on", async () => {
    const a = askPerson(card("a"));
    answerCard({ allow: ["x@y.test"] });
    expect(await a).toEqual({ allow: ["x@y.test"] });
    expect(currentCard()).toBeNull();
  });

  it("allows or rejects all at once, leaving one that arrived too late to have been seen", async () => {
    for (const decision of ["once", "reject"] as const) {
      const a = askPerson(card("a"));
      const b = askPerson(card("b"));
      const later = Date.now() + SEEN_AFTER_MS;
      vi.useFakeTimers({ now: later });
      const late = askPerson(card("late"));
      vi.useRealTimers();
      answerAll(decision, later);
      expect([await a, await b]).toEqual([decision, decision]);
      expect(waitingRequests(confirmRequests()).map((item) => titleOf(item.card))).toEqual(["late"]);
      clear();
      expect(await late).toBe("reject");
    }
  });
});
