import { describe, expect, it } from "vitest";

import { DefaultMail, type ProtocolApp } from "./default-mail";

function fakeApp(options: { packaged?: boolean; accepts?: boolean } = {}) {
  let registered = false;
  const app: ProtocolApp = {
    isPackaged: options.packaged ?? true,
    isDefaultProtocolClient: () => registered,
    setAsDefaultProtocolClient: () => {
      registered = options.accepts ?? true;
      return registered;
    },
  };
  return app;
}

describe("DefaultMail", () => {
  it("asks macOS and reports the new state", () => {
    const mail = new DefaultMail(fakeApp(), "darwin");
    expect(mail.state()).toEqual({ available: true, isDefault: false });
    expect(mail.makeDefault()).toEqual({ available: true, isDefault: true });
  });

  it("is not offered in a development run, which would register Electron", () => {
    const mail = new DefaultMail(fakeApp({ packaged: false }), "darwin");
    expect(mail.state()).toEqual({ available: false, isDefault: false });
    expect(() => mail.makeDefault()).toThrow("Only the installed app");
  });

  it("says so when macOS refuses", () => {
    expect(() => new DefaultMail(fakeApp({ accepts: false }), "darwin").makeDefault()).toThrow("did not set");
  });

  it("holds links until they are taken, once, and only the newest ten", () => {
    const mail = new DefaultMail(fakeApp(), "darwin");
    expect(mail.receive("https://example.com")).toBe(false);
    for (let index = 0; index < 12; index += 1) expect(mail.receive(`mailto:a${index}@example.com`)).toBe(true);
    const taken = mail.take();
    expect(taken).toHaveLength(10);
    expect(taken[0]!.to[0]!.email).toBe("a2@example.com");
    expect(mail.take()).toEqual([]);
  });
});
