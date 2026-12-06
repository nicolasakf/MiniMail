import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeMessageId } from "@shared/ids";
import type { MessageDetail, MessageSummary } from "@shared/types";

vi.mock("electron", () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(text, "utf8"),
    decryptString: (data: Buffer) => data.toString("utf8"),
  },
}));

import type { Categorizer } from "./categorizer";
import { MailService } from "./service";
import { AccountStore } from "./store";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-get-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const id = makeMessageId({ accountId: "a", folder: "inbox", nativeId: "7" });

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
});
