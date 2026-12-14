import { describe, expect, it, vi } from "vitest";

import {
  SAFE_INPUT_TYPES,
  SANITIZE_CONFIG,
  captureFrameState,
  isEditableTarget,
  restoreFrameState,
  sanitizeInputElements,
  serializeControlValue,
  serializeFormValues,
  shouldForwardKeydown,
} from "./extension-dom";

class MockElement {
  readonly tagName: string;
  readonly attrs = new Map<string, string>();
  value = "";
  checked = false;
  disabled = false;
  open = false;
  selectionStart: number | null = null;
  selectionEnd: number | null = null;
  focused = false;
  focusOptions: unknown = undefined;
  selectionThrows = false;
  isContentEditable = false;

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    for (const [key, val] of Object.entries(attrs)) {
      this.attrs.set(key.toLowerCase(), val);
    }
    if ("value" in attrs) this.value = attrs.value!;
    if ("checked" in attrs) this.checked = true;
    if ("disabled" in attrs) this.disabled = true;
    if ("open" in attrs) this.open = true;
  }

  get id(): string {
    return this.attrs.get("id") ?? "";
  }

  get name(): string {
    return this.attrs.get("name") ?? "";
  }

  get type(): string {
    return this.attrs.get("type") ?? "";
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  setAttribute(name: string, val: string): void {
    this.attrs.set(name.toLowerCase(), val);
    if (name.toLowerCase() === "open") this.open = true;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name.toLowerCase());
    if (name.toLowerCase() === "open") this.open = false;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  focus(options?: unknown): void {
    this.focused = true;
    this.focusOptions = options;
  }

  setSelectionRange(start: number, end: number): void {
    if (this.selectionThrows) throw new Error("InvalidStateError");
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  closest(selector: string): MockElement | null {
    const tags = selector.split(",").map((s) => s.trim().toLowerCase());
    if (tags.includes(this.tagName.toLowerCase())) return this;
    return null;
  }
}

function mockRoot(elements: MockElement[]) {
  return {
    querySelectorAll(selector: string) {
      const tags = new Set(selector.split(",").map((s) => s.trim().toUpperCase()));
      return elements.filter((el) => tags.has(el.tagName));
    },
  };
}

function mockDoc(options: {
  elements?: MockElement[];
  activeElement?: MockElement | null;
  scrollTop?: number;
  scrollLeft?: number;
}) {
  const scroller = { scrollTop: options.scrollTop ?? 0, scrollLeft: options.scrollLeft ?? 0 };
  const root = mockRoot(options.elements ?? []);
  return {
    scrollingElement: scroller,
    documentElement: scroller,
    body: scroller,
    activeElement: options.activeElement ?? null,
    querySelectorAll: root.querySelectorAll,
  } as unknown as Document;
}

describe("SANITIZE_CONFIG", () => {
  it("allows declarative form tags and safe attributes while blocking dangerous ones", () => {
    for (const tag of ["form", "input", "select", "option", "optgroup", "textarea", "label", "progress", "fieldset", "legend"]) {
      expect(SANITIZE_CONFIG.ALLOWED_TAGS).toContain(tag);
    }
    for (const forbiddenTag of ["script", "iframe", "a", "img", "object", "embed", "base", "meta"]) {
      expect(SANITIZE_CONFIG.ALLOWED_TAGS).not.toContain(forbiddenTag);
    }
    for (const attr of [
      "type", "name", "value", "placeholder", "checked", "selected", "disabled", "readonly",
      "min", "max", "step", "rows", "cols", "for", "data-change-event", "data-edit-event", "data-key", "role", "aria-selected", "aria-label", "title", "id",
    ]) {
      expect(SANITIZE_CONFIG.ALLOWED_ATTR).toContain(attr);
    }
    for (const forbiddenAttr of ["action", "formaction", "method", "src", "href", "onclick", "onload", "onerror", "onsubmit"]) {
      expect(SANITIZE_CONFIG.ALLOWED_ATTR).not.toContain(forbiddenAttr);
    }
    expect(SANITIZE_CONFIG.ALLOWED_ATTR.some((attr) => attr.toLowerCase().startsWith("on"))).toBe(false);
    expect(SANITIZE_CONFIG.ALLOW_DATA_ATTR).toBe(false);
    expect(SANITIZE_CONFIG.RETURN_DOM_FRAGMENT).toBe(true);
  });
});

describe("sanitizeInputElements", () => {
  it("keeps allowlisted safe input types and normalizes case", () => {
    expect([...SAFE_INPUT_TYPES].sort()).toEqual(["checkbox", "date", "hidden", "number", "radio", "search", "text"]);
    const search = new MockElement("input", { type: "SEARCH", value: "invoice" });
    const checkbox = new MockElement("input", { type: "checkbox" });
    const hidden = new MockElement("input", { type: "hidden", value: "id-1" });
    sanitizeInputElements(mockRoot([search, checkbox, hidden]) as unknown as ParentNode);

    expect(search.getAttribute("type")).toBe("search");
    expect(search.value).toBe("invoice");
    expect(checkbox.getAttribute("type")).toBe("checkbox");
    expect(hidden.getAttribute("type")).toBe("hidden");
  });

  it("defaults missing or disallowed input types to text and clears password/file values", () => {
    const missing = new MockElement("input", { name: "q", value: "hello" });
    const password = new MockElement("input", { type: "password", value: "s3cr3t" });
    const file = new MockElement("input", { type: "file", value: "/etc/passwd" });
    const submit = new MockElement("input", { type: "submit", value: "Send" });
    const image = new MockElement("input", { type: "image", value: "go" });

    sanitizeInputElements(mockRoot([missing, password, file, submit, image]) as unknown as ParentNode);

    expect(missing.getAttribute("type")).toBe("text");
    expect(missing.value).toBe("hello");

    expect(password.getAttribute("type")).toBe("text");
    expect(password.getAttribute("value")).toBeNull();
    expect(password.value).toBe("");

    expect(file.getAttribute("type")).toBe("text");
    expect(file.getAttribute("value")).toBeNull();
    expect(file.value).toBe("");

    expect(submit.getAttribute("type")).toBe("text");
    expect(image.getAttribute("type")).toBe("text");
  });
});

describe("serializeControlValue and serializeFormValues", () => {
  it("serializes individual controls by type", () => {
    const checkedBox = new MockElement("input", { type: "checkbox", name: "paid", checked: "" });
    const uncheckedBox = new MockElement("input", { type: "checkbox", name: "archived" });
    const text = new MockElement("input", { type: "search", name: "q", value: "stripe" });
    const select = new MockElement("select", { name: "status", value: "active" });
    const textarea = new MockElement("textarea", { name: "notes", value: "line 1\nline 2" });
    const unnamed = new MockElement("input", { type: "text", value: "ignored" });
    const proto = new MockElement("input", { type: "text", name: "__proto__", value: "x" });

    expect(serializeControlValue(checkedBox as unknown as HTMLInputElement)).toEqual({ paid: true });
    expect(serializeControlValue(uncheckedBox as unknown as HTMLInputElement)).toEqual({ archived: false });
    expect(serializeControlValue(text as unknown as HTMLInputElement)).toEqual({ q: "stripe" });
    expect(serializeControlValue(select as unknown as HTMLSelectElement)).toEqual({ status: "active" });
    expect(serializeControlValue(textarea as unknown as HTMLTextAreaElement)).toEqual({ notes: "line 1\nline 2" });
    expect(serializeControlValue(unnamed as unknown as HTMLInputElement)).toEqual({});
    expect(serializeControlValue(proto as unknown as HTMLInputElement)).toEqual({});
  });

  it("serializes all enabled named controls in a form cleanly", () => {
    const controls = [
      new MockElement("input", { type: "text", name: "vendor", value: "Acme" }),
      new MockElement("input", { type: "number", name: "amount", value: "12.50" }),
      new MockElement("input", { type: "date", name: "date", value: "2026-12-12" }),
      new MockElement("input", { type: "hidden", name: "id", value: "row-1" }),
      new MockElement("input", { type: "checkbox", name: "recurring", checked: "" }),
      new MockElement("input", { type: "checkbox", name: "muted" }),
      new MockElement("input", { type: "radio", name: "cycle", value: "monthly" }),
      new MockElement("input", { type: "radio", name: "cycle", value: "yearly", checked: "" }),
      new MockElement("select", { name: "currency", value: "USD" }),
      new MockElement("textarea", { name: "memo", value: "Annual plan" }),
      new MockElement("input", { type: "text", name: "skipDisabled", value: "no", disabled: "" }),
      new MockElement("input", { type: "text", value: "unnamed" }),
      new MockElement("input", { type: "text", name: "constructor", value: "blocked" }),
    ];

    const values = serializeFormValues(mockRoot(controls) as unknown as HTMLFormElement);
    expect(values).toEqual({
      vendor: "Acme",
      amount: "12.50",
      date: "2026-12-12",
      id: "row-1",
      recurring: true,
      muted: false,
      cycle: "yearly",
      currency: "USD",
      memo: "Annual plan",
    });
  });
});

describe("captureFrameState and restoreFrameState", () => {
  it("preserves scroll position, open details by data-key or index, and active input focus/cursor", () => {
    const dKeyed = new MockElement("details", { "data-key": "vendor-acme", open: "" });
    const dIndexedClosed = new MockElement("details");
    const dIndexedOpen = new MockElement("details", { open: "" });
    const firstInput = new MockElement("input", { type: "text", name: "q", id: "q-1", value: "first" });
    const activeInput = new MockElement("input", { type: "text", name: "q", id: "q-2", value: "hello world" });
    activeInput.selectionStart = 5;
    activeInput.selectionEnd = 11;

    const beforeDoc = mockDoc({
      elements: [dKeyed, dIndexedClosed, dIndexedOpen, firstInput, activeInput],
      activeElement: activeInput,
      scrollTop: 240,
      scrollLeft: 18,
    });
    const saved = captureFrameState(beforeDoc);

    // Re-rendered DOM: keyed details moved position, all details initially closed, inputs recreated
    const nextIndexed0 = new MockElement("details");
    const nextKeyedMoved = new MockElement("details", { "data-key": "vendor-acme" });
    const nextIndexed2 = new MockElement("details");
    const nextFirstInput = new MockElement("input", { type: "text", name: "q", id: "q-1", value: "first" });
    const nextActiveInput = new MockElement("input", { type: "text", name: "q", id: "q-2", value: "hello world" });

    const afterDoc = mockDoc({
      elements: [nextIndexed0, nextKeyedMoved, nextIndexed2, nextFirstInput, nextActiveInput],
      scrollTop: 0,
      scrollLeft: 0,
    });
    restoreFrameState(afterDoc, saved);

    expect(afterDoc.scrollingElement!.scrollTop).toBe(240);
    expect(afterDoc.scrollingElement!.scrollLeft).toBe(18);
    expect(nextIndexed0.open).toBe(false);
    expect(nextKeyedMoved.open).toBe(true);
    expect(nextIndexed2.open).toBe(true);
    expect(nextFirstInput.focused).toBe(false);
    expect(nextActiveInput.focused).toBe(true);
    expect(nextActiveInput.focusOptions).toEqual({ preventScroll: true });
    expect(nextActiveInput.selectionStart).toBe(5);
    expect(nextActiveInput.selectionEnd).toBe(11);
  });

  it("keeps a manually collapsed keyed group closed while new groups start open", () => {
    const saved = captureFrameState(mockDoc({ elements: [new MockElement("details", { "data-key": "g1" })] }));
    const existing = new MockElement("details", { "data-key": "g1", open: "" });
    const added = new MockElement("details", { "data-key": "g2", open: "" });
    restoreFrameState(mockDoc({ elements: [added, existing] }), saved);
    expect(existing.open).toBe(false);
    expect(added.open).toBe(true);
  });

  it("clamps restored cursor position and tolerates inputs where selection APIs throw", () => {
    const activeDate = new MockElement("input", { type: "date", name: "start", value: "2026-12-12" });
    Object.defineProperty(activeDate, "selectionStart", {
      get() { throw new Error("InvalidStateError"); },
    });
    const savedDate = captureFrameState(mockDoc({ elements: [activeDate], activeElement: activeDate }));
    expect(savedDate.focus).toEqual({ tag: "INPUT", id: "", name: "start", selectionStart: null, selectionEnd: null });

    const nextDate = new MockElement("input", { type: "date", name: "start", value: "2026-12-12" });
    nextDate.selectionThrows = true;
    restoreFrameState(mockDoc({ elements: [nextDate] }), savedDate);
    expect(nextDate.focused).toBe(true);

    const activeArea = new MockElement("textarea", { name: "notes", value: "1234567890" });
    activeArea.selectionStart = 9;
    activeArea.selectionEnd = 10;
    const savedArea = captureFrameState(mockDoc({ elements: [activeArea], activeElement: activeArea }));

    const shorterArea = new MockElement("textarea", { name: "notes", value: "1234" });
    const spy = vi.spyOn(shorterArea, "setSelectionRange");
    restoreFrameState(mockDoc({ elements: [shorterArea] }), savedArea);
    expect(spy).toHaveBeenCalledWith(4, 4);
  });
});

describe("isEditableTarget and shouldForwardKeydown", () => {
  it("blocks single-letter shortcuts and typing keys inside form controls while forwarding Escape and non-input shortcuts", () => {
    const input = new MockElement("input", { type: "search" }) as unknown as EventTarget;
    const textarea = new MockElement("textarea") as unknown as EventTarget;
    const select = new MockElement("select") as unknown as EventTarget;
    const button = new MockElement("button") as unknown as EventTarget;

    expect(isEditableTarget(input)).toBe(true);
    expect(isEditableTarget(textarea)).toBe(true);
    expect(isEditableTarget(select)).toBe(true);
    expect(isEditableTarget(button)).toBe(false);
    expect(isEditableTarget(null)).toBe(false);

    expect(shouldForwardKeydown({ key: "a", target: input })).toBe(false);
    expect(shouldForwardKeydown({ key: "e", target: textarea })).toBe(false);
    expect(shouldForwardKeydown({ key: "1", target: select })).toBe(false);
    expect(shouldForwardKeydown({ key: "Escape", target: input })).toBe(true);
    expect(shouldForwardKeydown({ key: "a", target: button })).toBe(true);
    expect(shouldForwardKeydown({ key: "z", target: button })).toBe(true);
  });
});

describe("names and ids in a button or field", () => {
  it("are not treated as links, so a value with a colon is kept", () => {
    expect(SANITIZE_CONFIG.ADD_URI_SAFE_ATTR).toEqual(expect.arrayContaining(["data-event", "data-id", "data-open"]));
  });
});
