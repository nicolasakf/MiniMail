import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Editor } from "@tiptap/core";
import { ALargeSmall, ArrowLeftToLine, ArrowRightToLine, Maximize2, Minimize2, Minus, Paperclip, SquareArrowOutUpRight, Trash2, X } from "lucide-react";

import type { Account } from "@shared/types";

import { Button } from "@/components/ui/button";
import { useCompletionSettings } from "@/hooks/use-completion-settings";
import { api } from "@/lib/api";
import { buildCompletionContext } from "@/lib/completion";
import { DEFAULT_COMPOSER_LAYOUT, panelSize, useComposerLayout, type ComposerLayout } from "@/lib/composer-layout";
import type { ComposeSeed } from "@/lib/compose";
import { cleanEditorHtml } from "@/lib/rich-compose";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

import { SignatureMenu, SignatureSheet, useSignatureLibrary, type SignatureDraft } from "./compose-library";
import { ComposerFields } from "./composer-fields";
import { ResizeHandles } from "./composer-resize";
import { AttachmentList, DropOverlay, ErrorNotice, ForwardedOriginal, MinimizedPill, QuotedText, ScheduleNotice, SendButton } from "./composer-parts";
import { useComposerSession } from "./composer-session";
import { ToolButton } from "./composer-ui";
import { RichEditor } from "./rich-editor";

const TITLES: Record<ComposeSeed["mode"], string> = {
  new: "New message",
  reply: "Reply",
  replyAll: "Reply all",
  forward: "Forward",
};

interface ComposerProps {
  seed: ComposeSeed;
  accounts: readonly Account[];
  /** Called once the message was sent, kept as a draft or moved to its own window. */
  onClose: () => void | Promise<void>;
  /** Fills a window of its own instead of floating over the mail. */
  detached?: boolean;
  minimized?: boolean;
  /** Where the pill of a minimized composer goes, shared with the other minimized ones. */
  tray?: HTMLElement | null;
  /** Other composers are minimized in the tray, so this one leaves room for it. */
  trayBusy?: boolean;
  onMinimizedChange?: (minimized: boolean) => void;
}

/**
 * The message composer. It floats over the mail instead of blocking it: a modal dialog traps
 * focus, locks the page and stacks its menus in layers that can fail to unwind, which is how the
 * page used to be left unclickable after closing it. Here the only things that take over are the
 * menus themselves, and each one closes on its own.
 *
 * Replies arrive with the quoted original folded under an ellipsis, and a forward carries the
 * forwarded message below what is written: with its HTML layout (shown, not editable), or in the
 * body when it is plain text. Closing it (the close button or Esc) keeps what was written as a draft.
 */
export function Composer({ seed, accounts, onClose, detached, minimized, tray, trayBusy, onMinimizedChange }: ComposerProps) {
  // Sending minimizes the composer into the tray so the user can keep working. If it fails the
  // pill turns red and a toast says so, since nobody is looking at the composer's own error then.
  // A detached window has no tray: it stays open and locked while it sends.
  const failToast = useRef<string | number | undefined>(undefined);
  const dismissFailToast = () => {
    if (failToast.current !== undefined) toast.dismiss(failToast.current);
    failToast.current = undefined;
  };
  const session = useComposerSession({
    seed,
    accounts,
    onClose,
    onSending: detached ? undefined : () => onMinimizedChange?.(true),
    onSendFailed: (message) => {
      if (!minimized) return;
      dismissFailToast();
      failToast.current = toast.error("Could not send the message", {
        description: message,
        duration: Infinity,
        action: { label: "Reopen", onClick: () => onMinimizedChange?.(false) },
      });
    },
  });
  const { fields, set, locked, error, setError } = session;
  const { layout, commit: commitLayout } = useComposerLayout();
  // While dragging, the size goes straight to the panel: going through state would render the whole
  // composer (editor and fields included) on every pointer move, which made resizing lag.
  const previewLayout = (size: Partial<ComposerLayout>) => {
    const style = panel.current?.style;
    if (style) Object.assign(style, panelSize({ ...layout, ...size }, Boolean(trayBusy)));
  };
  const onRight = layout.side === "right";

  // The window's own close button: the main process holds the window open until the draft is kept.
  const closeFromWindow = useEffectEvent(() => void session.requestClose());
  useEffect(() => (detached ? api.composerWindow.onCloseRequested(closeFromWindow) : undefined), [detached]);
  useEffect(() => {
    if (!minimized) dismissFailToast();
  }, [minimized]);
  useEffect(() => dismissFailToast, []);

  const panel = useRef<HTMLElement>(null);
  const editor = useRef<Editor | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [showToolbar, setShowToolbar] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [pickingTime, setPickingTime] = useState(false);
  const [signatureDraft, setSignatureDraft] = useState<SignatureDraft | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const signatures = useSignatureLibrary(fields.accountId, setError);

  // Suggested text after the cursor. Each composer is one session, so its newest request replaces its older one.
  const completionSettings = useCompletionSettings();
  const [completionSession] = useState(() => crypto.randomUUID());
  const suggestWith = useRef<(before: string, after: string) => Promise<string>>(async () => "");
  useLayoutEffect(() => {
    suggestWith.current = async (before, after) => {
      const context = buildCompletionContext({
        mode: seed.mode,
        accountId: fields.accountId,
        accounts,
        to: fields.to,
        cc: fields.cc,
        subject: fields.subject,
        quoted: fields.quoted || fields.forwarded?.text || "",
        earlier: seed.earlier,
      });
      return context ? api.completion.suggest({ session: completionSession, before, after, context }) : "";
    };
  });
  const completion = useMemo(
    () => ({ enabled: completionSettings.enabled, suggest: (before: string, after: string) => suggestWith.current(before, after) }),
    [completionSettings.enabled],
  );

  const title = fields.subject.trim() || TITLES[seed.mode];
  const recipients = [...fields.to.map((contact) => contact.email), fields.toText.trim()].filter(Boolean);
  // The demo backend cannot queue mail for later.
  const canSchedule = !api.system.demo;

  // Where focus was when the composer opened, so closing it puts the user back there.
  const [returnFocusTo] = useState(() => (detached ? null : document.activeElement));
  useEffect(
    () => () => {
      requestAnimationFrame(() => {
        // A strict-mode rehearsal unmounts and remounts at once; the panel is still on screen then.
        if (panel.current?.isConnected) return;
        if (returnFocusTo instanceof HTMLElement && returnFocusTo.isConnected && returnFocusTo !== document.body) {
          returnFocusTo.focus({ preventScroll: true });
        }
      });
    },
    [returnFocusTo],
  );

  // Coming back from minimized, the user wants to type: the To box if nobody is addressed yet.
  const wasMinimized = useRef(minimized);
  useEffect(() => {
    if (wasMinimized.current && !minimized) {
      requestAnimationFrame(() => {
        if (fields.to.length === 0) panel.current?.querySelector<HTMLInputElement>('input[aria-label="To"]')?.focus();
        else editor.current?.commands.focus("end");
      });
    }
    wasMinimized.current = minimized;
  }, [fields.to.length, minimized]);

  const insertSignature = (html: string) => {
    const current = editor.current;
    if (!current) return;
    const content = cleanEditorHtml(html, true);
    if (current.isEmpty) current.chain().focus().insertContent(content).run();
    else current.chain().focus("end").insertContentAt(current.state.doc.content.size, `<p></p>${content}`).run();
  };

  const setTime = (time: number | undefined) => {
    set.setSendAt(time);
    setPickingTime(false);
  };

  const hasFiles = (event: React.DragEvent) => event.dataTransfer.types.includes("Files");

  // Esc and ⌘↵ only reach the composer from inside it. Whenever the focused element goes away
  // (a button that swaps itself for another, a strip that closes, a form that unlocks) focus falls
  // to the page, so these put it back, and the shortcuts also work while nothing at all is focused.
  const lastFocus = useRef<HTMLElement | null>(null);
  const focusEditor = () => {
    // After the render that removes whatever held focus, and past any `inert` still on its way off.
    requestAnimationFrame(() => editor.current?.commands.focus());
  };
  const wasLocked = useRef(false);
  useEffect(() => {
    const nothingFocused = !document.activeElement || document.activeElement === document.body;
    if (wasLocked.current && !locked && nothingFocused) {
      const target = lastFocus.current?.isConnected ? lastFocus.current : panel.current?.querySelector<HTMLElement>(".mail-editor");
      target?.focus();
    }
    wasLocked.current = locked;
  }, [locked]);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (wasConfirming.current && !confirmDiscard) discardButton.current?.focus();
    wasConfirming.current = confirmDiscard;
  }, [confirmDiscard]);
  const keyWithNothingFocused = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.target !== document.body) return;
    if (event.key === "Escape") {
      event.preventDefault();
      void session.requestClose();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void session.send();
    }
  });
  useEffect(() => {
    if (minimized) return;
    const listener = (event: KeyboardEvent) => keyWithNothingFocused(event);
    document.addEventListener("keydown", listener);
    return () => document.removeEventListener("keydown", listener);
  }, [minimized]);

  return (
    <>
      {minimized && tray && createPortal(
        <MinimizedPill title={title} recipients={recipients} locked={locked} status={session.sendStatus}
          onRestore={() => onMinimizedChange?.(false)} onClose={() => void session.requestClose()} />,
        tray,
      )}
      {/* Expanded, the composer covers the window like a dialog: the app behind is shaded and blurred as behind Settings (same look as DialogOverlay). */}
      {expanded && !detached && !minimized && (
        <div aria-hidden className="pointer-events-none fixed inset-0 z-40 bg-[rgb(var(--shade-rgb)/calc(0.3*var(--sa)))] backdrop-blur-[2px] duration-200 animate-in fade-in-0" />
      )}
      {/* Minimizing only hides the panel: the editor keeps its text, undo history and caret. */}
      <section
        ref={panel}
        role="dialog"
        aria-modal="false"
        aria-label={title}
        data-composer
        className={cn(
          minimized ? "hidden" : "flex",
          "plastic flex-col text-foreground",
          detached
            ? "relative h-dvh w-full"
            : cn(
                // electron-no-drag: the expanded panel sits over the app's window-drag headers, which would swallow clicks on its buttons.
                "corner-squircle electron-no-drag fixed z-40 rounded-[24px] shadow-overlay duration-200 animate-in fade-in-0 slide-in-from-bottom-3",
                expanded
                  ? cn("inset-x-6 top-6 mx-auto max-w-[1040px]", trayBusy ? "bottom-[76px]" : "bottom-6")
                  : cn(onRight ? "right-4" : "left-4", trayBusy ? "bottom-[76px]" : "bottom-4"),
              ),
        )}
        style={detached || expanded ? undefined : panelSize(layout, Boolean(trayBusy))}
        onFocus={(event) => {
          if (event.target instanceof HTMLElement) lastFocus.current = event.target;
        }}
        onKeyDown={(event) => {
          // A menu, a suggestion list or a toolbar panel that used the key has marked it handled.
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            void session.requestClose();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void session.send();
          }
        }}
        onDragEnter={(event) => {
          if (!hasFiles(event)) return;
          dragDepth.current += 1;
          setDragging(true);
        }}
        onDragOver={(event) => {
          if (hasFiles(event)) event.preventDefault();
        }}
        onDragLeave={(event) => {
          if (!hasFiles(event)) return;
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDrop={(event) => {
          dragDepth.current = 0;
          setDragging(false);
          if (!event.dataTransfer.files.length) return;
          event.preventDefault();
          void session.addFiles(Array.from(event.dataTransfer.files));
        }}
      >
        {!detached && !expanded && (
          <ResizeHandles side={layout.side} layout={layout} trayBusy={Boolean(trayBusy)} onPreview={previewLayout} onCommit={commitLayout}
            onReset={(axes) => commitLayout({
              ...(axes !== "height" ? { width: DEFAULT_COMPOSER_LAYOUT.width } : {}),
              ...(axes !== "width" ? { height: DEFAULT_COMPOSER_LAYOUT.height } : {}),
            })} />
        )}
        {!detached && (
          <header className="flex h-12 shrink-0 items-center gap-0.5 pl-5 pr-2.5">
            <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">{title}</h2>
            <ToolButton label={onRight ? "Move to the left" : "Move to the right"} className="size-7 rounded-lg"
              disabled={expanded} onClick={() => commitLayout({ side: onRight ? "left" : "right" })}>
              {onRight ? <ArrowLeftToLine /> : <ArrowRightToLine />}
            </ToolButton>
            <ToolButton label="Minimize" className="size-7 rounded-lg" disabled={locked}
              onClick={() => onMinimizedChange?.(true)}><Minus /></ToolButton>
            <ToolButton label={expanded ? "Compact view" : "Expand"} className="size-7 rounded-lg"
              onClick={() => setExpanded((value) => !value)}>
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </ToolButton>
            {!api.system.demo && (
              <ToolButton label="Open in a new window" className="size-7 rounded-lg" disabled={locked}
                onClick={() => void session.detach()}><SquareArrowOutUpRight /></ToolButton>
            )}
            <ToolButton label="Close" className="size-7 rounded-lg" disabled={locked}
              onClick={() => void session.requestClose()}><X /></ToolButton>
          </header>
        )}

        {/* Locked while it saves, sends or moves, and while the signature sheet is over it. */}
        <div inert={locked || signatureDraft !== null} className="flex min-h-0 flex-1 flex-col">
          <ComposerFields session={session} accounts={accounts} focusTo={seed.to.length === 0} />

          <div
            ref={scroll}
            className="corner-squircle mx-3 my-2 min-h-0 flex-1 overflow-y-auto rounded-2xl transition-shadow focus-within:plate-2"
            onMouseDown={(event) => {
              // The empty space under the text is part of the page: clicking it types there.
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              editor.current?.commands.focus("end");
            }}
          >
            <RichEditor
              editorRef={editor}
              overlayRef={overlay}
              scrollRef={scroll}
              initialText={seed.body}
              initialHtml={seed.bodyHtml}
              autoFocus={seed.to.length > 0}
              showToolbar={showToolbar}
              disabled={locked}
              compact={Boolean(fields.quoted || fields.forwarded)}
              toolbarHost={toolbarHost}
              onError={setError}
              onChange={(html) => { session.bodyHtml.current = html; }}
              onSubmit={() => void session.send()}
              onEscape={() => void session.requestClose()}
              completion={completion}
            />
            {fields.quoted && <QuotedText value={fields.quoted} onChange={set.setQuoted} />}
            {fields.forwarded && (
              <ForwardedOriginal value={fields.forwarded} onRemove={() => { set.setForwarded(undefined); focusEditor(); }} />
            )}
          </div>

          {/* Outside the scrolling text, so a long message never pushes the attachments out of sight. */}
          <AttachmentList
            files={fields.attachments}
            onRemove={(index) => {
              session.removeAttachment(index);
              focusEditor();
            }}
          />

          <ErrorNotice message={error} onDismiss={() => { setError(null); focusEditor(); }} />
          <ScheduleNotice
            sendAt={fields.sendAt}
            picking={pickingTime}
            onChange={() => setPickingTime(true)}
            onSet={(time) => { setTime(time); focusEditor(); }}
            onCancelPick={() => { setPickingTime(false); focusEditor(); }}
            onClear={() => { setTime(undefined); focusEditor(); }}
          />

          {/* The text bubble floats from here, and the formatting bar, when shown, sits in the next box. */}
          <div ref={overlay} className="relative z-10 h-0" />
          <div ref={setToolbarHost} className="mail-format-host mail-format-up shrink-0 empty:hidden" />

          <footer
            className="flex shrink-0 items-center gap-1 px-3 py-2.5"
            onKeyDown={(event) => {
              if (event.key === "Escape" && confirmDiscard) {
                event.preventDefault();
                setConfirmDiscard(false);
              }
            }}
          >
            <SendButton
              sendAt={fields.sendAt}
              sending={session.phase === "sending"}
              disabled={locked}
              canSchedule={canSchedule}
              onSend={() => void session.send()}
              onSchedule={setTime}
              onClear={() => setTime(undefined)}
              onPick={() => setPickingTime(true)}
            />
            <span aria-hidden className="mx-1" />
            <ToolButton label="Formatting options" aria-pressed={showToolbar} onClick={() => setShowToolbar((value) => !value)}>
              <ALargeSmall />
            </ToolButton>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                void session.addFiles(Array.from(event.target.files ?? []));
                event.target.value = "";
              }}
            />
            <ToolButton label="Attach files" onClick={() => fileInput.current?.click()}><Paperclip /></ToolButton>
            <SignatureMenu library={signatures} disabled={locked} onInsert={insertSignature} onEdit={setSignatureDraft} />
            <span className="flex-1" />
            {confirmDiscard ? (
              <div className="flex items-center gap-1 text-[13px]">
                <span className="mr-1 text-muted-foreground">Discard this draft?</span>
                <Button type="button" variant="ghost" autoFocus className="h-8 rounded-[10px] px-2.5 text-xs" onClick={() => setConfirmDiscard(false)}>Keep</Button>
                <Button type="button" variant="destructive" className="h-8 rounded-[10px] px-2.5 text-xs"
                  onClick={() => void session.discard()}>Discard</Button>
              </div>
            ) : (
              <ToolButton ref={discardButton} label="Discard draft"
                onClick={() => (session.hasContent() ? setConfirmDiscard(true) : void session.discard())}>
                <Trash2 />
              </ToolButton>
            )}
          </footer>
        </div>

        {signatureDraft && (
          <SignatureSheet
            draft={signatureDraft}
            busy={signatures.busy}
            onCancel={() => { setSignatureDraft(null); focusEditor(); }}
            onSave={(next) => void signatures.save(next).then((saved) => {
              if (!saved) return;
              setSignatureDraft(null);
              focusEditor();
            })}
          />
        )}
        {dragging && <DropOverlay />}
      </section>
    </>
  );
}
