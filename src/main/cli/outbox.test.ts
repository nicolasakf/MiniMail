import { describe, expect, it } from "vitest";

import { CliOutbox } from "./outbox";

const item = (draftId: string) => ({ draftId, subject: draftId, to: ["a@x.test"] });

describe("CliOutbox", () => {
  it("holds a draft while it waits or goes out, and lets it be asked again afterwards", () => {
    const outbox = new CliOutbox();
    expect(outbox.start(item("a"), "waiting")).not.toBeNull();
    expect(outbox.start(item("a"), "waiting")).toBeNull();
    outbox.set("a", "sending");
    expect(outbox.start(item("a"), "waiting")).toBeNull();
    outbox.set("a", "failed", "no");
    outbox.start(item("b"), "waiting");
    expect(outbox.start(item("a"), "waiting")).not.toBeNull();
    // Asked again: it goes to the end, without the old error.
    expect(outbox.list().map((entry) => entry.draftId)).toEqual(["b", "a"]);
    expect(outbox.list(["a"])).toEqual([{ ...item("a"), status: "waiting" }]);
  });

  it("takes back only what still waits for the person", () => {
    const outbox = new CliOutbox();
    const waiting = outbox.start(item("a"), "waiting")!;
    const going = outbox.start(item("b"), "sending")!;
    outbox.withdrawAll();
    expect([waiting.aborted, going.aborted]).toEqual([true, false]);
    expect(outbox.list().map((entry) => entry.status)).toEqual(["withdrawn", "sending"]);
    expect(outbox.withdraw("a")).toBe(false);
    expect(outbox.withdraw("nothing")).toBe(false);
  });

  it("sends one after another, and a failure does not hold up the next", async () => {
    const outbox = new CliOutbox();
    const order: string[] = [];
    let finish: () => void = () => undefined;
    const first = outbox.inTurn(async () => {
      await new Promise<void>((resolve) => (finish = resolve));
      order.push("first");
      throw new Error("refused");
    });
    const second = outbox.inTurn(async () => void order.push("second"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(order).toEqual([]);
    finish();
    await expect(first).rejects.toThrow("refused");
    await second;
    expect(order).toEqual(["first", "second"]);
  });
});
