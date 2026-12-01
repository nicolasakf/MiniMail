import { afterEach, describe, expect, it, vi } from "vitest";

import type { Account, MailAction, MailFolder } from "@shared/types";

import { GraphProvider } from "./graph";

const account: Account = {
  id: "acc",
  provider: "outlook",
  email: "me@example.com",
  displayName: "Me",
  auth: "oauth",
  hue: 10,
  outlookKind: "personal",
};

describe("Outlook moves into and out of Spam", () => {
  afterEach(() => vi.unstubAllGlobals());

  /** Runs one action on message m1 and returns what was posted, and the move's result. */
  const act = async (action: MailAction, folder: MailFolder, refuseReport?: "refused" | "dropped") => {
    const posts: Array<[string, unknown]> = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const call = String(input).split("/messages/m1/")[1];
      posts.push([call, JSON.parse(String(init?.body))]);
      if (call === "reportMessage" && refuseReport === "dropped") throw new TypeError("fetch failed");
      if (call === "reportMessage" && refuseReport) {
        return new Response(JSON.stringify({ error: { code: "ErrorInvalidRequest" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ id: "moved" }), { status: 200 });
    });
    const provider = new GraphProvider(account, async () => "tok", undefined, async () => undefined);
    const [result] = await provider.act(action, folder, ["m1"]);
    return { posts, result };
  };

  const report = (verdict: "junk" | "notJunk") => ["reportMessage", { ReportAction: verdict, IsMessageMoveRequested: false }];

  it("reports junk, then moves to Junk Email", async () => {
    const { posts, result } = await act("spam", "inbox");
    expect(posts).toEqual([report("junk"), ["move", { destinationId: "junkemail" }]]);
    expect(result).toMatchObject({ status: "applied", nextId: "moved" });
  });

  it("reports not junk for mail rescued from Spam", async () => {
    expect((await act("unarchive", "spam")).posts).toEqual([report("notJunk"), ["move", { destinationId: "inbox" }]]);
    expect((await act("archive", "spam")).posts).toEqual([report("notJunk"), ["move", { destinationId: "archive" }]]);
  });

  it("reports nothing on other moves", async () => {
    expect((await act("trash", "spam")).posts.map(([call]) => call)).toEqual(["move"]);
    expect((await act("archive", "inbox")).posts.map(([call]) => call)).toEqual(["move"]);
  });

  it("still moves when the report fails", async () => {
    for (const failure of ["refused", "dropped"] as const) {
      const { posts, result } = await act("spam", "inbox", failure);
      expect(posts.map(([call]) => call)).toEqual(["reportMessage", "move"]);
      expect(result.status).toBe("applied");
    }
  });
});
