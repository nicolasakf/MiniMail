import { beforeEach, describe, expect, it, vi } from "vitest";

import type { Draft, MessageSummary } from "@shared/types";

import { dropUnsent, listOutgoing, outgoingInThread, settleOutgoing, startOutgoing } from "./outgoing";

const me = { name: "Me", email: "me@example.com" };
const ana = { name: "Ana", email: "ana@example.com" };
const draft: Draft = { accountId: "a", to: [ana], cc: [], bcc: [], subject: "Re: Plans", text: "Sounds good" };

const message = (id: string, over: Partial<MessageSummary> = {}): MessageSummary => ({
  id,
  accountId: "a",
  folder: "sent",
  threadId: "t",
  from: me,
  to: [ana],
  subject: "Re: Plans",
  snippet: "Sounds good",
  date: new Date().toISOString(),
  unread: false,
  pinned: false,
  answered: false,
  hasAttachments: false,
  signal: "person",
  categoryId: null,
  ...over,
});
const original = message("original", { folder: "inbox", from: ana, to: [me], snippet: "Plans?" });
const send = (id: string, written = "Sounds good") =>
  startOutgoing({ id, repliesTo: "original", from: me, draft, written });
const arrivals = (messages: MessageSummary[]) =>
  outgoingInThread(listOutgoing(), messages).map(({ arrivedAs }) => arrivedAs);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("replies on their way out", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date("2026-07-01T12:00:00Z") });
    for (const { id } of listOutgoing()) {
      settleOutgoing(id, "failed");
      dropUnsent(id);
    }
  });

  it("belongs to the conversation that holds the message it replies to", () => {
    send("one");
    expect(arrivals([original])).toEqual([null]);
    expect(arrivals([message("other", { from: ana })])).toEqual([]);
  });

  it("is recognized when the sent message comes back", () => {
    send("one");
    expect(arrivals([original, message("copy")])).toEqual(["copy"]);
  });

  it("is not taken for an older reply to the same people", () => {
    send("one");
    expect(arrivals([original, message("older", { snippet: "Earlier words", date: ago(5 * 60_000) })])).toEqual([null]);
  });

  it("is recognized by its words when the server's clock is behind", () => {
    send("one");
    expect(arrivals([original, message("copy", { date: ago(3 * 60_000) })])).toEqual(["copy"]);
  });

  it("gives each sent message to one reply only", () => {
    send("one");
    vi.advanceTimersByTime(5_000);
    send("two");
    expect(arrivals([original, message("first")])).toEqual(["first", null]);
  });

  it("keeps one the server refused, whatever else is there, until it is dropped", () => {
    send("one");
    dropUnsent("one");
    settleOutgoing("one", "failed", "Refused");
    expect(arrivals([original, message("copy")])).toEqual([null]);
    dropUnsent("one");
    expect(listOutgoing()).toEqual([]);
  });

  it("replaces the first try with the second", () => {
    send("one");
    settleOutgoing("one", "failed", "Refused");
    send("one");
    expect(listOutgoing().map((reply) => reply.status)).toEqual(["sending"]);
  });
});
