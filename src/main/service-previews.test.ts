import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeMessageId } from "@shared/ids";
import type { MessageSummary } from "@shared/types";

const { reportError } = vi.hoisted(() => ({ reportError: vi.fn() }));
vi.mock("./events", () => ({ reportError, reportWarning: () => undefined, recordAction: () => undefined, recordInfo: () => undefined }));

import type { Categorizer } from "./categorizer";
import { RowStore } from "./row-store";
import { MailService } from "./service";
import { AccountStore } from "./store";

const DAY = 24 * 60 * 60_000;
const plain = {
  isEncryptionAvailable: () => true,
  encryptString: (text: string) => Buffer.from(text, "utf8"),
  decryptString: (data: Buffer) => data.toString("utf8"),
};

const row = (nativeId: string): MessageSummary => ({
  id: makeMessageId({ accountId: "a", folder: "inbox", nativeId }),
  accountId: "a",
  folder: "inbox",
  threadId: `t${nativeId}`,
  from: { name: "Ann", email: "ann@example.com" },
  to: [],
  subject: `Message ${nativeId}`,
  snippet: "",
  partial: true,
  date: "2026-01-01T00:00:00.000Z",
  unread: false,
  pinned: false,
  answered: false,
  hasAttachments: false,
  categoryId: null,
  signal: "person",
});

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-previews-"));
  reportError.mockClear();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 1));
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** A service whose server gives the preview of every message not in `missing`. */
function setup() {
  const rows = new RowStore(null, plain);
  rows.put("a", "inbox", [row("1"), row("2")]);
  const missing = new Set(["1"]);
  const fillPreviews = vi.fn(async (_folder: string, ids: string[]) => {
    const found = ids.filter((id) => !missing.has(id));
    rows.put("a", "inbox", found.map((id) => ({ ...row(id), partial: undefined, snippet: "hello" })));
    return found.length;
  });
  const service = new MailService(new AccountStore(join(dir, "accounts.json")), {}, async () => undefined, {} as Categorizer, rows);
  vi.spyOn(service as unknown as { providerForId: () => unknown }, "providerForId").mockReturnValue({ fillPreviews });
  const sort = () => service.sortPreviews([row("1").id, row("2").id]);
  return { service, rows, missing, fillPreviews, sort };
}

describe("previews a sort needs", () => {
  it("asks again for a missing preview only after 24 hours, on its own", async () => {
    const { fillPreviews, sort, missing } = setup();
    const first = await sort();
    expect(first.map((found) => Boolean(found.partial))).toEqual([true, false]);

    vi.advanceTimersByTime(DAY - 1);
    await sort();
    expect(fillPreviews).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    missing.clear();
    expect((await sort()).map((found) => Boolean(found.partial))).toEqual([false, false]);
    expect(fillPreviews.mock.calls[1]?.[1]).toEqual(["1"]);
  });

  it("logs an error and gives up on the sixth failure, until a new sort", async () => {
    const { service, fillPreviews, sort } = setup();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await sort();
      vi.advanceTimersByTime(DAY);
    }
    expect(reportError).not.toHaveBeenCalled();
    expect(service.previewGivenUp(row("1").id)).toBe(false);

    await sort();
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(service.previewGivenUp(row("1").id)).toBe(true);

    vi.advanceTimersByTime(DAY);
    await sort();
    expect(fillPreviews).toHaveBeenCalledTimes(6);

    service.forgetPreviewFailures();
    await sort();
    expect(fillPreviews).toHaveBeenCalledTimes(7);
  });

  it("does not count a failure while offline or over the download limit", async () => {
    const { service, rows, sort } = setup();
    service.downloads = { ...service.downloads, online: () => false };
    await sort();
    expect(rows.previewFailure("a", "inbox", "1")).toBeUndefined();

    service.downloads = { ...service.downloads, online: () => true, limited: () => true };
    await sort();
    expect(rows.previewFailure("a", "inbox", "1")).toBeUndefined();
  });
});
