import { describe, expect, it } from "vitest";

import { designStyle } from "./mail-design";

const read = (style: Record<string, string>) => (name: string) => style[name] ?? "";

describe("designStyle", () => {
  it("keeps the layout of a signature cell", () => {
    expect(designStyle(read({
      padding: "2px 0px 2px 18px",
      "border-left": "2px solid rgb(255, 72, 0)",
      "vertical-align": "middle",
      "text-decoration": "none",
    }))).toEqual([
      "padding: 2px 0px 2px 18px",
      "border-left: 2px solid rgb(255, 72, 0)",
      "vertical-align: middle",
      "text-decoration: none",
    ]);
  });

  it("uses the shorthand alone when there is one", () => {
    expect(designStyle(read({ border: "0px", "border-left": "0px", "border-top": "0px" }))).toEqual(["border: 0px"]);
  });

  it("drops what loads, computes or hides something, and what it does not know", () => {
    expect(designStyle(read({
      width: "calc(100% + 1px)",
      height: "var(--x)",
      border: "url(https://example.com/a.png)",
      "border-collapse": 'collapse"; x: y',
      display: "none",
      position: "fixed",
    }))).toEqual([]);
  });
});
