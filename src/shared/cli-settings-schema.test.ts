import { describe, expect, it } from "vitest";

import { ASK_COMMANDS, DEFAULT_CLI_SETTINGS, normalizeTrustedSender, type CliSettings } from "./cli";
import { cliSettingsSchema } from "./schemas";

describe("what the CLI page saves", () => {
  it("keeps the mode of every ask-first command, so none is lost on the way to the file", () => {
    const chosen: CliSettings = { ...DEFAULT_CLI_SETTINGS, enabled: true, ask: { ...DEFAULT_CLI_SETTINGS.ask, code: "always", send: "off", delete: "off", "save-attachment": "off" } };
    const parsed = cliSettingsSchema.parse(chosen);
    expect(parsed.ask).toEqual(chosen.ask);
    expect(Object.keys(parsed.ask).sort()).toEqual([...ASK_COMMANDS].sort());
  });

  it("does not take \"always\" for deleting or saving a file", () => {
    for (const command of ["delete", "save-attachment"] as const) {
      expect(cliSettingsSchema.safeParse({ ...DEFAULT_CLI_SETTINGS, ask: { ...DEFAULT_CLI_SETTINGS.ask, [command]: "always" } }).success).toBe(false);
    }
  });

  it("takes trusted senders that are addresses, as they are kept, and nothing else", () => {
    expect(cliSettingsSchema.safeParse({ ...DEFAULT_CLI_SETTINGS, trustedSenders: ["anna@example.com"] }).success).toBe(true);
    for (const bad of [["@example.com"], ["Anna@Example.com"], ["nonsense"], [7]]) {
      expect(cliSettingsSchema.safeParse({ ...DEFAULT_CLI_SETTINGS, trustedSenders: bad }).success, JSON.stringify(bad)).toBe(false);
    }
    expect(cliSettingsSchema.safeParse({ ...DEFAULT_CLI_SETTINGS, trustedSenders: Array.from({ length: 201 }, (_, index) => `u${index}@example.com`) }).success).toBe(false);
  });
});

describe("normalizeTrustedSender", () => {
  it("takes an address in lower case, and refuses a domain", () => {
    expect(normalizeTrustedSender(" Anna@Example.com ")).toEqual({ value: "anna@example.com" });
    expect(normalizeTrustedSender("@example.com")).toMatchObject({ error: expect.stringContaining("not a whole domain") });
    expect(normalizeTrustedSender("anna")).toMatchObject({ error: expect.stringContaining("not an address") });
  });
});
