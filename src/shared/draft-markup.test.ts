import { describe, expect, it } from "vitest";

import { escapeMarkup, formattedHtml, htmlToMarkup, markupToHtml, plainTextOf, replaceInHtml } from "./draft-markup";
import { plainEditorHtml } from "./draft-passage";

describe("markupToHtml", () => {
  it("reads the composer's typing shortcuts", () => {
    expect(markupToHtml("**a** __b__ _c_ *d* ~~e~~ ==f== [g](https://g.test/x_y)")).toBe(
      '<p><strong>a</strong> <strong>b</strong> <em>c</em> <em>d</em> <s>e</s> <mark>f</mark> <a href="https://g.test/x_y">g</a></p>',
    );
    expect(markupToHtml("# T\n## S\n> q\n---")).toBe("<h1>T</h1><h2>S</h2><blockquote><p>q</p></blockquote><hr>");
  });

  it("makes lists, nested and numbered", () => {
    expect(markupToHtml("- a\n  - b\n- c")).toBe("<ul><li><p>a</p><ul><li><p>b</p></li></ul></li><li><p>c</p></li></ul>");
    expect(markupToHtml("3. a\n4. b")).toBe('<ol start="3"><li><p>a</p></li><li><p>b</p></li></ol>');
  });

  it("keeps each line a line, a blank one empty", () => {
    expect(markupToHtml("Hi\n\nBye")).toBe("<p>Hi</p><p></p><p>Bye</p>");
  });

  it("takes HTML, alone or mixed with Markdown", () => {
    expect(markupToHtml('<u>a</u> <span style="color:#dc2626">**b**</span>')).toBe('<p><u>a</u> <span style="color:#dc2626"><strong>b</strong></span></p>');
    expect(markupToHtml("<ul>\n  <li>**venue**</li>\n</ul>\nafter")).toBe("<ul><li><strong>venue</strong></li></ul><p>after</p>");
  });

  it("leaves alone what only looks like formatting", () => {
    for (const text of ["2 * 3 * 4", "my_file_name", "<anna@example.com>", "List<String>", "a == b == c", "https://x.test/_a_/**b**", "Best,\n--\nNF", "---------- Forwarded message ----------"]) {
      expect(formattedHtml(text)).toBeNull();
    }
  });

  it("takes a backslash as 'as typed'", () => {
    expect(markupToHtml("\\*\\*a\\*\\*")).toBe("<p>**a**</p>");
    for (const text of ["**a** _b_ <u>c</u> ==d==", "- not a list", "1. nor this", "# nor this", "> nor this"]) {
      expect(markupToHtml(escapeMarkup(text))).toBe(plainEditorHtml(text));
    }
  });
});

describe("htmlToMarkup", () => {
  it("writes the editor's HTML the short way, with tags only where Markdown has nothing", () => {
    const html =
      '<p><strong>a</strong> <em>b</em> <u>c</u> <mark data-color="#FDE047" style="background-color: rgb(253, 224, 71); color: rgb(23, 23, 23);">d</mark></p>' +
      '<p><span style="color: rgb(220, 38, 38);">e</span> <a target="_blank" href="https://x.test/a">f</a></p>' +
      "<ul><li><p>g</p><ol><li><p>h</p></li></ol></li></ul><hr>";
    expect(htmlToMarkup(html)).toBe(
      '**a** _b_ <u>c</u> <mark style="background-color: #fde047">d</mark>\n<span style="color: #dc2626">e</span> [f](https://x.test/a)\n- g\n  1. h\n---',
    );
  });

  it("escapes text that would otherwise be read as formatting", () => {
    expect(htmlToMarkup("<p>**venue**</p><p>- dash</p><p>2 * 3</p><p>Tom &amp; Jo &lt;t@x.test&gt;</p>")).toBe("\\*\\*venue\\*\\*\n\\- dash\n2 * 3\nTom & Jo <t@x.test>");
  });

  it("uses tags where a shortcut would not be read", () => {
    expect(htmlToMarkup("<p>un<strong>believ </strong>able</p>")).toBe("un<strong>believ </strong>able");
  });

  it("reads back what it wrote", () => {
    for (const html of [
      "<p>a <strong>b <em>c</em></strong></p><p></p><p>d</p>",
      "<h1>T</h1><blockquote><p><s>q</s></p></blockquote>",
      "<p>1. typed</p><p># typed</p>",
      '<p style="margin-left: 24px;">in</p>',
    ]) {
      expect(markupToHtml(htmlToMarkup(html))).toBe(html);
    }
  });
});

describe("replaceInHtml", () => {
  const html = '<p><strong>Rent</strong> is due <mark>Friday</mark></p><p style="margin-left: 24px;">aside</p><ul><li><p>Pay <u>rent</u></p></li><li><p>Call Bo</p></li></ul>';

  it("changes the words and keeps the formatting around them, leaving other blocks as they were", () => {
    expect(replaceInHtml(html, "Friday", "Monday", false)).toBe(html.replace("Friday", "Monday"));
  });

  it("adds a list item, formatted", () => {
    expect(replaceInHtml(html, "- Call Bo", "- Call Bo\n- **Book** the train", false)).toContain("<li><p>Call Bo</p></li><li><p><strong>Book</strong> the train</p></li></ul>");
  });

  it("adds formatting to words that are there", () => {
    expect(replaceInHtml(html, "Call Bo", '<span style="color:#dc2626">Call Bo</span>', false)).toContain('<span style="color:#dc2626">Call Bo</span>');
  });

  it("takes out a list item or a whole block", () => {
    expect(replaceInHtml(html, "Call Bo", "", false)).toContain("<ul><li><p>Pay <u>rent</u></p></li></ul>");
    expect(replaceInHtml("<p>a</p><p>b</p><p>c</p>", "b", "", false)).toBe("<p>a</p><p>c</p>");
  });

  it("takes a passage over several lines", () => {
    expect(replaceInHtml("<p>one</p><p>two</p><p>three</p>", "one\ntwo", "1\n2", false)).toBe("<p>1</p><p>2</p><p>three</p>");
  });

  it("does not reach the original under a forward, or a hidden address", () => {
    expect(() => replaceInHtml("<p>FYI</p><p>---------- Forwarded message ----------</p><p>Lunch</p>", "Lunch", "x", false)).toThrow("not in the text");
    expect(() => replaceInHtml("<p>https://a.test/reset?token=7</p>", "token=7", "x", true)).toThrow("not in the text");
    const linked = '<p><a href="https://a.test/reset?token=7">here</a> now</p>';
    expect(replaceInHtml(linked, "[here]([link a.test]) now", "[here]([link a.test]) today", true)).toBe('<p><a href="https://a.test/reset?token=7">here</a> today</p>');
  });
});

describe("replaceInHtml, literally", () => {
  it("keeps a hidden link's address while reading nothing in the new text", () => {
    const linked = "<p>See https://a.test/x?t=1 now</p>";
    expect(replaceInHtml(linked, "[link a.test] now", "[link a.test] **now**", true, true)).toBe("<p>See https://a.test/x?t=1 **now**</p>");
  });
});

describe("a font with spaces in its name", () => {
  it("is written once, with no needless backslashes", () => {
    expect(htmlToMarkup('<p>2 * 3 <span style="font-family: &quot;Times New Roman&quot;, serif;">t</span></p>')).toBe(
      "2 * 3 <span style=\"font-family: 'Times New Roman', serif\">t</span>",
    );
  });
});

describe("plainTextOf", () => {
  it("gives the lines of unformatted HTML only", () => {
    expect(plainTextOf("<p>a &amp; b</p><p></p>")).toBe("a & b\n");
    expect(plainTextOf("<p><strong>a</strong></p>")).toBeNull();
  });
});
