import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ImageOff, ShieldCheck } from "lucide-react";
import { useTheme } from "next-themes";

import { autoLoadsImages, trustKey } from "@shared/trust";
import type { MessageDetail } from "@shared/types";

import { Button } from "@/components/ui/button";
import { useThemePalette, type ThemePalette } from "@/hooks/use-theme-palette";
import { useAppearance } from "@/lib/appearance";
import { api } from "@/lib/api";
import { chooseEmailRender, hasDarkModeRules, pinLightColorScheme, preFlipRgb, sanitizeEmailHtml, type EmailRender } from "@/lib/email-html";
import { foldQuotedHtml, QUOTE_CLASS, splitQuotedText } from "@/lib/quoted-history";
import { trustSender, untrustSender, useTrustedSenders } from "@/lib/trusted-senders";
import { cn } from "@/lib/utils";

import { QuoteToggle } from "./quote-toggle";

const REMOTE_CONTENT = /(?:src|background)\s*=\s*["']?\s*https?:|url\(\s*["']?\s*https?:/i;
const EXTERNAL_LINK = /^(https?:|mailto:)/i;
const URL_PATTERN = /(https?:\/\/[^\s<>"')]+)/g;

const FLIP = "invert(1) hue-rotate(180deg)";

/** The height a message frame starts with, before its content is measured. */
const FRAME_HEIGHT = 160;

/** The class of a message's body while its quoted history is folded away. */
const FOLDED = "minimail-folded";

/** What a conversation passes to fold the quoted history of a message under an ellipsis; the composer's own copy of a message shows it whole. */
export interface QuoteFold {
  shown: boolean;
  onToggle: () => void;
}

/** The frame's own styles for each way of painting a message (see `EmailRender`). */
function frameStyles(render: EmailRender, palette: ThemePalette): string {
  const base = `overflow:hidden;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;overflow-wrap:anywhere`;
  const shared = "img{max-width:100%;height:auto}table{max-width:100%}blockquote{margin:8px 0;padding-left:12px;border-left:3px solid";
  if (render === "native") {
    return `:root{color-scheme:dark}
html,body{margin:0;padding:0;${base};background:transparent;color:${palette.foreground}}
body{padding:16px}a{color:#8ab4f8}
${shared} ${palette.border};color:${palette.muted}}`;
  }
  if (render === "tinted") {
    // The light design, on the theme's own surface instead of white.
    return `html,body{margin:0;padding:0;${base};background:transparent;color:${palette.foreground}}
body{padding:16px}a{color:#0b57d0}
${shared} ${palette.border};color:${palette.muted}}`;
  }
  if (render === "inverted") {
    // The page is flipped as a whole, so it is written as the light design and painted with the
    // card's color pre-compensated for the filter (a plain inversion would tint greys brown); images and video are flipped back to their own colors.
    const page = preFlipRgb(palette.card) ?? "#fff";
    return `:root{color-scheme:dark}
html,body{margin:0;padding:0;${base};background:transparent}
.mm{padding:16px;background:${page};color:#1f2328;filter:${FLIP}}
.mm img,.mm video{filter:${FLIP}}a{color:#0b57d0}
${shared} #d0d7de;color:#57606a}`;
  }
  return `html,body{margin:0;padding:0;${base};background:#fff;color:#1f2328}
body{padding:16px}a{color:#0b57d0}
${shared} #d0d7de;color:#57606a}`;
}

/** Wraps sanitized HTML in a document whose CSP blocks everything but inline styles and images. */
function buildDocument(body: string, allowRemote: boolean, render: EmailRender, palette: ThemePalette): string {
  const images = allowRemote ? "data: https: http:" : "data:";
  const content = render === "inverted" ? `<div class="mm">${body}</div>` : body;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${images}; style-src 'unsafe-inline'; font-src data:;">
<style>
${frameStyles(render, palette)}
.${FOLDED} .${QUOTE_CLASS}{display:none!important}
</style></head><body class="${FOLDED}">${content}</body></html>`;
}

type Sender = Pick<MessageDetail, "from" | "authenticated">;

function HtmlBody({ html, from, authenticated, quotes }: { html: string; quotes?: QuoteFold } & Sender) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(FRAME_HEIGHT);
  const resizeRef = useRef<(() => void) | null>(null);
  /** The document the frame's measuring and listeners are attached to, so each one is set up once. */
  const attachedRef = useRef<Document | null>(null);
  const [clicked, setClicked] = useState(false);
  /** How many pieces of quoted history the frame holds (set when it loads). */
  const [quoteCount, setQuoteCount] = useState(0);
  const quotesRef = useRef(quotes);
  quotesRef.current = quotes;
  const trusted = useTrustedSenders();

  const isTrusted = trusted !== null && trusted.has(trustKey(from.email));
  const autoLoad = trusted !== null && autoLoadsImages(trusted, from, authenticated);
  const allowRemote = clicked || autoLoad;

  const { resolvedTheme } = useTheme();
  const { emailBackground } = useAppearance();
  const palette = useThemePalette();

  const clean = useMemo(() => sanitizeEmailHtml(html), [html]);
  const darkAware = useMemo(() => hasDarkModeRules(clean), [clean]);
  const render = chooseEmailRender({
    dark: resolvedTheme === "dark",
    darkAware,
    background: emailBackground,
  });
  const hasRemote = useMemo(() => REMOTE_CONTENT.test(clean), [clean]);
  const document_ = useMemo(
    // A sender's dark rules only stay live when we paint a dark page for them.
    () => buildDocument(render === "native" ? clean : pinLightColorScheme(clean), allowRemote, render, palette),
    [clean, allowRemote, render, palette],
  );

  /**
   * Sizes the frame to its content and routes link clicks to the system browser. It runs once per document,
   * as soon as the page is parsed (see the effect below) and again, harmlessly, on the frame's `load`.
   */
  const attach = useCallback(() => {
    const doc = frameRef.current?.contentDocument;
    if (!doc || attachedRef.current === doc) return;
    attachedRef.current = doc;

    // The quoted history stays in the page, hidden by a class, so showing it again reloads nothing.
    const fold = quotesRef.current;
    const pieces = fold ? foldQuotedHtml(doc.body).length : 0;
    setQuoteCount(pieces);
    doc.body.classList.toggle(FOLDED, fold !== undefined && !fold.shown);

    const resize = () => {
      const frame = frameRef.current;
      // A page never measures less than the frame it is in, so one that can fold is measured from nothing:
      // folding the history away again must shrink the frame back.
      const shrinkable = frame !== null && pieces > 0;
      const previous = frame?.style.height ?? "";
      if (shrinkable) frame.style.height = "0px";
      const needed = Math.ceil(Math.max(doc.documentElement.scrollHeight, doc.body.scrollHeight));
      if (shrinkable) frame.style.height = previous;
      setHeight(needed);
    };
    resizeRef.current = resize;
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(doc.documentElement);
    observer.observe(doc.body);
    doc.querySelectorAll("img").forEach((img) => img.addEventListener("load", resize));

    // A wheel over the message stays inside the frame, so the page's swipe-left-to-go-back never saw it.
    // Hand a copy to the frame's own element, where it bubbles up like any other. It is not a trusted
    // event, so it cannot scroll anything a second time.
    doc.addEventListener(
      "wheel",
      (event) => {
        frameRef.current?.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            deltaX: event.deltaX,
            deltaY: event.deltaY,
            deltaMode: event.deltaMode,
            ctrlKey: event.ctrlKey,
          }),
        );
      },
      { passive: true },
    );

    doc.addEventListener("click", (event) => {
      const anchor = (event.target as Element | null)?.closest("a");
      if (!anchor) return;
      event.preventDefault();
      const href = anchor.getAttribute("href");
      if (href && EXTERNAL_LINK.test(href)) void api.system.openExternal(href);
    });
  }, []);

  useEffect(() => {
    setHeight(FRAME_HEIGHT);
    // The frame's `load` waits for every image, and a slow one would leave the frame at its starting height
    // with the page already painted (as when "Load images" is clicked). So the new page is picked up as soon
    // as it is parsed, and `load` only covers whatever this misses.
    const previous = attachedRef.current;
    let raf = 0;
    const watch = () => {
      const doc = frameRef.current?.contentDocument;
      if (doc && doc !== previous && doc.location.href === "about:srcdoc" && doc.readyState !== "loading" && doc.body) {
        attach();
        return;
      }
      raf = requestAnimationFrame(watch);
    };
    watch();
    return () => cancelAnimationFrame(raf);
  }, [document_, attach]);

  const folded = quotes !== undefined && !quotes.shown;
  useEffect(() => {
    const body = frameRef.current?.contentDocument?.body;
    if (!body) return;
    body.classList.toggle(FOLDED, folded);
    resizeRef.current?.();
  }, [folded]);

  return (
    <div className="space-y-2">
      {hasRemote && !allowRemote && trusted !== null && (
        <div className="corner-squircle plate-1 flex items-center gap-3 rounded-xl px-3 py-2 text-sm">
          <ImageOff className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1 text-muted-foreground">
            {isTrusted
              ? `You trust ${from.email}, but the mail server could not verify this message came from them, so images stay blocked.`
              : "Remote images are blocked so senders cannot track when you open this."}
          </span>
          <Button
            size="sm"
            variant="outline"
            className="h-7"
            onClick={() => {
              setClicked(true);
              // Only a verified message can earn trust; a forged one must not vouch for the address.
              if (authenticated === true && !isTrusted) trustSender(from.email);
            }}
          >
            Load images
          </Button>
        </div>
      )}
      {hasRemote && autoLoad && (
        <div className="corner-squircle plate-1 flex items-center gap-3 rounded-xl px-3 py-1.5 text-xs text-muted-foreground">
          <ShieldCheck className="size-3.5 shrink-0" />
          <span className="flex-1">Images load automatically for {from.email}.</span>
          <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => {
              setClicked(false);
              untrustSender(from.email);
            }}>
            Stop trusting
          </Button>
        </div>
      )}
      <iframe
        ref={frameRef}
        title="Message content"
        // allow-same-origin lets us measure the content; with no allow-scripts nothing inside can run.
        sandbox="allow-same-origin"
        scrolling="no"
        srcDoc={document_}
        onLoad={attach}
        className={cn("w-full overflow-hidden rounded-lg border-0", render === "white" ? "bg-white" : "bg-transparent")}
        style={{ height }}
      />
      {quotes && quoteCount > 0 && (
        <div className="pl-4">
          <QuoteToggle shown={quotes.shown} onToggle={quotes.onToggle} />
        </div>
      )}
    </div>
  );
}

function PlainText({ text }: { text: string }) {
  const parts = text.split(URL_PATTERN);
  return (
    <div className="whitespace-pre-wrap break-words text-sm leading-relaxed">
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <a
            key={index}
            href={part}
            className="text-sidebar-ring underline underline-offset-2"
            onClick={(event) => {
              event.preventDefault();
              void api.system.openExternal(part);
            }}
          >
            {part}
          </a>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </div>
  );
}

function PlainBody({ text, quotes }: { text: string; quotes?: QuoteFold }) {
  const folds = quotes !== undefined;
  const split = useMemo(() => (folds ? splitQuotedText(text) : null), [text, folds]);
  if (!quotes || !split) return <PlainText text={text} />;
  return (
    <div className="space-y-2">
      <PlainText text={split.text} />
      <QuoteToggle shown={quotes.shown} onToggle={quotes.onToggle} />
      {quotes.shown && (
        <div className="flex gap-3">
          <span aria-hidden className="groove-v shrink-0 self-stretch" />
          <div className="min-w-0 flex-1 text-muted-foreground">
            <PlainText text={split.quoted} />
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Renders a message as sandboxed HTML when it has any, otherwise as plain text. With `quotes` the history it
 * replies to is folded under an ellipsis; without, the message is shown whole.
 */
export function MessageBody({
  message,
  quotes,
}: {
  message: Pick<MessageDetail, "html" | "text" | "from" | "authenticated">;
  quotes?: QuoteFold;
}) {
  if (message.html) return <HtmlBody html={message.html} from={message.from} authenticated={message.authenticated} quotes={quotes} />;
  return <PlainBody text={message.text ?? ""} quotes={quotes} />;
}
