import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { callSettings, providerOptions } from "./ai-provider";
import { AiRequestStore } from "./ai-request";
import { reportError } from "./events";
import { SettingsFile } from "./settings-file";

vi.mock("./events", () => ({ reportError: vi.fn() }));

let dir: string;
const path = () => join(dir, "settings.json");
const saved = () => JSON.parse(readFileSync(path(), "utf8")) as Record<string, unknown>;
/** As an editor saves it: a later time even within the file system's resolution. */
function handEdit(contents: unknown) {
  writeFileSync(path(), typeof contents === "string" ? contents : JSON.stringify(contents));
  const later = new Date(statSync(path()).mtimeMs + 2_000);
  utimesSync(path(), later, later);
}
const open = () => {
  const file = new SettingsFile(path());
  return { file, store: new AiRequestStore(file.section("aiRequest")) };
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "minimail-ai-request-"));
  vi.mocked(reportError).mockClear();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("AiRequestStore", () => {
  it("adds nothing for a settings.json written before the section existed", () => {
    handEdit({ version: 1, ui: { version: 1 } });
    expect(open().store.snapshot()).toEqual({ sorting: {}, features: {}, completion: {}, tabs: {} });
    expect(reportError).not.toHaveBeenCalled();
  });

  it("uses a hand edit made while the app runs, and keeps it when another section is saved", () => {
    handEdit({ version: 1 });
    const { file, store } = open();
    expect(store.for("completion")).toEqual({});
    handEdit({ version: 1, aiRequest: { completion: { max_tokens: 90 } } });
    expect(store.for("completion")).toEqual({ maxOutputTokens: 90 });

    handEdit({ version: 1, aiRequest: { completion: { seed: 1 } } });
    file.section("ui").write({ version: 1 });
    expect(saved().aiRequest).toEqual({ completion: { seed: 1 } });
  });

  it("leaves out what it cannot use and says it once, without quoting a value", () => {
    handEdit({ version: 1, aiRequest: { features: { temperature: "hot", model: "private/model", topP: 0.2 } } });
    const { store } = open();
    expect(store.for("features")).toEqual({ topP: 0.2 });
    store.for("features");
    expect(reportError).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(reportError).mock.calls[0]![2])).not.toMatch(/hot|private/);
  });

  it("keeps the file of a hand edit that broke it, instead of writing over it", () => {
    handEdit({ version: 1 });
    const { file, store } = open();
    handEdit('{"version": 1, "aiRequest": {');
    expect(store.for("completion")).toEqual({});
    file.section("ui").write({ version: 1 });
    expect(readFileSync(`${path()}.corrupt`, "utf8")).toContain("aiRequest");
    expect(saved()).toMatchObject({ ui: { version: 1 } });
  });

  it("changes the named fields only, replaces another spelling of one, and can take it back", () => {
    handEdit({ version: 1, aiRequest: { completion: { max_tokens: 90, seed: 1 }, note: "mine" } });
    const { store } = open();
    const undo = store.apply({ completion: { maxOutputTokens: 40 } });
    expect(saved().aiRequest).toEqual({ version: 1, completion: { seed: 1, maxOutputTokens: 40 }, note: "mine" });
    expect(undo).toEqual({ completion: { maxOutputTokens: 90 } });
    store.apply(undo);
    expect(store.for("completion")).toEqual({ seed: 1, maxOutputTokens: 90 });
  });

  it("does not write over a section from a newer version", () => {
    handEdit({ version: 1, aiRequest: { version: 2, completion: { seed: 1 } } });
    const { store } = open();
    expect(store.for("completion")).toEqual({});
    expect(() => store.apply({ completion: { seed: 2 } })).toThrow(/newer version/);
  });

  it("gives a tab what it inherits with its own fields on top, and only providerOptions for classification", () => {
    handEdit({
      version: 1,
      aiRequest: {
        sorting: { providerOptions: { gateway: { order: ["a"] } } },
        features: { temperature: 0.1, providerOptions: { gateway: { order: ["b"], tags: ["x"] } } },
        tabs: { t: { temperature: 0.9, providerOptions: { gateway: { order: ["c"], models: ["other/model"] } } } },
      },
    });
    const { store } = open();
    expect(store.forTab("t", "features")).toEqual({ temperature: 0.9, providerOptions: { gateway: { order: ["c"], tags: ["x"], models: ["other/model"] } } });
    expect(store.forTab("t", "sorting")).toEqual({ providerOptions: { gateway: { order: ["c"] } } });
    expect(store.forTab("unknown", "features")).toEqual(store.for("features"));
  });
});

describe("request options", () => {
  const fields = { temperature: 0, reasoning: "high" as const, providerOptions: { gateway: { order: ["bedrock"], zeroDataRetention: false }, openrouter: { provider: { order: ["x"] } } } };

  it("sends gateway options to the Gateway only, with zero data retention on whatever was written", () => {
    expect(providerOptions("vercel", fields)).toEqual({ gateway: { order: ["bedrock"], zeroDataRetention: true } });
    expect(providerOptions("vercel")).toEqual({ gateway: { zeroDataRetention: true } });
    expect(providerOptions("openrouter", fields)).toEqual({ openrouter: { reasoning: { effort: "high" }, provider: { order: ["x"] } } });
    expect(providerOptions("openrouter")).toBeUndefined();
  });

  it("passes the sampling fields to a chat call", () => {
    expect(callSettings("vercel", fields)).toMatchObject({ temperature: 0, reasoning: "high" });
  });
});
