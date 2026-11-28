import { describe, expect, it } from "vitest";

import { composeForward, forwardText } from "./forward";
import type { ForwardedMessage } from "./types";

const forwarded = (html: string): ForwardedMessage => ({
  header: "---------- Forwarded message ----------\nFrom: Sam <sam@x.com>",
  html,
  text: "Big news",
  from: { name: "Sam", email: "sam@x.com" },
});

describe("composeForward", () => {
  const html = '<style>.a{color:red}</style><table class="a"><tbody><tr><td>Big news</td></tr></tbody></table>';

  it("sends the original HTML untouched under what was written and the escaped header", () => {
    const sent = composeForward("FYI <now>", undefined, forwarded(html));
    expect(sent.html).toBe(
      `<div>FYI &lt;now&gt;</div><br><div>---------- Forwarded message ----------<br>From: Sam &lt;sam@x.com&gt;</div><br><div>${html}</div>`,
    );
    expect(sent.text).toBe("FYI <now>\n\n---------- Forwarded message ----------\nFrom: Sam <sam@x.com>\n\nBig news");
    expect(sent.inline).toEqual([]);
  });

  it("puts the editor's HTML above when there is some, and nothing when nothing was written", () => {
    expect(composeForward("Hi", "<p><b>Hi</b></p>", forwarded(html)).html.startsWith("<p><b>Hi</b></p><br>")).toBe(true);
    expect(composeForward("", undefined, forwarded(html)).html.startsWith("<br><div>----------")).toBe(true);
    expect(forwardText("", forwarded(html)).startsWith("\n\n----------")).toBe(true);
  });

  it("attaches embedded images by cid, one attachment per image", () => {
    const image = '<img alt="logo" src="data:image/png;base64,aW1hZ2U=">';
    const sent = composeForward("", undefined, forwarded(`${image}${image}<img src="https://x.test/a.png">`));
    expect(sent.inline).toHaveLength(1);
    const [file] = sent.inline;
    expect(file).toMatchObject({ filename: "image-1.png", contentType: "image/png", contentBase64: "aW1hZ2U=" });
    expect(sent.html.split(`src="cid:${file!.contentId}"`)).toHaveLength(3);
    expect(sent.html).toContain('src="https://x.test/a.png"');
    expect(sent.html).not.toContain("data:image");
  });
});
