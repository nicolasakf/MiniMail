import { describe, expect, it } from "vitest";

import {
  EMPTY_COMPOSE_LIBRARY,
  defaultSignature,
  signatureFor,
  withDefaultSignature,
  withSignatureUse,
  withSignature,
  withoutSignature,
} from "./compose-library";

const work = { id: "work", name: "Work", html: "<p>Ana, Acme</p>" };
const home = { id: "home", name: "Home", html: "<p>Ana</p>" };
const library = [work, home].reduce(withSignature, EMPTY_COMPOSE_LIBRARY);

describe("the default signature", () => {
  it("is none until one is chosen, and is chosen per account", () => {
    expect(defaultSignature(library, "a")).toBeNull();
    const chosen = withDefaultSignature(library, "a", "home");
    expect(defaultSignature(chosen, "a")).toEqual(home);
    expect(defaultSignature(chosen, "b")).toBeNull();
    expect(defaultSignature(withDefaultSignature(chosen, "a", null), "a")).toBeNull();
  });

  it("lets any account choose any signature, and the same one", () => {
    const chosen = withDefaultSignature(withDefaultSignature(library, "a", "work"), "b", "work");
    expect(defaultSignature(chosen, "a")).toEqual(work);
    expect(defaultSignature(chosen, "b")).toEqual(work);
  });

  it("is none when the chosen signature is gone", () => {
    expect(defaultSignature({ ...library, defaults: { a: "deleted" } }, "a")).toBeNull();
  });

  it("stays the default when it is edited, and goes when it is removed", () => {
    const chosen = withDefaultSignature(library, "a", "work");
    const edited = withSignature(chosen, { ...work, html: "<p>New</p>" });
    expect(edited.signatures).toHaveLength(2);
    expect(defaultSignature(edited, "a")?.html).toBe("<p>New</p>");
    const both = withDefaultSignature(chosen, "b", "work");
    expect(withoutSignature(both, "work")).toEqual({ ...EMPTY_COMPOSE_LIBRARY, signatures: [home] });
    expect(withoutSignature(chosen, "home").defaults).toEqual({ a: "work" });
  });
});

describe("signatureFor", () => {
  const chosen = withDefaultSignature(library, "a", "work");

  it("starts a new message with the default and a reply or forward only when chosen", () => {
    expect(signatureFor(chosen, "a", "new")).toEqual(work);
    for (const mode of ["reply", "replyAll", "forward"] as const) expect(signatureFor(chosen, "a", mode)).toBeNull();
    const replies = withSignatureUse(chosen, "replies", true);
    expect(signatureFor(replies, "a", "reply")).toEqual(work);
    expect(signatureFor(replies, "a", "replyAll")).toEqual(work);
    expect(signatureFor(replies, "a", "forward")).toBeNull();
    expect(signatureFor(withSignatureUse(chosen, "forwards", true), "a", "forward")).toEqual(work);
  });

  it("gives nothing to an account with no default, whatever the choices", () => {
    expect(signatureFor(withSignatureUse(chosen, "replies", true), "b", "reply")).toBeNull();
  });

  it("keeps the choices when a signature is removed", () => {
    expect(withoutSignature(withSignatureUse(chosen, "forwards", true), "work").addTo.forwards).toBe(true);
  });
});
