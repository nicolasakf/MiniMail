import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import {
  Check, ChevronDown, Droplet, Heading1, Highlighter, ImagePlus, IndentDecrease, IndentIncrease, Link2, Sparkles, Table2, X,
} from "lucide-react";

import { MENTION_APP_CHOICES, quoteInLabel, type MentionApp } from "@shared/mention";
import { hintText, shortcutHint } from "@shared/shortcuts";
import { MAX_ATTACHMENT_BYTES, MAX_DRAFT_ATTACHMENTS, MAX_INLINE_IMAGE_BYTES } from "@shared/types";

import { ColorPickerBody } from "@/components/ui/color-picker";
import { useGhostCompletion, type GhostCompletion } from "@/hooks/use-ghost-completion";
import { useMention } from "@/hooks/use-mention";
import { useIsMac } from "@/hooks/use-platform";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { cssColorToHex, inkOn } from "@/lib/color";
import { schemaExtensions } from "@/lib/editor-schema";
import { selectedText } from "@/lib/editor-text";
import { HIGHLIGHT_COLORS, TEXT_COLORS } from "@/lib/format-colors";
import { acceptSuggestion, dismissSuggestion, GhostText } from "@/lib/ghost-text";
import { base64Bytes, cleanEditorHtml, imageData, INLINE_IMAGE_TYPES, plainEditorHtml, webUrl } from "@/lib/rich-compose";
import { formatLabel, type FormatId } from "@/lib/slash-menu";
import { handleSlashKey, setSlashExtras, SlashMenuExtension, type SlashExtra } from "@/lib/slash-plugin";
import { cn } from "@/lib/utils";
import { reportError } from "@/lib/events";

import { AgentLogo } from "./agent-logos";
import { applySlashFormat, FORMAT_ICONS, formatChain } from "./format-commands";
import { SlashMenu } from "./slash-menu";

const extensions = [...schemaExtensions, GhostText, SlashMenuExtension];

/**
 * Whether the placeholder shows: only for a document that is one empty paragraph. An empty list, heading or
 * quote is empty too, but its marker or style sits where the placeholder would be, so it gives way.
 */
function placeholderShown(editor: Editor): boolean {
  const { doc } = editor.state;
  return editor.isEmpty && doc.childCount === 1 && doc.firstChild?.type.name === "paragraph";
}

const fonts = ["Arial", "Georgia", "Helvetica", "Times New Roman", "Verdana", "Courier New", "Trebuchet MS"];
const sizes = [10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32, 36];

type Panel = "quote" | "link" | "image" | "text color" | "highlight color" | "text style" | "font" | "size" | "table";

/** Opens a coding agent with the highlighted text quoted in its prompt. */
export type QuoteText = (text: string, app: MentionApp) => void;

function Tool({ label, title = label, pressed, disabled, expanded, onClick, children }: {
  label: string; title?: string; pressed?: boolean; disabled?: boolean; expanded?: boolean; onClick: () => void; children: ReactNode;
}) {
  return (
    <button type="button" title={title} aria-label={label} aria-pressed={pressed} aria-expanded={expanded}
      disabled={disabled} onMouseDown={(event) => event.preventDefault()} onClick={onClick}
      className="mail-format-tool">
      {children}
    </button>
  );
}

function ToolOption({ onClick, children, disabled }: { onClick: () => void; children: ReactNode; disabled?: boolean }) {
  return (
    <button type="button" className="mail-format-option" onClick={onClick}
      onMouseDown={(event) => event.preventDefault()} disabled={disabled}>{children}</button>
  );
}

/**
 * The menu of a text or highlight color: the preset swatches (their own palette for each), the default, and the
 * color picker in place for any other color. A preset applies and closes; the picker applies as it is moved and
 * leaves the menu open, without taking the focus from the text.
 */
function ColorPanel({ colors, selected, resetLabel, onPreset, onCustom, onReset }: {
  colors: readonly string[]; selected: string | undefined; resetLabel: string;
  onPreset: (color: string) => void; onCustom: (color: string) => void; onReset: () => void;
}) {
  const [custom, setCustom] = useState(false);
  const current = selected ? cssColorToHex(selected) : null;
  return (
    <div className="grid w-56 gap-1 p-1">
      <div className="grid grid-cols-5 gap-1.5 p-1">
        {colors.map((color) => (
          <button key={color} type="button" aria-label={color} title={color} aria-pressed={color === current}
            className="mail-format-swatch" style={{ backgroundColor: color }}
            onMouseDown={(event) => event.preventDefault()} onClick={() => onPreset(color)}>
            {color === current && <Check className="size-4" style={{ color: inkOn(color) }} strokeWidth={3} />}
          </button>
        ))}
      </div>
      <ToolOption onClick={onReset}>{resetLabel}</ToolOption>
      <ToolOption onClick={() => setCustom((open) => !open)}>
        {custom ? "Hide the color picker" : current && !colors.includes(current) ? `Custom color ${current}` : "Custom color…"}
      </ToolOption>
      {custom && (
        <div className="grid gap-3 p-1.5">
          <ColorPickerBody color={current ?? "#3B82F6"} presets={[]} onCommit={onCustom} />
        </div>
      )}
    </div>
  );
}

function indent(editor: Editor, direction: 1 | -1) {
  if (editor.isActive("listItem")) {
    if (direction === 1) editor.chain().focus().sinkListItem("listItem").run();
    else editor.chain().focus().liftListItem("listItem").run();
    return;
  }
  const { selection, tr } = editor.state;
  editor.state.doc.nodesBetween(selection.from, selection.to, (node, pos) => {
    if (node.type.name !== "paragraph" && node.type.name !== "heading") return;
    const next = Math.max(0, Math.min(6, (node.attrs.indent ?? 0) + direction));
    if (next !== node.attrs.indent) tr.setNodeMarkup(pos, undefined, { ...node.attrs, indent: next });
  });
  if (tr.docChanged) editor.view.dispatch(tr);
  editor.commands.focus();
}

/**
 * Quote the highlighted text in a coding agent: the face opens the app used last (as ⌘L does), the arrow lists
 * the others. Shaped like the other keys of the bar, and first in it.
 */
function QuoteTools({ editor, selected, open, onToggle, onQuote }: {
  editor: Editor; selected: boolean; open: boolean; onToggle: () => void; onQuote: QuoteText;
}) {
  const { apps, face } = useMention();
  const shortcuts = useShortcuts();
  const isMac = useIsMac();
  const hint = shortcutHint(shortcuts.openInApp);
  const label = face ? quoteInLabel(face.label) : "Quote in an AI app";
  const quote = (app: MentionApp) => {
    if (open) onToggle();
    onQuote(selectedText(editor), app);
  };
  const usable = selected && face !== null;
  return (
    <>
      <Tool label={label} disabled={!usable}
        title={!face ? `Install ${MENTION_APP_CHOICES} to use this.` : hint ? `${label} (${hintText(hint, isMac)})` : label}
        onClick={() => face && quote(face)}>
        {face ? <AgentLogo app={face.id} className="size-[15px]" /> : <Sparkles />}
      </Tool>
      <div className="relative">
        <Tool label="Choose an app to quote in" expanded={open} disabled={!usable} onClick={onToggle}><ChevronDown /></Tool>
        {open && (
          <div className="mail-format-panel" aria-label="Quote in">
            {apps.map((app) => (
              <ToolOption key={app.id} onClick={() => quote(app)}>
                <span className="flex items-center gap-2 whitespace-nowrap">
                  <AgentLogo app={app.id} className="size-4 shrink-0" />
                  {quoteInLabel(app.label)}
                  {app.id === face?.id && <Check className="ml-auto size-3.5 text-muted-foreground" />}
                </span>
              </ToolOption>
            ))}
          </div>
        )}
      </div>
      <span aria-hidden className="groove-v mx-0.5 h-5" />
    </>
  );
}

async function insertImages(editor: Editor, files: File[], onError: (error: string) => void) {
  for (const file of files) {
    if (!INLINE_IMAGE_TYPES.some((type) => type === file.type) || file.size > MAX_INLINE_IMAGE_BYTES || !file.size) {
      onError("Use a PNG, JPEG, GIF or WebP image up to 2 MB.");
      continue;
    }
    try {
      const src = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      if (editor.isDestroyed || !editor.isEditable) return;
      let bytes = file.size;
      let count = 1;
      editor.state.doc.descendants((node) => {
        const image = node.type.name === "image" ? imageData(node.attrs.src) : null;
        if (image) { bytes += base64Bytes(image.contentBase64); count++; }
      });
      if (count > MAX_DRAFT_ATTACHMENTS || bytes > MAX_ATTACHMENT_BYTES) {
        onError("The message has reached its inline image limit.");
        return;
      }
      editor.chain().focus().setImage({ src, alt: file.name }).run();
    } catch (error) {
      onError(`Could not read ${file.name}.`);
      reportError("compose", `Could not read ${file.name}`, error);
    }
  }
}

function FormatTools({ editor, onError, panel, setPanel, onQuote }: {
  editor: Editor; onError: (error: string) => void; panel: Panel | null; setPanel: (panel: Panel | null) => void;
  /** Left out where quoting does not apply (the signature editor). */
  onQuote?: QuoteText;
}) {
  const [url, setUrl] = useState("");
  const [label, setLabel] = useState("");
  const [urlError, setUrlError] = useState("");
  const [tableSize, setTableSize] = useState([0, 0]);
  const upload = useRef<HTMLInputElement>(null);
  const urlField = useRef<HTMLInputElement>(null);
  const state = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      selected: !e.state.selection.empty,
      bold: e.isActive("bold"), italic: e.isActive("italic"), underline: e.isActive("underline"), strike: e.isActive("strike"),
      link: e.isActive("link"), bulletList: e.isActive("bulletList"), orderedList: e.isActive("orderedList"),
      quote: e.isActive("blockquote"), table: e.isActive("table"), heading: e.isActive("heading"),
      font: e.getAttributes("textStyle").fontFamily as string | undefined,
      size: e.getAttributes("textStyle").fontSize as string | undefined,
      color: e.getAttributes("textStyle").color as string | undefined,
      highlight: e.getAttributes("highlight").color as string | undefined,
    }),
  });
  const close = () => { setPanel(null); editor.commands.focus(); };
  const run = (command: () => unknown) => { setPanel(null); command(); };
  const toggle = (name: Panel) => {
    if (panel === name) return close();
    setUrl(name === "link" ? editor.getAttributes("link").href ?? "" : "");
    setLabel("");
    setUrlError("");
    setTableSize([0, 0]);
    setPanel(name);
  };
  // The keyboard shortcut opens the same URL editor, including when a link already exists.
  useEffect(() => {
    if (panel !== "link" && panel !== "image") return;
    setUrl(panel === "link" ? editor.getAttributes("link").href ?? "" : "");
    setLabel("");
    setUrlError("");
    const frame = requestAnimationFrame(() => urlField.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [editor, panel]);

  // The toolbar and the slash menu share these commands: same label, icon and effect.
  const format = (id: FormatId, pressed?: boolean) => {
    const Icon = FORMAT_ICONS[id];
    return (
      <Tool label={formatLabel(id)} pressed={pressed} onClick={() => run(() => formatChain(editor.chain().focus(), id).run())}><Icon /></Tool>
    );
  };
  const submit = () => {
    const href = webUrl(url, panel === "link");
    if (!href) return setUrlError(panel === "link" ? "Enter a web or mailto link." : "Enter an image or media URL.");
    if (panel === "image") {
      // Email clients block interactive embeds. Keep a playable URL as a regular link.
      const image = /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:[?#]|$)/i.test(href);
      run(() => image
        ? editor.chain().focus().setImage({ src: href, alt: label.trim() || "Image" }).run()
        : editor.chain().focus().insertContent({ type: "text", text: label.trim() || href, marks: [{ type: "link", attrs: { href } }] }).run());
      return;
    }
    if (editor.state.selection.empty && !state.link) {
      run(() => editor.chain().focus().insertContent({ type: "text", text: label.trim() || href, marks: [{ type: "link", attrs: { href } }] }).run());
    } else {
      run(() => editor.chain().focus().extendMarkRange("link").setLink({ href }).run());
    }
  };

  const menu = (name: Panel, control: ReactNode, content: ReactNode, pressed?: boolean, tall?: boolean) => (
    <div className="relative">
      <Tool label={name[0].toUpperCase() + name.slice(1)} expanded={panel === name} pressed={pressed}
        onClick={() => toggle(name)}>{control}</Tool>
      {panel === name && <div className="mail-format-panel" data-tall={tall || undefined} aria-label={name}>{content}</div>}
    </div>
  );
  const urlFields = (
    <div className="grid w-64 gap-2 p-2">
      {panel === "image" && (
        <ToolOption onClick={() => upload.current?.click()}>Choose an image file…</ToolOption>
      )}
      <input ref={urlField} type="text" inputMode="url" aria-label={panel === "image" ? "Image or media URL" : "Link URL"}
        placeholder="Paste a URL" value={url}
        onKeyDown={(event) => {
          if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); submit(); }
        }}
        onChange={(event) => { setUrl(event.target.value); setUrlError(""); }}
        className="corner-squircle rounded-[10px] bg-transparent px-2 py-1.5 shadow-raise-2 outline-none" />
      {(panel === "image" || (editor.state.selection.empty && !state.link)) && (
        <input type="text" aria-label={panel === "image" ? "Description" : "Link text"} placeholder={panel === "image" ? "Description (optional)" : "Link text (optional)"}
          value={label} onChange={(event) => setLabel(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); submit(); }
          }}
          className="corner-squircle rounded-[10px] bg-transparent px-2 py-1.5 shadow-raise-2 outline-none" />
      )}
      {urlError && <p role="alert" className="text-destructive">{urlError}</p>}
      <div className="flex items-center gap-2">
        {panel === "link" && state.link && <ToolOption onClick={() => run(() => editor.chain().focus().extendMarkRange("link").unsetLink().run())}>Remove link</ToolOption>}
        <button type="button" className="corner-squircle grain press-sink ml-auto rounded-[10px] bg-primary px-2.5 py-1 text-primary-foreground shadow-raise-2 hover:bg-primary/90" onClick={submit}>Apply</button>
        <Tool label="Cancel" onClick={close}><X /></Tool>
      </div>
    </div>
  );

  return (
    <div className="mail-format-bar" role="toolbar" aria-label="Message formatting">
      {onQuote && <QuoteTools editor={editor} selected={state.selected} open={panel === "quote"} onToggle={() => toggle("quote")} onQuote={onQuote} />}
      {format("bold", state.bold)}
      {format("italic", state.italic)}
      {format("underline", state.underline)}
      {format("strike", state.strike)}
      {menu("link", <Link2 />, urlFields, state.link)}
      {menu("text color", <Droplet style={{ color: state.color }} />, (
        <ColorPanel colors={TEXT_COLORS} selected={state.color} resetLabel="Default"
          onPreset={(color) => run(() => editor.chain().focus().setColor(color).run())}
          onCustom={(color) => editor.chain().setColor(color).run()}
          onReset={() => run(() => editor.chain().focus().unsetColor().run())} />
      ), undefined, true)}
      {menu("highlight color", <Highlighter style={{ color: state.highlight }} />, (
        <ColorPanel colors={HIGHLIGHT_COLORS} selected={state.highlight} resetLabel="No highlight"
          onPreset={(color) => run(() => editor.chain().focus().setHighlight({ color }).run())}
          onCustom={(color) => editor.chain().setHighlight({ color }).run()}
          onReset={() => run(() => editor.chain().focus().unsetHighlight().run())} />
      ), undefined, true)}
      {format("bulletList", state.bulletList)}
      {format("orderedList", state.orderedList)}
      {format("quote", state.quote)}
      <Tool label="Decrease indent" onClick={() => run(() => indent(editor, -1))}><IndentDecrease /></Tool>
      <Tool label="Increase indent" onClick={() => run(() => indent(editor, 1))}><IndentIncrease /></Tool>
      {menu("text style", <Heading1 />, <>
        <ToolOption onClick={() => run(() => formatChain(editor.chain().focus(), "heading").run())}>{formatLabel("heading")}</ToolOption>
        <ToolOption onClick={() => run(() => formatChain(editor.chain().focus(), "subheading").run())}>{formatLabel("subheading")}</ToolOption>
        <ToolOption onClick={() => run(() => editor.chain().focus().setParagraph().run())}>Body text</ToolOption>
      </>, state.heading)}
      {menu("font", <><span className="max-w-20 truncate">{state.font || "Font"}</span><ChevronDown /></>, <>
        <ToolOption onClick={() => run(() => editor.chain().focus().unsetFontFamily().run())}>Default font</ToolOption>
        {fonts.map((font) => <ToolOption key={font} onClick={() => run(() => editor.chain().focus().setFontFamily(font).run())}>
          <span style={{ fontFamily: font }}>{font}</span>
        </ToolOption>)}
      </>)}
      {menu("size", <>{state.size ? parseFloat(state.size) : 14}<ChevronDown /></>, <>
        <ToolOption onClick={() => run(() => editor.chain().focus().unsetFontSize().run())}>Default</ToolOption>
        {sizes.map((size) => <ToolOption key={size} onClick={() => run(() => editor.chain().focus().setFontSize(`${size}px`).run())}>{size}</ToolOption>)}
      </>)}
      {format("clear")}
      {menu("image", <ImagePlus />, urlFields)}
      {menu("table", <Table2 />, state.table ? (
        <>
          <ToolOption onClick={() => run(() => editor.chain().focus().addRowBefore().run())}>Add row above</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().addRowAfter().run())}>Add row below</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().addColumnBefore().run())}>Add column left</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().addColumnAfter().run())}>Add column right</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().toggleHeaderRow().run())}>Toggle header row</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().deleteRow().run())}>Delete row</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().deleteColumn().run())}>Delete column</ToolOption>
          <ToolOption onClick={() => run(() => editor.chain().focus().deleteTable().run())}>Delete table</ToolOption>
        </>
      ) : (
        <div className="p-1">
          <div className="grid grid-cols-10 gap-0.5">
            {Array.from({ length: 100 }, (_, i) => {
              const rows = Math.floor(i / 10) + 1;
              const cols = i % 10 + 1;
              return (
                <button key={i} type="button" aria-label={`Insert table: ${rows} rows, ${cols} columns`}
                  className={cn("size-[15px] rounded-sm transition-shadow",
                    rows <= tableSize[0] && cols <= tableSize[1] ? "bg-sidebar-primary/30 shadow-raise-3" : "shadow-raise-3")}
                  onMouseEnter={() => setTableSize([rows, cols])} onFocus={() => setTableSize([rows, cols])}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => run(() => editor.chain().focus().insertTable({ rows, cols, withHeaderRow: false }).run())} />
              );
            })}
          </div>
          <p className="pt-1 text-center text-muted-foreground">{tableSize[0] ? tableSize.join(" × ") : "Choose table size"}</p>
        </div>
      ))}
      <input ref={upload} type="file" hidden accept={INLINE_IMAGE_TYPES.join(",")} onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        close();
        void insertImages(editor, files, onError);
      }} />
    </div>
  );
}

export function RichEditor({ editorRef, overlayRef, scrollRef, initialText, initialHtml, autoFocus, showToolbar, disabled, compact, onError, onChange, label = "Message", placeholder = "Write your message, or type / for commands…", toolbarHost, onSubmit, onEscape, completion, slashItems, onQuote }: {
  editorRef: React.RefObject<Editor | null>;
  overlayRef: React.RefObject<HTMLDivElement | null>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  initialText: string; initialHtml?: string; autoFocus: boolean; showToolbar: boolean;
  disabled: boolean; compact: boolean; onError: (error: string) => void; onChange: (html: string) => void;
  label?: string; placeholder?: string;
  /** Runs on ⌘↵ or Ctrl+↵, which would otherwise insert a line break. */
  onSubmit?: () => void;
  /**
   * Runs on Esc. The editor marks that key as handled whatever it does (ProseMirror always does),
   * so the surrounding form could not tell it had not been used; it is passed up instead.
   */
  onEscape?: () => void;
  /**
   * Suggests what comes next as dimmed text after the cursor: Tab keeps it and Esc refuses it (Esc
   * then does not reach `onEscape`). Left out, nothing is suggested.
   */
  completion?: GhostCompletion;
  /** Rows the "/" menu offers after the formatting ones (the composer's Attach files and signatures). */
  slashItems?: readonly SlashExtra[];
  /** Gives the toolbar its "Quote in …" keys, which hand over the highlighted text. */
  onQuote?: QuoteText;
  /**
   * Where the toolbar goes when it is shown in place (not as a bubble over a selection). An
   * element puts it there; null waits for that element to exist; undefined docks it above the text.
   */
  toolbarHost?: HTMLElement | null;
}) {
  const [panel, setPanel] = useState<Panel | null>(null);
  const [keyboardToolbar, setKeyboardToolbar] = useState(false);
  const submit = useRef(onSubmit);
  const escape = useRef(onEscape);
  const openLink = useRef(() => {});
  useEffect(() => {
    submit.current = onSubmit;
    escape.current = onEscape;
    // The same link editor as ⌘K, for the slash menu's Link.
    openLink.current = () => {
      if (editorRef.current?.state.selection.empty) setKeyboardToolbar(true);
      setPanel("link");
    };
  });
  const docked = showToolbar || keyboardToolbar;
  const [content] = useState(() => initialHtml === undefined ? plainEditorHtml(initialText) : cleanEditorHtml(initialHtml, true));
  const updatePlaceholder = (editor: Editor) => { editor.view.dom.dataset.empty = String(placeholderShown(editor)); };
  const editor = useEditor({
    extensions,
    content,
    // The cursor goes to the start without the browser scrolling to it: a reply written in a conversation is
    // placed by the conversation itself (`scrollToCenter`), and a jump to the caret would undo that.
    onCreate: ({ editor }) => {
      updatePlaceholder(editor);
      if (autoFocus) editor.commands.focus("start", { scrollIntoView: false });
    },
    onUpdate: ({ editor }) => { updatePlaceholder(editor); onChange(editor.getHTML()); },
    editorProps: {
      attributes: { class: cn("mail-editor", compact && "mail-editor-compact"), role: "textbox", "aria-label": label, "aria-multiline": "true", "data-placeholder": placeholder },
      // A designed table moved within the editor stays one; one copied from a page is text to edit.
      transformPastedHTML: (html) => cleanEditorHtml(html, false, html.includes("data-pm-slice") ? "marked" : "none"),
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []).filter((file) => file.type.startsWith("image/"));
        if (!files.length || !editorRef.current) return false;
        void insertImages(editorRef.current, files, onError);
        return true;
      },
      handleKeyDown: (view, event) => {
        // The slash menu, when open, takes its keys first: Esc, Enter and Tab are its, not the composer's.
        const current = editorRef.current;
        if (current && handleSlashKey(current, event, (id) => applySlashFormat(current, id, () => openLink.current()))) return true;
        // Tab keeps the suggestion on show, Esc refuses it; with none they do what they always do.
        if (event.isComposing === false) {
          if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && acceptSuggestion(view)) {
            return true;
          }
          if (event.key === "Escape" && dismissSuggestion(view)) return true;
        }
        if (event.key === "Escape" && !event.isComposing && escape.current) {
          escape.current();
          return true;
        }
        if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
        if (event.key === "Enter" && !event.shiftKey && submit.current) {
          submit.current();
          return true;
        }
        if (!event.shiftKey && event.key.toLowerCase() === "k") {
          if (editorRef.current?.state.selection.empty) setKeyboardToolbar(true);
          setPanel("link");
          return true;
        }
        if (event.shiftKey && (event.code === "Comma" || event.code === "Period")) {
          editorRef.current?.chain().focus().toggleHeading({ level: event.code === "Comma" ? 1 : 2 }).run();
          return true;
        }
        return false;
      },
    },
  });
  useGhostCompletion(editor, completion);
  useEffect(() => {
    editorRef.current = editor;
    return () => { editorRef.current = null; };
  }, [editor, editorRef]);
  useEffect(() => {
    editor?.setEditable(!disabled, false);
  }, [disabled, editor]);
  // The "/" menu reads its extra rows from here; every render hands over the current ones (their actions close over fresh state).
  useEffect(() => {
    if (editor) setSlashExtras(editor, slashItems ?? []);
  });
  useEffect(() => {
    if (!panel) {
      if (keyboardToolbar) setKeyboardToolbar(false);
      return;
    }
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element) || !event.target.closest(".mail-format-bar")) setPanel(null);
    };
    // The toolbar's buttons never take focus, so Esc can arrive from anywhere in the composer. It
    // closes this menu and nothing else: caught first, before the composer would close on it.
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setPanel(null);
      editorRef.current?.commands.focus();
    };
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("keydown", closeOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("keydown", closeOnEscape, true);
    };
  }, [editorRef, keyboardToolbar, panel]);
  useEffect(() => {
    if (!editor || docked) return;
    editor.commands.setMeta("bubbleMenu", "updatePosition");
  }, [editor, panel, docked]);

  return (
    <div className="min-w-0" data-editor-panel={panel || undefined}>
      {editor && docked && (toolbarHost === undefined
        ? <div className="mail-format-docked"><FormatTools editor={editor} onError={onError} panel={panel} setPanel={setPanel} onQuote={onQuote} /></div>
        : toolbarHost && createPortal(<FormatTools editor={editor} onError={onError} panel={panel} setPanel={setPanel} onQuote={onQuote} />, toolbarHost))}
      <EditorContent editor={editor} />
      {editor && !disabled && (
        <SlashMenu editor={editor} containerRef={overlayRef}
          onPick={(id) => applySlashFormat(editor, id, () => openLink.current())} />
      )}
      {editor && !docked && !disabled && (
        <BubbleMenu editor={editor} pluginKey="bubbleMenu" updateDelay={0} appendTo={() => overlayRef.current!}
          options={{ placement: "bottom-start", offset: 8, shift: { padding: 12 }, flip: true, hide: true, scrollTarget: scrollRef.current ?? undefined }}
          shouldShow={({ editor: e, state, element }) =>
            (e.isFocused || element.contains(document.activeElement)) &&
              (!state.selection.empty || e.isActive("link") || e.isActive("table") || panel !== null)}>
          <FormatTools editor={editor} onError={onError} panel={panel} setPanel={setPanel} onQuote={onQuote} />
        </BubbleMenu>
      )}
    </div>
  );
}
