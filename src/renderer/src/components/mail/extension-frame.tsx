import DOMPurify from "dompurify";
import { useCallback, useEffect, useRef } from "react";

import { extensionActionSchema, type ExtensionAction, type ExtensionView, type FormValues } from "@shared/extensions";
import {
  SANITIZE_CONFIG, captureFrameState, restoreFrameState, sanitizeInputElements,
  serializeControlValue, serializeFormValues, shouldForwardKeydown, type ExtensionControl,
} from "@/lib/extension-dom";

/** Only MiniMail's constant markup goes into srcdoc. Guest CSS is assigned as text and the body is an inert fragment. */
const shell = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>
:root { --ink:hsl(var(--foreground)); --panel:hsl(var(--background)); --muted:hsl(var(--muted-foreground)); --accent:hsl(var(--sidebar-primary)) }
body { margin:0; padding: 16px; color: var(--ink); background:var(--panel); font: 14px/1.5 system-ui; overflow-wrap:anywhere }
.row { display:flex; align-items:center; gap:12px }
.card { background:var(--panel); box-shadow:var(--raise-1); border-radius:18px; padding:18px }
.chip { color:var(--accent); padding:3px 9px; box-shadow:var(--raise-2); border-radius:20px }
button { color:var(--accent); background:transparent; border:0; border-radius:8px; padding:5px 9px; font:inherit; text-align:left }
button:hover { box-shadow:var(--raise-2); cursor:pointer } button:disabled { opacity:.55; cursor:default }
form { display:flex; flex-wrap:wrap; align-items:center; gap:8px }
label { display:inline-flex; align-items:center; gap:6px; color:var(--ink) }
input:not([type=checkbox]):not([type=radio]), select, textarea { color:var(--ink); background:var(--panel); border:1px solid color-mix(in srgb, var(--muted) 32%, transparent); border-radius:8px; padding:6px 10px; font:inherit; box-shadow:var(--raise-2); min-width:0 }
input:not([type=checkbox]):not([type=radio]):focus, select:focus, textarea:focus { outline:2px solid var(--accent); outline-offset:1px }
input::placeholder, textarea::placeholder { color:var(--muted) }
input[type=checkbox], input[type=radio] { accent-color:var(--accent); width:15px; height:15px; margin:0 }
textarea { width:100%; box-sizing:border-box; resize:vertical }
progress { accent-color:var(--accent); width:100%; height:8px; border-radius:999px; overflow:hidden }
fieldset { border:1px solid color-mix(in srgb, var(--muted) 28%, transparent); border-radius:12px; padding:12px; margin:0; display:flex; flex-direction:column; gap:8px }
legend { color:var(--muted); padding:0 6px; font-size:12px }
small, .muted { color:var(--muted) } table { width:100%; text-align:left } td, th { padding:8px }
</style><style></style></head><body></body></html>`;

interface FrameProps {
  view: ExtensionView;
  preview: boolean;
  click: (event: { event: string; values?: FormValues } | { message: string; task: string } | { message: string; action?: ExtensionAction }) => void;
}

export function ExtensionFrame({ view, preview, click }: FrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const callback = useRef(click);
  callback.current = click;
  const paint = useCallback(() => {
    const doc = frame.current?.contentDocument;
    if (!doc?.body || doc.URL !== "about:srcdoc") return;
    const saved = captureFrameState(doc);
    const fragment = DOMPurify.sanitize(view.html, SANITIZE_CONFIG);
    sanitizeInputElements(fragment);
    for (const button of fragment.querySelectorAll("button")) {
      const data = button.dataset;
      const action = extensionActionSchema.safeParse(data.action);
      if (data.event !== undefined) {
        button.type = "button";
        button.onclick = () => callback.current({ event: data.event! });
      } else if (!preview && data.open) {
        button.type = "button";
        button.onclick = () => callback.current({ message: data.open! });
      } else if (!preview && data.id && data.task && view.grants.ai.some((g) => g.id === data.task)) {
        button.type = "button";
        button.append(" · AI");
        button.title = "Run AI task · " + data.task;
        button.onclick = () => callback.current({ message: data.id!, task: data.task! });
      } else if (!preview && data.id && action.success && view.grants.actions.includes(action.data)) {
        button.type = "button";
        button.onclick = () => callback.current({ message: data.id!, action: action.data });
      } else {
        const rawType = (button.getAttribute("type") ?? "").trim().toLowerCase();
        const inEventForm = Boolean(button.closest("form[data-event]"));
        const isFormButton = inEventForm && (rawType === "" || rawType === "submit" || rawType === "reset");
        if (!isFormButton) button.disabled = true;
      }
    }
    for (const form of fragment.querySelectorAll("form")) {
      const eventName = form.dataset.event;
      form.onsubmit = (e) => {
        e.preventDefault();
        if (eventName !== undefined) {
          callback.current({ event: eventName, values: serializeFormValues(form) });
        }
      };
    }
    for (const control of fragment.querySelectorAll<ExtensionControl>(
      "input[data-change-event], select[data-change-event], textarea[data-change-event]",
    )) {
      const eventName = control.dataset.changeEvent;
      if (eventName === undefined) continue;
      control.onchange = () => {
        callback.current({ event: eventName, values: serializeControlValue(control) });
      };
    }
    doc.head.querySelectorAll("style")[1]!.textContent = view.css;
    doc.body.replaceChildren(fragment);
    restoreFrameState(doc, saved);
    // Let the app handle its rebindable sidebar shortcuts and Undo while a tab button has focus,
    // without intercepting keys typed into form controls.
    doc.onkeydown = (event) => {
      if (!shouldForwardKeydown(event)) return;
      const press = new KeyboardEvent("keydown", {
        key: event.key, code: event.code, altKey: event.altKey, ctrlKey: event.ctrlKey, metaKey: event.metaKey,
        shiftKey: event.shiftKey, repeat: event.repeat, cancelable: true,
      });
      if (!window.dispatchEvent(press)) event.preventDefault();
    };
  }, [view, preview]);
  const theme = useCallback(() => {
    const root = frame.current?.contentDocument?.documentElement;
    if (!root) return;
    const css = getComputedStyle(document.documentElement);
    for (const key of ["background", "foreground", "muted-foreground", "sidebar-primary", "raise-1", "raise-2", "shade-rgb", "lite-rgb", "sa", "la"]) {
      root.style.setProperty("--" + key, css.getPropertyValue("--" + key));
    }
  }, []);
  useEffect(() => {
    const observer = new MutationObserver(theme);
    observer.observe(document.documentElement, { attributes: true });
    return () => observer.disconnect();
  }, [theme]);
  useEffect(paint, [paint]);
  return <iframe ref={frame} sandbox="allow-same-origin" title={view.manifest.name} srcDoc={shell}
    onLoad={() => { theme(); paint(); }} className="min-h-0 w-full flex-1 rounded-2xl border-0" />;
}
