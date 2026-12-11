import { describe, expect, it } from "vitest";

import { contrastRatio, cssColorToHex, inkOn } from "./color";
import { HIGHLIGHT_COLORS, TEXT_COLORS, highlightStyle } from "./format-colors";

describe("text colors", () => {
  it("read on a white page and on a dark one", () => {
    for (const color of TEXT_COLORS) {
      expect(contrastRatio(color, "#FFFFFF"), color).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(color, "#1F1F1F"), color).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("highlights", () => {
  it("every one has an ink that reads on it", () => {
    for (const color of HIGHLIGHT_COLORS) expect(contrastRatio(color, inkOn(color)), color).toBeGreaterThanOrEqual(4.5);
  });

  it("writes the ink with the background, so the reader's own text color never meets it", () => {
    expect(highlightStyle("#FEF08A")).toBe("background-color: #FEF08A; color: #171717");
    expect(highlightStyle("#1E3A8A")).toBe("background-color: #1E3A8A; color: #FFFFFF");
  });

  it("reads the color a browser or a paste reports", () => {
    expect(highlightStyle("rgb(254, 240, 138)")).toBe("background-color: #FEF08A; color: #171717");
    expect(highlightStyle("yellow")).toBe("background-color: yellow; color: inherit");
  });
});

describe("cssColorToHex", () => {
  it("accepts hex and rgb, nothing else", () => {
    expect(cssColorToHex("#abc")).toBe("#AABBCC");
    expect(cssColorToHex("rgb(0, 128, 255)")).toBe("#0080FF");
    expect(cssColorToHex("rgba(0 128 255 / 0.5)")).toBe("#0080FF");
    expect(cssColorToHex("rgb(300, 0, 0)")).toBeNull();
    expect(cssColorToHex("red")).toBeNull();
  });
});
