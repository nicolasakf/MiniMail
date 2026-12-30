import { describe, expect, it } from "vitest";

import { parseMailto } from "./mailto";

const emails = (list: { email: string }[]) => list.map((contact) => contact.email);

describe("parseMailto", () => {
  it("reads a bare address", () => {
    expect(parseMailto("mailto:ada@example.com")).toEqual({
      to: [{ name: "", email: "ada@example.com" }],
      cc: [],
      bcc: [],
      pendingText: { to: "", cc: "", bcc: "" },
      subject: "",
      body: "",
    });
  });

  it("reads every field a link can carry, decoded, with line breaks in the body", () => {
    const link = parseMailto(
      "MAILTO:ada@example.com,bo@example.com?to=cy@example.com&cc=dee@example.com&BCC=eve@example.com&subject=Hello%20there&body=One%0D%0ATwo%20%26%20three",
    )!;
    expect(emails(link.to)).toEqual(["ada@example.com", "bo@example.com", "cy@example.com"]);
    expect(emails(link.cc)).toEqual(["dee@example.com"]);
    expect(emails(link.bcc)).toEqual(["eve@example.com"]);
    expect(link.subject).toBe("Hello there");
    expect(link.body).toBe("One\nTwo & three");
  });

  it("keeps a plus sign, names on addresses, and what is not an address", () => {
    const link = parseMailto("mailto:%22Lovelace%2C%20Ada%22%20%3Cada%2Bnews@example.com%3E,nobody?subject=1+1")!;
    expect(link.to).toEqual([{ name: "Lovelace, Ada", email: "ada+news@example.com" }]);
    expect(link.pendingText.to).toBe("nobody");
    expect(link.subject).toBe("1+1");
  });

  it("opens an empty message for a link with no address, and survives broken escapes", () => {
    expect(parseMailto("mailto:")).toMatchObject({ to: [], subject: "" });
    expect(parseMailto("mailto:?subject=100%&body=caf%E9")).toMatchObject({ subject: "100%", body: "caf%E9" });
  });

  it("keeps the subject on one line and ignores fields that would attach or send", () => {
    const link = parseMailto("mailto:a@example.com?subject=Hi%0D%0ABcc:%20x@example.com&attach=/etc/passwd&from=b@example.com")!;
    expect(link.subject).toBe("Hi Bcc: x@example.com");
    expect(link.bcc).toEqual([]);
    expect(Object.keys(link).sort()).toEqual(["bcc", "body", "cc", "pendingText", "subject", "to"]);
  });

  it("is only for mailto links", () => {
    expect(parseMailto("https://example.com")).toBeNull();
    expect(parseMailto("")).toBeNull();
  });
});
