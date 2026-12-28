import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeMessageId } from "@shared/ids";
import type { Account, MessageDetail, MessageSummary } from "@shared/types";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text, "utf8"),
    decryptString: (data: Buffer) => data.toString("utf8"),
  },
}));

import type { Categorizer } from "./categorizer";
import { MailService } from "./service";
import { AccountStore, type AccountSecret } from "./store";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-get-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const id = makeMessageId({ accountId: "a", folder: "inbox", nativeId: "7" });

describe("MailService.attachment", () => {
  const file = { filename: "report.pdf", contentType: "application/pdf", data: Buffer.from("pdf") };
  const setup = () => {
    const service = new MailService(new AccountStore(join(dir, "accounts.json")), {}, async () => undefined, {} as Categorizer);
    const attachment = vi.fn(async () => file);
    vi.spyOn(service as unknown as { providerForId: () => unknown }, "providerForId").mockReturnValue({ attachment });
    return { service, attachment };
  };

  it("shares only overlapping reads of the same message and part", async () => {
    const { service, attachment } = setup();
    const other = makeMessageId({ accountId: "a", folder: "inbox", nativeId: "8" });
    const requests = [
      service.attachment(id, "2"),
      service.attachment(id, "2"),
      service.attachment(id, "3"),
      service.attachment(other, "2"),
    ];
    expect(await Promise.all(requests)).toEqual([file, file, file, file]);
    expect(attachment).toHaveBeenCalledTimes(3);
    await service.attachment(id, "2");
    expect(attachment).toHaveBeenCalledTimes(4);
  });

  it("allows a fresh download after a shared transfer fails", async () => {
    const { service, attachment } = setup();
    attachment.mockRejectedValueOnce(new Error("offline"));
    const results = await Promise.allSettled([service.attachment(id, "2"), service.attachment(id, "2")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(await service.attachment(id, "2")).toBe(file);
    expect(attachment).toHaveBeenCalledTimes(2);
  });
});

describe("MailService.get", () => {
  it("gives an opened message its category, which a provider cannot know", async () => {
    // A provider always answers `categoryId: null`; the answer is the stored one.
    const found = { id, accountId: "a", folder: "inbox", threadId: "t", categoryId: null } as unknown as MessageDetail;
    const categorizer = { label: (rows: MessageSummary[]) => rows.map((row) => ({ ...row, categoryId: "verification-codes" })) } as unknown as Categorizer;
    const service = new MailService(new AccountStore(join(dir, "accounts.json")), {}, async () => undefined, categorizer);
    vi.spyOn(service as unknown as { providerForId: () => unknown }, "providerForId").mockReturnValue({ get: async () => [found] });
    const [opened] = await service.get([id]);
    expect(opened).toMatchObject({ id, categoryId: "verification-codes" });
  });

  it("counts an opened message the account sent as verified", async () => {
    const accounts = new AccountStore(join(dir, "accounts.json"));
    accounts.add({ id: "a", email: "me@work.com" } as Account, {} as AccountSecret);
    const sentId = makeMessageId({ accountId: "a", folder: "sent", nativeId: "7" });
    const found = { id: sentId, accountId: "a", folder: "sent", threadId: "t", from: { name: "", email: "me@work.com" }, authenticated: false };
    const categorizer = { label: (rows: MessageSummary[]) => rows } as unknown as Categorizer;
    const service = new MailService(accounts, {}, async () => undefined, categorizer);
    vi.spyOn(service as unknown as { providerForId: () => unknown }, "providerForId").mockReturnValue({ get: async () => [found] });
    const [opened] = await service.get([sentId]);
    expect(opened?.authenticated).toBe(true);
  });
});
