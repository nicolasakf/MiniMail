import { describe, expect, it } from "vitest";

import { opensWithAttribution, splitQuotedText } from "./quoted-history";

describe("splitQuotedText", () => {
  it("folds a reply's quote with its attribution line", () => {
    const text = "Sounds good, see you then.\n\nOn Mon, Dec 1, 2026 at 10:00 AM Ann <ann@example.com> wrote:\n> Are you free on Friday?\n> Let me know.\n";
    expect(splitQuotedText(text)).toEqual({
      text: "Sounds good, see you then.",
      quoted: "On Mon, Dec 1, 2026 at 10:00 AM Ann <ann@example.com> wrote:\n> Are you free on Friday?\n> Let me know.",
    });
  });

  it("takes an attribution wrapped onto two lines", () => {
    const text = "Yes.\n\nOn Mon, Dec 1, 2026 at 10:00 AM Ann Example\n<ann@example.com> wrote:\n> Friday?";
    expect(splitQuotedText(text)?.quoted).toBe("On Mon, Dec 1, 2026 at 10:00 AM Ann Example\n<ann@example.com> wrote:\n> Friday?");
    expect(splitQuotedText(text)?.text).toBe("Yes.");
  });

  it("reads the attribution in other languages", () => {
    const text = "Oui.\n\nLe 1 déc. 2026 à 10:00, Ann a écrit :\n> Vendredi ?";
    expect(splitQuotedText(text)?.text).toBe("Oui.");
  });

  it("keeps blank lines inside the quote with it", () => {
    const text = "Thanks.\n\nOn Tue, Ann wrote:\n> one\n>\n> two\n\n> three";
    expect(splitQuotedText(text)?.text).toBe("Thanks.");
    expect(splitQuotedText(text)?.quoted).toBe("On Tue, Ann wrote:\n> one\n>\n> two\n\n> three");
  });

  it("folds quoted lines that have no attribution", () => {
    expect(splitQuotedText("Agreed.\n> the plan\n> is fine")).toEqual({ text: "Agreed.", quoted: "> the plan\n> is fine" });
  });

  it("folds an Outlook original message to the end", () => {
    const text = "Done.\n\n-----Original Message-----\nFrom: Ann\nSent: Monday\nSubject: Plan\n\nPlease review.";
    expect(splitQuotedText(text)).toEqual({
      text: "Done.",
      quoted: "-----Original Message-----\nFrom: Ann\nSent: Monday\nSubject: Plan\n\nPlease review.",
    });
  });

  it("folds an Outlook header block under a rule", () => {
    const text = "Done.\n\n________________________________\nFrom: Ann\nSent: Monday\n\nPlease review.";
    expect(splitQuotedText(text)?.text).toBe("Done.");
  });

  it("leaves a reply written under the quote in view", () => {
    expect(splitQuotedText("On Tue, Ann wrote:\n> Friday?\n\nYes, Friday works.")).toBeNull();
  });

  it("leaves a message that is only quoted text whole", () => {
    expect(splitQuotedText("> forwarded line\n> another")).toBeNull();
    expect(splitQuotedText("On Tue, Ann wrote:\n> Friday?")).toBeNull();
  });

  it("finds nothing in a message without history", () => {
    expect(splitQuotedText("Hello,\nSee you at 5 > the usual place.")).toBeNull();
    expect(splitQuotedText("")).toBeNull();
    expect(splitQuotedText("\n\n")).toBeNull();
  });

  it("does not mistake a line that only ends in a colon for an attribution", () => {
    const text = "Here is the list:\n> one\n> two";
    expect(splitQuotedText(text)).toEqual({ text: "Here is the list:", quoted: "> one\n> two" });
  });

  it("reads Windows line endings", () => {
    const text = "Yes.\r\n\r\nOn Tue, Ann wrote:\r\n> Friday?\r\n";
    expect(splitQuotedText(text)?.text).toBe("Yes.");
  });
});

/** Just enough of a DOM node: there is no DOM in the tests. */
function node(tag: string, ...children: (Node | string)[]): Node {
  const nodes = children.map((child) => (typeof child === "string" ? ({ nodeType: 3, nodeValue: child } as unknown as Node) : child));
  nodes.forEach((child, index) => Object.assign(child, { nextSibling: nodes[index + 1] ?? null }));
  return { nodeType: 1, tagName: tag, firstChild: nodes[0] ?? null, nextSibling: null } as unknown as Node;
}

describe("opensWithAttribution", () => {
  it("knows the quote MiniMail wrote before it was marked", () => {
    const quote = node("BLOCKQUOTE", "On Fri, Dec 11, 2026, 12:13 PM, Ann <ann@example.com> wrote:", node("BR"), "> Hi,", node("BR"));
    expect(opensWithAttribution(quote)).toBe(true);
  });

  it("reads an attribution split over elements, up to the end of its line", () => {
    const line = node("DIV", "On Tue, Ann <", node("A", "ann@example.com"), "> wrote:");
    expect(opensWithAttribution(node("BLOCKQUOTE", "\n  ", line, node("DIV", "Friday?")))).toBe(true);
  });

  it("leaves a sender's own quotation alone", () => {
    expect(opensWithAttribution(node("BLOCKQUOTE", "Make it work, then make it right."))).toBe(false);
    expect(opensWithAttribution(node("BLOCKQUOTE", "On the whole,", node("BR"), "as Ann wrote:"))).toBe(false);
    expect(opensWithAttribution(node("BLOCKQUOTE", "The letter she wrote:"))).toBe(false);
    expect(opensWithAttribution(node("BLOCKQUOTE"))).toBe(false);
  });
});
