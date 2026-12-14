import frameStyles from "@/styles/extension.css?inline";
import DOMPurify from "dompurify";
import { useCallback, useEffect, useRef } from "react";

import { extensionActionSchema, type ExtensionAction, type ExtensionView, type FormValues } from "@shared/extensions";
import {
  SANITIZE_CONFIG, bindCellEditors, bindTabs, captureFrameState, restoreFrameState, sanitizeInputElements,
  serializeControlValue, serializeFormValues, shouldForwardKeydown, type ExtensionControl,
} from "@/lib/extension-dom";

/** Only MiniMail's constant markup goes into srcdoc. Guest CSS is assigned as text and the body is an inert fragment. */
const shell = `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>${frameStyles}</style><style></style></head><body></body></html>`;

interface FrameProps {
  view: ExtensionView;
  preview: boolean;
  click: (event: { event: string; values?: FormValues } | { message: string; task: string } | { message: string; action?: ExtensionAction }) => void;
}

export function ExtensionFrame({ view, preview, click }: FrameProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const callback = useRef(click);
  callback.current = click;
  const deferred = useRef<(() => void) | null>(null);
  const paint = useCallback(function redraw() {
    const doc = frame.current?.contentDocument;
    if (!doc?.body || doc.URL !== "about:srcdoc") return;
    // A mail refresh must not close an editor or overwrite a half-typed correction.
    if (doc.querySelector("form:popover-open")) {
      deferred.current = redraw;
      return;
    }
    deferred.current = null;
    const tabFocus = doc.activeElement?.getAttribute("role") === "tab" ? doc.activeElement.getAttribute("data-event") : null;
    const saved = captureFrameState(doc);
    const fragment = DOMPurify.sanitize(view.html, SANITIZE_CONFIG);
    sanitizeInputElements(fragment);
    for (const button of fragment.querySelectorAll("button")) {
      const data = button.dataset;
      const action = extensionActionSchema.safeParse(data.action);
      if (button.matches(".mm-cell > button")) continue;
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
    // The sandbox does not allow form submission, so no submit event ever fires: the submit button and Enter send it.
    for (const form of fragment.querySelectorAll<HTMLFormElement>("form[data-event]")) {
      const send = () => callback.current({ event: form.dataset.event!, values: serializeFormValues(form) });
      for (const button of form.querySelectorAll("button")) {
        const data = button.dataset;
        if (data.event !== undefined || data.open !== undefined || data.id !== undefined) continue;
        if ((button.getAttribute("type") ?? "").trim().toLowerCase() === "reset") continue;
        button.type = "button";
        button.onclick = send;
      }
      form.onkeydown = (e) => {
        if (e.key !== "Enter" || e.isComposing || (e.target as Element).tagName !== "INPUT") return;
        e.preventDefault();
        send();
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
    bindTabs(fragment);
    bindCellEditors(fragment, (event, values) => callback.current({ event, values }), () => deferred.current?.());
    doc.head.querySelectorAll("style")[1]!.textContent = view.css;
    doc.body.replaceChildren(fragment);
    restoreFrameState(doc, saved);
    if (tabFocus !== null) {
      const tabs = doc.querySelectorAll<HTMLButtonElement>('.mm-tabs button[role="tab"]');
      [...tabs].find((tab) => tab.dataset.event === tabFocus)?.focus({ preventScroll: true });
    }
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
  }, [view.html, view.css, view.grants, preview]);
  const theme = useCallback(() => {
    const root = frame.current?.contentDocument?.documentElement;
    if (!root) return;
    const css = getComputedStyle(document.documentElement);
    root.style.colorScheme = css.colorScheme;
    root.style.fontSize = css.fontSize;
    for (const key of [
      "background", "foreground", "muted-foreground", "sidebar-primary", "raise-1", "raise-2", "raise-3",
      "shade-rgb", "lite-rgb", "sa", "la", "font-sans", "pressed", "glow", "float", "face-hover-soft",
      "key-tint", "key-tint-hover", "chart-1", "chart-2", "chart-3", "chart-4", "chart-5",
      "amber", "purple", "success", "destructive", "tile-s", "tile-l", "tile-ink",
    ]) {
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
    onLoad={() => {
      const doc = frame.current?.contentDocument;
      document.fonts.forEach((font) => { if (font.family === "Saira") doc?.fonts.add(font); });
      theme();
      paint();
    }} className="min-h-0 w-full flex-1 rounded-2xl border-0" />;
}
