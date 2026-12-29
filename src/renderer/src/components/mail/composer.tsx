import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { Editor } from "@tiptap/core";
import { ALargeSmall, ArrowLeftToLine, ArrowRightToLine, Maximize2, Minimize2, Minus, PanelBottomOpen, Paperclip, PenLine, PictureInPicture2, Plus, SquareArrowOutUpRight, Trash2, X } from "lucide-react";

import { MENTION_APP_CHOICES, type MentionApp } from "@shared/mention";
import { matchesShortcut, shortcutOfPress } from "@shared/shortcuts";
import type { Account } from "@shared/types";

import { Button } from "@/components/ui/button";
import { useCliCommandAllowed } from "@/hooks/use-cli";
import { useCompletionSettings } from "@/hooks/use-completion-settings";
import { useMention } from "@/hooks/use-mention";
import { useIsMac } from "@/hooks/use-platform";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { useDraftVersions } from "@/lib/drafts";
import { api } from "@/lib/api";
import { buildCompletionContext } from "@/lib/completion";
import { dropUnsent } from "@/lib/outgoing";
import { DEFAULT_COMPOSER_LAYOUT, panelSize, useComposerLayout, type ComposerLayout } from "@/lib/composer-layout";
import type { ComposeSeed } from "@/lib/compose";
import { closedConversationFind, type DocMatch } from "@/lib/composer-find";
import { selectedText } from "@/lib/editor-text";
import { mentionQuote } from "@/lib/mention";
import { cleanEditorHtml } from "@/lib/rich-compose";
import type { SlashExtra } from "@/lib/slash-plugin";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

import { DraftVersionsButton } from "./draft-versions";
import { SignatureMenu, SignatureSheet, useSignatureLibrary, type SignatureDraft } from "./compose-library";
import { ComposerFields } from "./composer-fields";
import { ComposerFind } from "./composer-find";
import { useComposerHost } from "./use-composer-host";
import { ResizeHandles } from "./composer-resize";
import { AttachmentList, DropOverlay, ErrorNotice, ForwardedOriginal, MinimizedPill, QuotedText, ScheduleNotice, SendButton } from "./composer-parts";
import { useComposerSession } from "./composer-session";
import { useDefaultSignature } from "./use-default-signature";
import { ToolButton } from "./composer-ui";
import { RichEditor } from "./rich-editor";

const TITLES: Record<ComposeSeed["mode"], string> = {
  new: "New message",
  reply: "Reply",
  replyAll: "Reply all",
  forward: "Forward",
};

/**
 * The text highlighted in the composer: in a field, in the editor, or anywhere else in the panel. Empty when
 * nothing is, or when the person is outside it.
 */
function highlightedIn(panel: HTMLElement, editor: Editor | null): string {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
    return panel.contains(active) ? active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0) : "";
  }
  // The editor and the keys of its bubble share the editor's selection.
  if (editor && active && (editor.view.dom.contains(active) || (panel.contains(active) && active.closest(".mail-format-bar")))) {
    return selectedText(editor);
  }
  if (active !== document.body && !panel.contains(active)) return "";
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode) return "";
  return panel.contains(selection.anchorNode) && panel.contains(selection.focusNode) ? selection.toString() : "";
}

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
  /**
   * Set while the composer is written inside the conversation it replies to: the element at the end of that
   * conversation, and whether the conversation is shown in the split view's pane (one level higher).
   * Without it the composer floats. The panel is moved, never created again, when this changes.
   */
  inline?: { slot: HTMLElement; embedded: boolean };
  /** Asks the owner to take this composer out of its conversation into the floating one (Expand, or the move-out key). */
  onPopOut?: () => void;
  /** Set while this composer floats and the conversation it replies to is on screen: moves it to the end of that conversation. */
  onPopIn?: () => void;
  /** Told the id the draft was saved under while the composer stays open, so it is not opened a second time. */
  onDraftKept?: (draftId: string) => void;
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
 *
 * Inline in a conversation (`inline`) it is one more card at the end of it, with the same fields, editor and
 * buttons. There, Minimize sends it to the tray and Expand opens the expanded floating panel: both are the owner
 * taking it out of the conversation (`onMinimizedChange`, `onPopOut`). Leaving the conversation does the same,
 * keeping the text, the caret, the attachments and the draft. Moving it never mounts it again.
 */
export function Composer({ seed, accounts, onClose, detached, minimized, tray, trayBusy, onMinimizedChange, inline, onPopOut, onPopIn, onDraftKept }: ComposerProps) {
  const inlined = Boolean(inline) && !detached && !minimized;
  const host = useComposerHost(inline?.slot ?? null);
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
    onReopen: () => onMinimizedChange?.(false),
    isBlankBody: () => defaultSignature.isBlank(),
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
  const versions = useDraftVersions()[session.draftId];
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
  // A reply that did not go out is marked so in its conversation only while this composer is out of sight.
  useEffect(() => {
    if (!minimized) dropUnsent(session.draftId);
  }, [minimized, session.draftId, session.sendStatus]);
  useEffect(() => () => dropUnsent(session.draftId), [session.draftId]);

  const panel = useRef<HTMLElement>(null);
  const editor = useRef<Editor | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const overlay = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [showToolbar, setShowToolbar] = useState(false);
  const [expandedState, setExpanded] = useState(false);
  // Expanded is a way of floating: a composer in its conversation is never shown expanded.
  const expanded = expandedState && !inlined;
  const [pickingTime, setPickingTime] = useState(false);
  const [signatureDraft, setSignatureDraft] = useState<SignatureDraft | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const signatures = useSignatureLibrary(setError);
  const defaultSignature = useDefaultSignature({ editorRef: editor, library: signatures.library, accountId: fields.accountId, seed, onPlaced: session.acceptBody });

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

  // Opening with nobody addressed (C, Compose): the cursor goes to the To box at once. The box's own `autoFocus`
  // runs while the panel is still in its host node, which is not in the page yet, so it cannot take focus; this
  // runs after the node was placed (see `useComposerHost`).
  useLayoutEffect(() => {
    if (minimized || seed.to.length > 0) return;
    const field = panel.current?.querySelector<HTMLInputElement>('input[aria-label="To"]');
    if (field?.isConnected && !panel.current?.contains(document.activeElement)) field.focus({ preventScroll: true });
    // Only when the composer opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Coming back from minimized, the user wants to type: the To box if nobody is addressed yet.
  const wasMinimized = useRef(minimized);
  useEffect(() => {
    if (wasMinimized.current && !minimized) {
      requestAnimationFrame(() => {
        if (fields.to.length === 0) panel.current?.querySelector<HTMLInputElement>('input[aria-label="To"]')?.focus();
        // In a new message the end is under the signature, so the caret stays where it was.
        else editor.current?.commands.focus(seed.mode === "new" ? null : "end");
      });
    }
    wasMinimized.current = minimized;
  }, [fields.to.length, minimized, seed.mode]);

  const insertSignature = (html: string) => {
    const current = editor.current;
    if (!current) return;
    if (defaultSignature.replaceWith(html)) {
      current.commands.focus();
      return;
    }
    const content = cleanEditorHtml(html, true);
    if (current.isEmpty) current.chain().focus().insertContent(content).run();
    else current.chain().focus("end").insertContentAt(current.state.doc.content.size, `<p></p>${content}`).run();
  };

  // What "/" offers besides formatting: the toolbar's Attach files and signatures. Nothing while it is locked or loading.
  const slashItems = useMemo<SlashExtra[]>(() => {
    if (locked) return [];
    const items: SlashExtra[] = [
      { id: "attach", label: "Attach files", keywords: ["attachment", "file", "upload", "paperclip", "add"], icon: Paperclip, run: () => fileInput.current?.click() },
    ];
    if (signatures.loaded && !signatures.busy) {
      // One row with a submenu: each saved signature, then writing a new one.
      const children: SlashExtra[] = signatures.signatures.map((item) => ({
        id: `signature:${item.id}`,
        label: item.name,
        keywords: [],
        icon: PenLine,
        run: () => insertSignature(item.html),
      }));
      children.push({
        id: "signature:new",
        label: "New signature…",
        keywords: [],
        icon: Plus,
        run: () => setSignatureDraft({ id: null, name: "", html: "" }),
      });
      // The signatures' names are keywords, so "/work" finds the row they are in.
      items.push({ id: "signature", label: "Signature", keywords: ["sign", "insert", ...signatures.signatures.map((item) => item.name)], icon: PenLine, children });
    }
    return items;
    // insertSignature only reads the editor ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locked, signatures.loaded, signatures.busy, signatures.signatures]);

  // ⌘F in a floating composer finds words in the message. In its conversation the composer leaves the key to the
  // conversation's bar, which searches the reply with the messages.
  const [finding, setFinding] = useState(false);
  const findInput = useRef<HTMLInputElement>(null);
  const closeFind = (match: DocMatch | null) => {
    setFinding(false);
    const current = editor.current;
    if (!current) return;
    if (match) current.commands.setTextSelection(match.to);
    current.commands.focus(null, { scrollIntoView: false });
  };
  // Minimized, moved into its conversation, or filled again from the draft (a new editor): the bar goes.
  useEffect(() => setFinding(false), [minimized, inlined, session.loaded.revision]);
  // Esc closes an open find bar first, this one or the conversation's.
  const escape = () => {
    if (finding) closeFind(null);
    else if (!closedConversationFind(panel.current)) void session.requestClose();
  };

  // Highlighted text can be quoted in a coding agent, from the bubble over it or with "Open in last used app" (⌘L).
  const mention = useMention();
  // The draft's id goes with the quote, so the agent can read the whole message and what it answers. It is saved
  // first, to be there when the agent asks for it.
  const draftReadable = useCliCommandAllowed("draft show");
  const quoteWithDraft = async (text: string, app: MentionApp) => {
    let draftId: string | null = null;
    if (draftReadable) {
      draftId = await session.keepNow();
      if (draftId) onDraftKept?.(draftId);
    } else {
      toast("Only the highlighted text was quoted", { description: "Turn on the CLI and its draft show command in Settings so the agent can read the draft." });
    }
    await mentionQuote(text, app, draftId ?? undefined);
  };
  const quote = (text: string, app: MentionApp) => void quoteWithDraft(text, app);

  const isMac = useIsMac();
  const shortcuts = useShortcuts();
  // Caught before the page's own shortcuts. Only what acts here is taken; the rest goes on as it was.
  const composerShortcut = useEffectEvent((event: KeyboardEvent) => {
    const press = shortcutOfPress(event, isMac);
    const root = panel.current;
    if (!press?.mod || !root || event.defaultPrevented) return;
    if (matchesShortcut(shortcuts.openInApp, press)) {
      const text = highlightedIn(root, editor.current);
      if (!text.trim()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat) return;
      if (mention.face) quote(text, mention.face);
      else toast.error(`Install ${MENTION_APP_CHOICES} to use this.`);
    } else if (matchesShortcut(shortcuts.find, press) && !inlined && !signatureDraft && root.contains(document.activeElement)) {
      event.preventDefault();
      event.stopPropagation();
      if (!finding) setFinding(true);
      else {
        findInput.current?.focus();
        findInput.current?.select();
      }
    }
  });
  useEffect(() => {
    if (minimized) return;
    const listener = (event: KeyboardEvent) => composerShortcut(event);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, [minimized]);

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
  // When the panel changes host its node moves, and the browser drops focus. If the user was in the composer,
  // they are put back where they were (the caret of the editor is kept by the editor itself).
  const holdsFocus = useRef(false);
  const wasInlined = useRef(inlined);
  useLayoutEffect(() => {
    if (wasInlined.current === inlined) return;
    wasInlined.current = inlined;
    if (!holdsFocus.current || minimized) return;
    const target = lastFocus.current;
    if (target?.isConnected && !editor.current?.view.dom.contains(target)) target.focus({ preventScroll: true });
    else editor.current?.commands.focus(null, { scrollIntoView: false });
  }, [inlined, minimized]);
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
      escape();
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

  const panelElement = (
      <section
        ref={panel}
        role={inlined ? "group" : "dialog"}
        aria-modal={inlined ? undefined : "false"}
        aria-label={title}
        data-composer
        data-inline={inlined ? "" : undefined}
        className={cn(
          minimized ? "hidden" : "flex",
          "flex-col text-foreground",
          // In its conversation it is a card like the messages: same shape, one level above what it sits on.
          inlined
            ? cn("corner-squircle rounded-2xl duration-200 animate-in fade-in-0", inline?.embedded ? "plate-2" : "plate-1")
            : "plastic",
          detached
            ? "relative h-dvh w-full"
            : inlined
              ? undefined
              : cn(
                // electron-no-drag: the expanded panel sits over the app's window-drag headers, which would swallow clicks on its buttons.
                "corner-squircle electron-no-drag fixed z-40 rounded-[24px] shadow-overlay duration-200 animate-in fade-in-0 slide-in-from-bottom-3",
                expanded
                  ? cn("inset-x-6 top-6 mx-auto max-w-[1040px]", trayBusy ? "bottom-[76px]" : "bottom-6")
                  : cn(onRight ? "right-4" : "left-4", trayBusy ? "bottom-[76px]" : "bottom-4"),
              ),
        )}
        style={detached || expanded || inlined ? undefined : panelSize(layout, Boolean(trayBusy))}
        onFocus={(event) => {
          holdsFocus.current = true;
          if (event.target instanceof HTMLElement) lastFocus.current = event.target;
        }}
        onBlur={(event) => {
          // Focus going somewhere else leaves the composer; going nowhere (a node being moved or removed) does not.
          if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) holdsFocus.current = false;
        }}
        onKeyDown={(event) => {
          // A menu, a suggestion list or a toolbar panel that used the key has marked it handled.
          if (event.defaultPrevented || event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.preventDefault();
            escape();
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
        {!detached && !expanded && !inlined && (
          <ResizeHandles side={layout.side} layout={layout} trayBusy={Boolean(trayBusy)} onPreview={previewLayout} onCommit={commitLayout}
            onReset={(axes) => commitLayout({
              ...(axes !== "height" ? { width: DEFAULT_COMPOSER_LAYOUT.width } : {}),
              ...(axes !== "width" ? { height: DEFAULT_COMPOSER_LAYOUT.height } : {}),
            })} />
        )}
        {!detached && (
          <header className="flex h-12 shrink-0 items-center gap-0.5 pl-5 pr-2.5">
            <h2 className="min-w-0 flex-1 truncate text-[13px] font-semibold">{title}</h2>
            {onPopIn && !inlined && (
              <ToolButton label="Move into the conversation" tipSide="bottom" className="size-7 rounded-lg" disabled={locked}
                onClick={() => { setExpanded(false); onPopIn(); }}><PanelBottomOpen /></ToolButton>
            )}
            {inlined && onPopOut && (
              <ToolButton label="Move out of the conversation" tipSide="bottom" className="size-7 rounded-lg" disabled={locked}
                onClick={onPopOut}><PictureInPicture2 /></ToolButton>
            )}
            {!inlined && (
              <ToolButton label={onRight ? "Move to the left" : "Move to the right"} tipSide="bottom" className="size-7 rounded-lg"
                disabled={expanded} onClick={() => commitLayout({ side: onRight ? "left" : "right" })}>
                {onRight ? <ArrowLeftToLine /> : <ArrowRightToLine />}
              </ToolButton>
            )}
            <ToolButton label="Minimize" tipSide="bottom" className="size-7 rounded-lg" disabled={locked}
              onClick={() => onMinimizedChange?.(true)}><Minus /></ToolButton>
            <ToolButton label={expanded ? "Compact view" : "Expand"} tipSide="bottom" className="size-7 rounded-lg"
              onClick={() => {
                if (!inlined) return setExpanded((value) => !value);
                // From its conversation, Expand is leaving it: the owner floats it, and it floats expanded.
                setExpanded(true);
                onPopOut?.();
              }}>
              {expanded ? <Minimize2 /> : <Maximize2 />}
            </ToolButton>
            {!api.system.demo && (
              <ToolButton label="Open in a new window" tipSide="bottom" className="size-7 rounded-lg" disabled={locked}
                onClick={() => void session.detach()}><SquareArrowOutUpRight /></ToolButton>
            )}
            <ToolButton label="Close" tipSide="bottom" className="size-7 rounded-lg" disabled={locked}
              onClick={() => void session.requestClose()}><X /></ToolButton>
          </header>
        )}

        {/* Locked while it saves, sends or moves, and while the signature sheet is over it. */}
        <div inert={locked || signatureDraft !== null} className="flex min-h-0 flex-1 flex-col">
          <ComposerFields session={session} accounts={accounts} focusTo={seed.to.length === 0} onTabToBody={() => editor.current?.commands.focus("start")} />

          {/* Over the top of the text. */}
          {finding && !inlined && editor.current && (
            <div className="relative z-30 h-0">
              <ComposerFind editor={editor.current} inputRef={findInput} onClose={closeFind}
                className="absolute right-5 top-3" />
            </div>
          )}

          <div
            ref={scroll}
            data-no-fade=""
            className={cn(
              "corner-squircle mx-3 my-2 overflow-y-auto rounded-2xl transition-shadow focus-within:plate-2",
              // The page of a conversation scrolls, so inline the text takes the room it needs, from a first screenful.
              inlined ? "min-h-40 flex-none" : "min-h-0 flex-1",
            )}
            onMouseDown={(event) => {
              // The empty space under the text is part of the page: clicking it types there.
              if (event.target !== event.currentTarget) return;
              event.preventDefault();
              editor.current?.commands.focus("end");
            }}
          >
            <RichEditor
              // Filled again when the draft was replaced: a version brought back, or an edit made elsewhere.
              key={session.loaded.revision}
              editorRef={editor}
              overlayRef={overlay}
              scrollRef={scroll}
              initialText={session.loaded.body}
              initialHtml={session.loaded.bodyHtml}
              autoFocus={seed.to.length > 0}
              showToolbar={showToolbar}
              disabled={locked}
              compact={Boolean(fields.quoted || fields.forwarded)}
              toolbarHost={toolbarHost}
              onError={setError}
              onChange={(html) => { session.bodyHtml.current = html; }}
              onSubmit={() => void session.send()}
              onEscape={escape}
              onQuote={quote}
              completion={completion}
              slashItems={slashItems}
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

          {/* The text bubble and the "/" menu float from here, over the fields above (which are z-20). */}
          <div ref={overlay} className="relative z-30 h-0" />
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
            {versions && (
              <DraftVersionsButton versions={versions} placement="composer" disabled={locked}
                onRestore={(versionId) => void session.restoreVersion(versionId)} />
            )}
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
  );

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
      {detached ? (
        panelElement
      ) : (
        <>
          {/* Where the panel sits when it floats; inline, its node is in the conversation instead (see `useComposerHost`). */}
          <div ref={host.anchorRef} className="contents" />
          {createPortal(panelElement, host.node)}
        </>
      )}
    </>
  );
}
