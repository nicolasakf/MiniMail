import { describe, expect, it, vi } from "vitest";

import type { Account, MessageDetail, MessageSummary } from "@shared/types";

// The sanitizer needs a browser; here it only has to be seen being used.
vi.mock("./email-html", () => ({ sanitizeEmailHtml: (html: string) => html.replace(/<script>.*<\/script>/g, "") }));

import { buildReplySeed, forwardFilesProblem, loadForwardFiles, withForwardFiles, composeText, formatRecipients, parseRecipients } from "./compose";
import { groupThreads } from "@shared/threads";

import { formatListTime, initialsOf, normalizeSubject, senderHue, threadContacts } from "./format";
import { applyOptimistic } from "./optimistic";

function summary(id: string, overrides: Partial<MessageSummary> = {}): MessageSummary {
  return {
    id,
    accountId: "a",
    folder: "inbox",
    threadId: id,
    from: { name: "Sam", email: "sam@x.com" },
    to: [],
    subject: "Hi",
    snippet: "",
    date: new Date(2026, 10, 9, 12).toISOString(),
    unread: true,
    pinned: false,
    answered: false,
    hasAttachments: false,
    signal: "person",
    categoryId: null,
    ...overrides,
  };
}

describe("applyOptimistic", () => {
  const rows = [summary("1"), summary("2"), summary("3", { pinned: true })];

  it("removes moved or deleted rows", () => {
    expect(applyOptimistic(rows, "archive", new Set(["1", "2"]), "inbox").map((m) => m.id)).toEqual(["3"]);
    expect(applyOptimistic(rows, "trash", new Set(["3"]), "inbox")).toHaveLength(2);
  });

  it("patches read and pin flags in place", () => {
    const read = applyOptimistic(rows, "markRead", new Set(["1"]), "inbox");
    expect(read.find((m) => m.id === "1")?.unread).toBe(false);
    expect(read.find((m) => m.id === "2")?.unread).toBe(true);
    expect(applyOptimistic(rows, "pin", new Set(["1"]), "inbox").find((m) => m.id === "1")?.pinned).toBe(true);
  });

  it("drops a row from the Pinned view when it is unpinned", () => {
    expect(applyOptimistic(rows, "unpin", new Set(["3"]), "pinned").map((m) => m.id)).toEqual(["1", "2"]);
    expect(applyOptimistic(rows, "unpin", new Set(["3"]), "inbox").find((m) => m.id === "3")?.pinned).toBe(false);
  });
});

describe("recipients", () => {
  it("parses plain, named and mixed lists", () => {
    const { contacts, invalid } = parseRecipients('a@x.com, Bob Stone <b@y.com>; "Cy, Jr" <c@z.com>\nnot-an-address');
    expect(contacts).toEqual([
      { name: "", email: "a@x.com" },
      { name: "Bob Stone", email: "b@y.com" },
      { name: "Cy, Jr", email: "c@z.com" },
    ]);
    expect(invalid).toEqual(["not-an-address"]);
  });

  it("round-trips through formatRecipients", () => {
    const text = formatRecipients([
      { name: "", email: "a@x.com" },
      { name: "Bob", email: "b@y.com" },
    ]);
    expect(text).toBe("a@x.com, Bob <b@y.com>");
    expect(parseRecipients(text).contacts).toHaveLength(2);
  });
});

describe("buildReplySeed", () => {
  const accounts: Account[] = [
    { id: "a", provider: "gmail", email: "me@x.com", displayName: "Me", auth: "oauth", hue: 1 },
  ];
  const message: MessageDetail = {
    ...summary("m1", {
      from: { name: "Sam", email: "sam@x.com" },
      to: [
        { name: "Me", email: "me@x.com" },
        { name: "Pat", email: "pat@x.com" },
      ],
      subject: "Plans",
    }),
    cc: [{ name: "Lee", email: "lee@x.com" }],
    replyTo: null,
    messageId: "<m1@x.com>",
    references: ["<root@x.com>"],
    html: null,
    text: "Line one\nLine two",
    attachments: [],
  };

  it("replies to the sender with a quoted body and Re: subject", () => {
    const seed = buildReplySeed(message, "reply", accounts);
    expect(seed.to).toEqual([{ name: "Sam", email: "sam@x.com" }]);
    expect(seed.subject).toBe("Re: Plans");
    expect(seed.body).toBe("");
    expect(seed.quoted).toContain("> Line one\n> Line two");
    expect(composeText(seed.body, seed.quoted)).toMatch(/^\n\nOn .* wrote:\n> Line one/);
    expect(seed.inReplyTo).toMatchObject({ messageId: "<m1@x.com>", mode: "reply" });
  });

  it("replying to a message the user wrote goes to its recipients, not back to the user", () => {
    const mine: MessageDetail = {
      ...message,
      from: { name: "Me", email: "me@x.com" },
      to: [{ name: "Sam", email: "sam@x.com" }],
      cc: [],
    };
    expect(buildReplySeed(mine, "reply", accounts).to).toEqual([{ name: "Sam", email: "sam@x.com" }]);
    expect(buildReplySeed(mine, "replyAll", accounts).to.map((c) => c.email)).toEqual(["sam@x.com"]);
  });

  it("reply-all drops the user's own address and keeps others", () => {
    const seed = buildReplySeed(message, "replyAll", accounts);
    expect(seed.to.map((c) => c.email)).toEqual(["sam@x.com", "pat@x.com"]);
    expect(seed.cc.map((c) => c.email)).toEqual(["lee@x.com"]);
  });

  it("does not stack Re: prefixes and prefixes forwards with Fwd:", () => {
    expect(buildReplySeed({ ...message, subject: "Re: Plans" }, "reply", accounts).subject).toBe("Re: Plans");
    const forward = buildReplySeed(message, "forward", accounts);
    expect(forward.subject).toBe("Fwd: Plans");
    expect(forward.to).toEqual([]);
    expect(forward.body).toContain("Forwarded message");
    expect(forward.forwarded).toBeUndefined();
  });

  it("attaches the original's files to a forward only when they are chosen, and says the list is complete", async () => {
    const listed = [{ id: "2", filename: "a.pdf", contentType: "application/pdf", size: 3 }];
    const files = await loadForwardFiles({ id: "m1", attachments: listed }, async (messageId, id) => ({
      filename: `${messageId}-${id}.pdf`,
      contentType: "application/pdf",
      contentBase64: "AAAA",
    }));
    const seed = buildReplySeed({ ...message, attachments: listed }, "forward", accounts);
    expect(seed.attachments).toBeUndefined();
    expect(withForwardFiles(seed, files).attachments?.map((file) => file.filename)).toEqual(["m1-2.pdf"]);
    expect(withForwardFiles(seed, files).inReplyTo).toMatchObject({ mode: "forward", ownFiles: true });
    const without = withForwardFiles(seed, []);
    expect(without.attachments).toBeUndefined();
    expect(without.inReplyTo?.ownFiles).toBe(true);
  });

  it("says when the original's files are too much for one message", () => {
    const file = (size: number) => ({ id: "2", filename: "a.bin", contentType: "application/octet-stream", size });
    expect(forwardFilesProblem([file(1000)])).toBeNull();
    expect(forwardFilesProblem([file(30 * 1024 * 1024)])).toContain("at most");
    expect(forwardFilesProblem(Array.from({ length: 26 }, () => file(1)))).toContain("at most 25");
  });

  it("keeps the HTML of a forwarded message apart from the body, sanitized", () => {
    const forward = buildReplySeed({ ...message, html: "<table><tr><td>Hi</td></tr></table><script>x()</script>" }, "forward", accounts);
    expect(forward.body).toBe("");
    expect(forward.forwarded).toMatchObject({
      html: "<table><tr><td>Hi</td></tr></table>",
      text: "Line one\nLine two",
      from: { email: "sam@x.com" },
    });
    expect(forward.forwarded?.header).toContain("Subject: Plans");
  });
});

describe("format helpers", () => {
  const now = new Date(2026, 10, 9, 15);
  it("shows a clock time today and a short date otherwise", () => {
    expect(formatListTime(new Date(2026, 10, 9, 12, 31).toISOString(), now)).toMatch(/12:31\s?PM/);
    expect(formatListTime(new Date(2026, 10, 8, 12).toISOString(), now)).toBe("Nov 8");
    expect(formatListTime(new Date(2025, 10, 8, 12).toISOString(), now)).toBe("Nov 8, 2025");
  });

  it("strips stacked reply and forward prefixes from subjects", () => {
    expect(normalizeSubject("Re: Re: FWD: Plans")).toBe("Plans");
    expect(normalizeSubject("Reorganizing the office")).toBe("Reorganizing the office");
    expect(normalizeSubject("Re:")).toBe("Re:");
  });

  it("derives initials and a stable hue", () => {
    expect(initialsOf({ name: "Samantha Reed", email: "s@x.com" })).toBe("SR");
    expect(initialsOf({ name: "", email: "yunwei@x.com" })).toBe("Y");
    expect(senderHue("a@x.com")).toBe(senderHue("a@x.com"));
  });
});

describe("threadContacts", () => {
  const at = (hour: number) => new Date(2026, 10, 9, hour).toISOString();
  it("lists everyone who wrote, newest first, without the user's own addresses", () => {
    const [thread] = groupThreads([
      summary("1", { threadId: "t", from: { name: "Ann", email: "ann@a.com" }, date: at(9) }),
      summary("2", { threadId: "t", from: { name: "Me", email: "me@x.com" }, date: at(10) }),
      summary("3", { threadId: "t", from: { name: "Bob", email: "BOB@b.com" }, date: at(11) }),
      summary("4", { threadId: "t", from: { name: "Ann again", email: "ann@a.com" }, date: at(12) }),
    ]);
    expect(threadContacts(thread!, ["Me@x.com"]).map((c) => c.email)).toEqual(["ann@a.com", "BOB@b.com"]);
  });
  it("falls back to the newest sender when only the user wrote", () => {
    const [thread] = groupThreads([summary("1", { from: { name: "Me", email: "me@x.com" } })]);
    expect(threadContacts(thread!, ["me@x.com"]).map((c) => c.email)).toEqual(["me@x.com"]);
  });
  it("is with the recipients when only the user wrote, as in Sent", () => {
    const [thread] = groupThreads([
      summary("1", { threadId: "t", from: { name: "Me", email: "me@x.com" }, to: [{ name: "Ann", email: "ann@a.com" }], date: at(9) }),
      summary("2", { threadId: "t", from: { name: "Me", email: "me@x.com" }, to: [{ name: "Bob", email: "bob@b.com" }, { name: "Ann", email: "ann@a.com" }], date: at(10) }),
    ]);
    expect(threadContacts(thread!, ["me@x.com"]).map((c) => c.email)).toEqual(["bob@b.com", "ann@a.com"]);
  });
});
