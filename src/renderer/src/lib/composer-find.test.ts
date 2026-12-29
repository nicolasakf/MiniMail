import { getSchema } from "@tiptap/core";
import { describe, expect, it } from "vitest";

import { docMatches } from "./composer-find";
import { schemaExtensions } from "./editor-schema";

const schema = getSchema(schemaExtensions);
const text = (value: string, bold = false) => schema.text(value, bold ? [schema.marks.bold!.create()] : []);
const paragraph = (...content: ReturnType<typeof text>[]) => schema.nodes.paragraph!.create(null, content);
const doc = (...content: ReturnType<typeof paragraph>[]) => schema.nodes.doc!.create(null, content);
const found = (node: ReturnType<typeof doc>, query: string) => docMatches(node, query).map(({ from, to }) => node.textBetween(from, to));

describe("docMatches", () => {
  it("finds every match, ignoring case and accents, across marks", () => {
    expect(found(doc(paragraph(text("Résumé and re"), text("sum", true), text("e attached"))), "resume")).toEqual(["Résumé", "resume"]);
  });

  it("does not run a word from one paragraph into the next", () => {
    expect(found(doc(paragraph(text("the en")), paragraph(text("d of it"))), "end")).toEqual([]);
  });

  it("keeps its place after a line break", () => {
    const hardBreak = schema.nodes.hardBreak!.create() as unknown as ReturnType<typeof text>;
    expect(found(doc(paragraph(text("one"), hardBreak, text("two")), paragraph(text("two"))), "two")).toEqual(["two", "two"]);
  });

  it("finds nothing for an empty search", () => {
    expect(found(doc(paragraph(text("hello"))), "  ")).toEqual([]);
  });
});
