import { Schema, type Node } from "@tiptap/pm/model";
import { describe, expect, it } from "vitest";

import { findSignature } from "./signature-block";

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: {},
  },
});

/** A document of one paragraph per line; "" is an empty one. */
const doc = (...lines: string[]): Node =>
  schema.nodes.doc!.create(null, lines.map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null)));

const signature = doc("Best,", "Ana");

describe("findSignature", () => {
  it("finds an untouched signature under blank lines", () => {
    const message = doc("", "", "Best,", "Ana");
    expect(findSignature(message, signature)).toEqual({ from: 4, to: message.content.size, blankAbove: true, blankBelow: true });
  });

  it("finds it under written text, past an empty line the editor keeps at the end", () => {
    const found = findSignature(doc("Hello", "", "Best,", "Ana", ""), signature);
    expect(found).toMatchObject({ from: 9, blankAbove: false, blankBelow: true });
  });

  it("finds it above the original of a forward, which is something written around it", () => {
    const found = findSignature(doc("", "", "Best,", "Ana", "", "---------- Forwarded message ----------"), signature);
    expect(found).toMatchObject({ from: 4, to: 16, blankAbove: true, blankBelow: false });
  });

  it("is not there once edited or deleted", () => {
    expect(findSignature(doc("", "Best,", "Ana B."), signature)).toBeNull();
    expect(findSignature(doc(""), signature)).toBeNull();
    expect(findSignature(doc("Hello"), doc(""))).toBeNull();
  });

  it("says what is written under it", () => {
    expect(findSignature(doc("Best,", "Ana", "P.S. one more thing"), signature)?.blankBelow).toBe(false);
  });
});
