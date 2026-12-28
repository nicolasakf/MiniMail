import { describe, expect, it } from "vitest";

import {
  MENTION_APP_CHOICES,
  MENTION_APP_IDS,
  MENTION_LINK_BUDGET,
  mentionFit,
  mentionLink,
  mentionPrompt,
  mentionSearchFits,
  mentionSearchPrompt,
  openInLabel,
  parseMentionApp,
  searchInLabel,
} from "./mention";

describe("mentionPrompt", () => {
  it("is the command and the quoted ids, nothing else", () => {
    expect(mentionPrompt(["acc|inbox|42"])).toBe("/minimail thread 'acc|inbox|42'");
    expect(mentionPrompt(["a|inbox|1", "a|archive|2"])).toBe("/minimail thread 'a|inbox|1' 'a|archive|2'");
  });

  it("keeps an id with a quote in it as one word", () => {
    expect(mentionPrompt(["a|inbox|it's"])).toBe("/minimail thread 'a|inbox|it'\\''s'");
  });
});

describe("mentionLink", () => {
  const prompt = "/minimail thread 'a|inbox|1'";
  const text = encodeURIComponent(prompt);

  it("uses the link each app reads", () => {
    expect(mentionLink("claude", prompt)).toBe(`claude://code/new?q=${text}`);
    expect(mentionLink("codex", prompt)).toBe(`codex://threads/new?prompt=${text}`);
    expect(mentionLink("cursor", prompt)).toBe(`cursor://anysphere.cursor-deeplink/prompt?text=${text}`);
    expect(mentionLink("antigravity", prompt)).toBe(`antigravity://open?prompt=${text}`);
  });

  it("gives every app the prompt back unchanged", () => {
    for (const app of MENTION_APP_IDS) {
      const url = new URL(mentionLink(app, prompt));
      expect(url.searchParams.get("q") ?? url.searchParams.get("prompt") ?? url.searchParams.get("text")).toBe(prompt);
    }
  });
});

describe("mentionFit", () => {
  const id = (n: number) => `0b5d7c1e-4f2a-4c1e-9d3b-1a2b3c4d5e6f|inbox|${n}`;

  it("fits a handful of conversations", () => {
    expect(mentionFit([id(1), id(2), id(3)])).toBe(3);
    expect(mentionFit([])).toBe(0);
  });

  it("says how many fit when there are too many, never more than the link can carry", () => {
    const ids = Array.from({ length: 500 }, (_, n) => id(n));
    const fit = mentionFit(ids);
    expect(fit).toBeGreaterThan(20);
    expect(fit).toBeLessThan(500);
    expect(encodeURIComponent(mentionPrompt(ids.slice(0, fit))).length).toBeLessThanOrEqual(MENTION_LINK_BUDGET);
    expect(encodeURIComponent(mentionPrompt(ids.slice(0, fit + 1))).length).toBeGreaterThan(MENTION_LINK_BUDGET);
  });
});

describe("openInLabel", () => {
  it("names the app the click opens", () => {
    expect(openInLabel("Grok Build")).toBe("Open in Grok Build");
  });
});

describe("searchInLabel", () => {
  it("names the app the search runs with", () => {
    expect(searchInLabel("Claude")).toBe("Search with Claude");
  });
});

describe("mentionSearchPrompt", () => {
  it("starts with the skill command, keeps the person's query and asks for minimail view", () => {
    expect(mentionSearchPrompt("  emails from Mark Vasu  ")).toBe(
      "/minimail Search my mail for: emails from Mark Vasu. Show the matching conversations in MiniMail with `minimail view`.",
    );
  });

  it("checks whether a query fits in the link budget", () => {
    expect(mentionSearchFits("emails from Mark Vasu")).toBe(true);
    expect(mentionSearchFits("a".repeat(MENTION_LINK_BUDGET))).toBe(false);
  });
});

describe("MENTION_APP_CHOICES", () => {
  it("names every app", () => {
    expect(MENTION_APP_CHOICES).toBe("Claude, ChatGPT, Grok Build or Antigravity");
  });
});

describe("parseMentionApp", () => {
  it("knows the apps and nothing else", () => {
    expect(parseMentionApp("cursor")).toBe("cursor");
    expect(parseMentionApp("antigravity")).toBe("antigravity");
    expect(parseMentionApp("vscode")).toBeNull();
    expect(parseMentionApp(undefined)).toBeNull();
  });
});
