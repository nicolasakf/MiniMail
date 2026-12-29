import { describe, expect, it, vi } from "vitest";

import { Mention } from "./mention";

function mention(installed: readonly string[] = ["claude", "cursor"]) {
  const open = vi.fn(async (_url: string) => undefined);
  const service = new Mention({
    installed: (scheme) => installed.includes(scheme),
    open,
  });
  return { service, open };
}

describe("Mention.apps", () => {
  it("lists the installed apps in a fixed order", async () => {
    const { service } = mention(["cursor", "claude"]);
    expect(await service.apps()).toEqual([
      { id: "claude", label: "Claude" },
      { id: "cursor", label: "Grok Build" },
    ]);
  });

  it("is empty when none is installed", async () => {
    expect(await mention([]).service.apps()).toEqual([]);
  });
});

describe("Mention.open", () => {
  it("opens the app's link with the prompt, naming each conversation once", async () => {
    const { service, open } = mention();
    await service.open("claude", ["a|inbox|1", "a|inbox|1", "a|archive|2"]);
    expect(open).toHaveBeenCalledOnce();
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.protocol).toBe("claude:");
    expect(url.searchParams.get("q")).toBe("/minimail thread 'a|inbox|1' 'a|archive|2'");
  });

  it("refuses an app that is not installed, and opens nothing", async () => {
    const { service, open } = mention();
    await expect(service.open("codex", ["a|inbox|1"])).rejects.toThrow("ChatGPT is not installed");
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses too many conversations instead of leaving some out", async () => {
    const { service, open } = mention();
    const ids = Array.from({ length: 400 }, (_, n) => `0b5d7c1e-4f2a-4c1e-9d3b-1a2b3c4d5e6f|inbox|${n}`);
    await expect(service.open("claude", ids)).rejects.toThrow(/Too many conversations for one mention: \d+ fit in a link to Claude, 400 were selected/);
    expect(open).not.toHaveBeenCalled();
  });
});

describe("Mention.search", () => {
  it("opens the app's link with the search prompt", async () => {
    const { service, open } = mention();
    await service.search("claude", "emails from Mark Vasu");
    expect(open).toHaveBeenCalledOnce();
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.protocol).toBe("claude:");
    expect(url.searchParams.get("q")).toBe(
      "/minimail Search my mail for: emails from Mark Vasu. Show the matching conversations in MiniMail with `minimail view`.",
    );
  });

  it("refuses an app that is not installed, and opens nothing", async () => {
    const { service, open } = mention();
    await expect(service.search("codex", "invoices")).rejects.toThrow("ChatGPT is not installed");
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses a search that exceeds the link budget", async () => {
    const { service, open } = mention();
    await expect(service.search("cursor", "x".repeat(9500))).rejects.toThrow("That search is too long to open in Grok Build.");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("Mention.quote", () => {
  it("opens the app with the highlighted text quoted, ready for the person's words after it", async () => {
    const { service, open } = mention();
    await service.quote("claude", "/first line\r\nsecond\u0007 & more\n\nlast\n");
    const url = new URL(open.mock.calls[0]![0]);
    expect(url.protocol).toBe("claude:");
    expect(url.searchParams.get("q")).toBe("> /first line\n> second & more\n>\n> last\n\n");
  });

  it("refuses an app that is not installed, and opens nothing", async () => {
    const { service, open } = mention();
    await expect(service.quote("codex", "hello")).rejects.toThrow("ChatGPT is not installed");
    expect(open).not.toHaveBeenCalled();
  });

  it("refuses a selection too long for the link instead of cutting it", async () => {
    const { service, open } = mention();
    await expect(service.quote("claude", "word ".repeat(3000))).rejects.toThrow("too long to quote in Claude");
    expect(open).not.toHaveBeenCalled();
  });
});

describe("Mention.quote with a draft", () => {
  it("puts the command that reads the draft before the quote", async () => {
    const { service, open } = mention();
    await service.quote("claude", "the passage", "0b5d7c1e-4f2a-4c1e-9d3b-1a2b3c4d5e6f");
    expect(new URL(open.mock.calls[0]![0]).searchParams.get("q")).toBe(
      "/minimail draft show '0b5d7c1e-4f2a-4c1e-9d3b-1a2b3c4d5e6f'\n\nHighlighted in this draft:\n> the passage\n\n",
    );
  });
});
