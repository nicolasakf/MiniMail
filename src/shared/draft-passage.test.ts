import { describe, expect, it } from "vitest";

import { imageSources, locatePassage, maskDraft, plainEditorHtml, restoreHidden } from "./draft-passage";

const shown = { hideLinks: false };
const hidden = { hideLinks: true };
const PIXEL = "data:image/png;base64,QUJD";

/** The source with the located passage replaced, as the callers splice it. */
function replacePassage(source: string, find: string, replacement: string, options: { hideLinks: boolean; limit?: number }): string {
  const { from, to, inside } = locatePassage(source, find, options);
  return source.slice(0, from) + restoreHidden(replacement, inside, options.hideLinks) + source.slice(to);
}

describe("maskDraft", () => {
  it("shows hidden links by their host and pasted images by their number", () => {
    const source = `<p><a href="https://x.test/a?t=1">here</a>, https://y.test/b.</p><img src="${PIXEL}">`;
    expect(maskDraft(source, true).text).toBe('<p><a href="[link x.test]">here</a>, [link y.test].</p><img src="[image 1]">');
    expect(maskDraft(source, false).text).toBe('<p><a href="https://x.test/a?t=1">here</a>, https://y.test/b.</p><img src="[image 1]">');
  });
});

describe("locatePassage", () => {
  it("replaces the one place where the passage is", () => {
    expect(replacePassage("See you Friday.", "Friday", "Monday", shown)).toBe("See you Monday.");
    expect(replacePassage("Keep this. Drop this.", " Drop this.", "", shown)).toBe("Keep this.");
  });

  it("refuses a passage that is missing or there more than once", () => {
    expect(() => replacePassage("a b", "c", "d", shown)).toThrow("not in the text");
    expect(() => replacePassage("aaa", "aa", "b", shown)).toThrow("2 times");
  });

  it("leaves out what starts at the limit or after it", () => {
    const source = "one\n---\none";
    expect(replacePassage(source, "one", "two", { hideLinks: false, limit: source.indexOf("---") })).toBe("two\n---\none");
  });

  it("finds a passage around a hidden link and puts the address back", () => {
    const source = "Pay at https://pay.test/i/8842 before Friday https://pay.test/i/8842";
    expect(replacePassage(source, "[link pay.test] before Friday", "[link pay.test] before Monday", hidden)).toBe(
      "Pay at https://pay.test/i/8842 before Monday https://pay.test/i/8842",
    );
    expect(replacePassage("Go to https://a.test/x now", " to [link a.test]", "", hidden)).toBe("Go now");
  });

  it("cannot be used to find out a hidden address", () => {
    expect(() => replacePassage("https://a.test/reset?token=7", "token=7", "x", hidden)).toThrow("not in the text");
    expect(() => replacePassage("https://a.test/reset?token=7 ok", "test] ok", "x", hidden)).toThrow("cuts a hidden link");
  });

  it("refuses a placeholder that stands for nothing in the passage", () => {
    expect(() => replacePassage("https://a.test/x and more", "more", "[link a.test]", hidden)).toThrow("not in the text being replaced");
  });
});

describe("restoreHidden", () => {
  const previous = maskDraft("https://a.test/1 https://a.test/2", true).hidden;

  it("puts several addresses of one host back in order when all of them are kept", () => {
    expect(restoreHidden("[link a.test], then [link a.test]", previous, true)).toBe("https://a.test/1, then https://a.test/2");
  });

  it("refuses when it cannot be told which address is meant", () => {
    expect(() => restoreHidden("only [link a.test]", previous, true)).toThrow("several different addresses");
  });

  it("leaves a typed [link …] alone when links are not hidden", () => {
    expect(restoreHidden("[link a.test]", [], false)).toBe("[link a.test]");
  });
});

describe("html helpers", () => {
  it("makes a paragraph of each line", () => {
    expect(plainEditorHtml("a\n\n<b>")).toBe("<p>a</p><p></p><p>&lt;b&gt;</p>");
  });

  it("lists the images a draft holds", () => {
    expect([...imageSources(`<img alt="a" src="${PIXEL}"><img src="https://a.test/i?x=1&amp;y=2">`)]).toEqual([PIXEL, "https://a.test/i?x=1&y=2"]);
  });
});
