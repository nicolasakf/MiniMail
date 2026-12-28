import { describe, expect, it } from "vitest";

import { autoLoadsImages, isOwnMail, trustKey, verifyOwnCopy } from "./trust";

describe("autoLoadsImages", () => {
  const trusted = new Set(["news@brand.com"]);

  it("loads for a trusted address whose message was verified, ignoring case", () => {
    expect(autoLoadsImages(trusted, { email: "News@Brand.com" }, true)).toBe(true);
  });

  it("does not load when the message could not be verified, however trusted the address", () => {
    expect(autoLoadsImages(trusted, { email: "news@brand.com" }, false)).toBe(false);
    expect(autoLoadsImages(trusted, { email: "news@brand.com" }, undefined)).toBe(false);
  });

  it("trusts one address, not the whole domain", () => {
    expect(autoLoadsImages(trusted, { email: "other@brand.com" }, true)).toBe(false);
  });

  it("normalizes keys", () => {
    expect(trustKey("  A@B.Com ")).toBe("a@b.com");
  });
});

describe("verifyOwnCopy", () => {
  const sent = { folder: "sent", from: { email: "Me@Work.com" }, authenticated: false };
  const own = ["me@home.com", "me@work.com"];

  it("counts the user's own mail in Sent and Drafts as verified, from any of their accounts", () => {
    expect(verifyOwnCopy(sent, own).authenticated).toBe(true);
    expect(verifyOwnCopy({ ...sent, folder: "drafts", authenticated: undefined }, own).authenticated).toBe(true);
  });

  it("leaves the user's address unverified in other folders, where it may be forged", () => {
    for (const folder of ["inbox", "archive", "spam", "trash"]) {
      expect(verifyOwnCopy({ ...sent, folder }, own).authenticated).toBe(false);
    }
  });

  it("leaves mail from any other address as it was", () => {
    expect(verifyOwnCopy(sent, ["other@work.com"]).authenticated).toBe(false);
  });
});

describe("isOwnMail", () => {
  const own = new Set(["me@work.com"]);

  it("is verified mail from one of the user's accounts", () => {
    expect(isOwnMail(own, { email: "Me@Work.com" }, true)).toBe(true);
  });

  it("is not mail that only claims to be from the user, or comes from someone else", () => {
    expect(isOwnMail(own, { email: "me@work.com" }, false)).toBe(false);
    expect(isOwnMail(own, { email: "me@work.com" }, undefined)).toBe(false);
    expect(isOwnMail(own, { email: "other@work.com" }, true)).toBe(false);
  });
});
