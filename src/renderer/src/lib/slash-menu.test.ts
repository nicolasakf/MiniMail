import { Schema } from "@tiptap/pm/model";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";

import { isTypingTarget } from "./keyboard";
import { DEFAULT_SHORTCUTS, matchesShortcut, shortcutOfPress } from "@shared/shortcuts";
import { FORMAT_COMMANDS, filterCommands, formatLabel, slashTrigger, stepIndex } from "./slash-menu";
import { hasChildren, slashMenuAt, slashPlugin, type SlashExtra } from "./slash-plugin";

describe("slashTrigger", () => {
  it("opens at the start of a line and after whitespace", () => {
    expect(slashTrigger("/")).toEqual({ offset: 0, query: "" });
    expect(slashTrigger("/bo")).toEqual({ offset: 0, query: "bo" });
    expect(slashTrigger("hello /")).toEqual({ offset: 6, query: "" });
    expect(slashTrigger("hello /list")).toEqual({ offset: 6, query: "list" });
    expect(slashTrigger("a\n/h1")).toEqual({ offset: 2, query: "h1" });
  });

  it("stays shut inside a word, a URL or an address", () => {
    expect(slashTrigger("a/")).toBeNull();
    expect(slashTrigger("a/b")).toBeNull();
    expect(slashTrigger("https://")).toBeNull();
    expect(slashTrigger("see https://example.com/pa")).toBeNull();
    expect(slashTrigger("me@example.com/x")).toBeNull();
    expect(slashTrigger("and/or")).toBeNull();
  });

  it("ends at a space or a second slash", () => {
    expect(slashTrigger("/bold ")).toBeNull();
    expect(slashTrigger("/usr/bin")).toBeNull();
    expect(slashTrigger("//")).toBeNull();
    expect(slashTrigger("1 / 2")).toBeNull();
    expect(slashTrigger("")).toBeNull();
  });
});

describe("a row with a submenu", () => {
  const icon = (() => null) as unknown as SlashExtra["icon"];
  const signature: SlashExtra = {
    id: "signature", label: "Signature", keywords: ["sign", "Work"], icon,
    children: [{ id: "signature:1", label: "Work", keywords: [], icon, run: () => undefined }],
  };

  it("is told apart from plain rows", () => {
    expect(hasChildren(signature)).toBe(true);
    expect(hasChildren({ ...signature, children: [] })).toBe(false);
    expect(hasChildren(FORMAT_COMMANDS[0])).toBe(false);
  });

  it("is found by its label or by the names of what it holds, with no row of its own for each", () => {
    expect(filterCommands("sig", [signature]).map((item) => item.id)).toEqual(["signature"]);
    expect(filterCommands("work", [signature]).map((item) => item.id)).toEqual(["signature"]);
    expect(filterCommands("", [signature]).map((item) => item.id)).not.toContain("signature:1");
  });

  it("opens only on a row that has one", () => {
    const state = type(start(""), "/");
    expect(slashMenuAt(state, [signature])!.sub).toBeNull();
  });
});

describe("filterCommands with extras", () => {
  const extras = [
    { id: "attach", label: "Attach files", keywords: ["attachment", "file", "paperclip"] },
    { id: "signature:1", label: "Signature: Work", keywords: ["sign"] },
    { id: "signature:new", label: "New signature…", keywords: ["create"] },
  ];
  const ids = (query: string) => filterCommands(query, extras).map((command) => command.id);

  it("puts the extras after the formatting commands", () => {
    expect(ids("")).toEqual([...FORMAT_COMMANDS.map((command) => command.id), "attach", "signature:1", "signature:new"]);
  });

  it("finds them by label or keyword", () => {
    expect(ids("attach")).toEqual(["attach"]);
    expect(ids("att")[0]).toBe("attach"); // "formatting" also holds it, but comes after
    expect(ids("paperclip")).toEqual(["attach"]);
    expect(ids("sig")).toEqual(["signature:1", "signature:new"]);
    expect(ids("work")).toEqual(["signature:1"]);
  });
});

describe("filterCommands", () => {
  const ids = (query: string) => filterCommands(query).map((command) => command.id);

  it("lists everything for an empty query, in the toolbar's order", () => {
    expect(ids("")).toEqual(FORMAT_COMMANDS.map((command) => command.id));
    expect(ids("")).toHaveLength(12);
  });

  it("matches labels, then keywords, without regard to case", () => {
    expect(ids("BOL")).toEqual(["bold"]);
    expect(ids("h1")).toEqual(["heading"]);
    expect(ids("h2")).toEqual(["subheading"]);
    expect(ids("bulleted")).toEqual(["bulletList"]);
    expect(ids("num")).toEqual(["orderedList"]);
    expect(ids("hr")[0]).toBe("divider");
    expect(ids("list")).toEqual(["bulletList", "orderedList"]);
  });

  it("puts a label that starts with the query before one that only has it inside", () => {
    expect(ids("head")).toEqual(["heading", "subheading"]);
    expect(ids("line")[0]).toBe("divider");
    expect(ids("under")[0]).toBe("underline");
  });

  it("is empty when nothing matches, which closes the menu", () => {
    expect(ids("zzz")).toEqual([]);
    expect(ids("code")).toEqual([]);
    expect(ids("h3")).toEqual([]);
  });

  it("has a label for each command", () => {
    expect(formatLabel("clear")).toBe("Clear formatting");
    expect(new Set(FORMAT_COMMANDS.map((command) => command.id)).size).toBe(FORMAT_COMMANDS.length);
  });
});

describe("stepIndex", () => {
  it("wraps around at either end", () => {
    expect(stepIndex(0, 3, -1)).toBe(2);
    expect(stepIndex(2, 3, 1)).toBe(0);
    expect(stepIndex(1, 3, 1)).toBe(2);
    expect(stepIndex(0, 0, 1)).toBe(0);
  });
});

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "inline*", toDOM: () => ["p", 0] },
    text: { group: "inline" },
    hardBreak: { group: "inline", inline: true, selectable: false, toDOM: () => ["br"] },
  },
});

function start(text = "") {
  const doc = schema.nodes.doc!.create(null, schema.nodes.paragraph!.create(null, text ? schema.text(text) : undefined));
  return EditorState.create({ doc, plugins: [slashPlugin()], selection: TextSelection.atEnd(doc) });
}
const type = (state: EditorState, text: string) => state.apply(state.tr.insertText(text));

describe("the menu's state", () => {
  it("opens when a slash is typed at the start of a line and follows the query", () => {
    let state = type(start(), "/");
    expect(slashMenuAt(state)).toMatchObject({ from: 1, query: "" });
    state = type(state, "b");
    expect(slashMenuAt(state)).toMatchObject({ from: 1, query: "b" });
    expect(slashMenuAt(state)!.items[0]!.id).toBe("bold");
    state = type(state, "o");
    expect(slashMenuAt(state)!.items.map((item) => item.id)).toEqual(["bold"]);
  });

  it("opens after a space but not inside a word or an address", () => {
    expect(slashMenuAt(type(start("hello "), "/"))).toMatchObject({ from: 7 });
    expect(slashMenuAt(type(start("hello"), "/"))).toBeNull();
    expect(slashMenuAt(type(start("me@x.com"), "/"))).toBeNull();
    expect(slashMenuAt(type(start("see https:/"), "/"))).toBeNull();
  });

  it("closes when nothing matches, and opens again when the query is back to a match", () => {
    let state = type(start(), "/");
    state = type(state, "zz");
    expect(slashMenuAt(state)).toBeNull();
    state = state.apply(state.tr.delete(state.selection.from - 2, state.selection.from));
    expect(slashMenuAt(state)).toMatchObject({ query: "" });
  });

  it("closes on a space and when backspace removes the slash", () => {
    let state = type(type(start(), "/"), "b");
    expect(slashMenuAt(state)).not.toBeNull();
    expect(slashMenuAt(type(state, " "))).toBeNull();
    state = state.apply(state.tr.delete(state.selection.from - 2, state.selection.from));
    expect(slashMenuAt(state)).toBeNull();
  });

  it("is not opened by moving the cursor into text that already has a slash", () => {
    const state = start("/bold");
    expect(slashMenuAt(state)).toBeNull();
    const moved = state.apply(state.tr.setSelection(TextSelection.create(state.doc, 3)));
    expect(slashMenuAt(moved)).toBeNull();
  });

  it("keeps the highlighted row while the query is unchanged and resets it when it changes", () => {
    let state = type(start(), "/");
    state = state.apply(state.tr.setMeta(slashMenuKey(), { index: 3 }));
    expect(slashMenuAt(state)!.index).toBe(3);
    state = type(state, "b");
    expect(slashMenuAt(state)!.index).toBe(0);
  });
});

function slashMenuKey() {
  // The plugin's own key, found through the plugin that was made.
  return slashPlugin().spec.key!;
}

describe("the \"/\" list shortcut", () => {
  it("is a plain slash by default", () => {
    expect(DEFAULT_SHORTCUTS.menu).toEqual({ key: "/" });
    const press = shortcutOfPress({ key: "/", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }, true);
    expect(matchesShortcut(DEFAULT_SHORTCUTS.menu, press)).toBe(true);
  });

  it("never reaches the list from the editor: the list's handler returns for a typing target, and the editor is a contenteditable", () => {
    class FakeElement {
      constructor(private readonly selectors: string[]) {}
      closest(selector: string) { return this.selectors.some((part) => selector.includes(part)) ? this : null; }
    }
    const original = globalThis.Element;
    globalThis.Element = FakeElement as unknown as typeof Element;
    try {
      expect(isTypingTarget(new FakeElement(["[contenteditable]"]) as unknown as EventTarget)).toBe(true);
      expect(isTypingTarget(new FakeElement([]) as unknown as EventTarget)).toBe(false);
    } finally {
      globalThis.Element = original;
    }
  });
});
