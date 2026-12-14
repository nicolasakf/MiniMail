import type { FormValues } from "@shared/extensions";

export const SAFE_INPUT_TYPES = new Set(["text", "search", "number", "date", "checkbox", "hidden", "radio"]);

/**
 * Attributes whose value is a name or an id, never a link. DOMPurify drops an attribute whose value looks like an unknown
 * URL scheme unless it is listed as safe, which silently disabled a button such as `ui.event("edit:netflix", …)`.
 */
const NOT_LINKS = [
  "data-open", "data-event", "data-task", "data-action", "data-id", "data-change-event", "data-key", "aria-label", "data-edit-event",
];

export const SANITIZE_CONFIG = {
  ADD_URI_SAFE_ATTR: NOT_LINKS,
  ALLOWED_TAGS: [
    "article", "aside", "section", "header", "footer", "main", "div", "span", "p", "b", "i", "em", "strong",
    "h1", "h2", "h3", "h4", "h5", "h6", "br", "hr", "small", "time", "ul", "ol", "li", "dl", "dt", "dd",
    "table", "thead", "th", "tr", "tbody", "td", "tfoot", "caption", "button", "pre", "code", "details", "summary",
    "form", "input", "select", "option", "optgroup", "textarea", "label", "progress", "fieldset", "legend",
  ],
  ALLOWED_ATTR: [
    "class", "style", "colspan", "rowspan", "open", "data-open", "data-event", "data-task", "data-action", "data-id",
    "type", "name", "value", "placeholder", "checked", "selected", "disabled", "readonly", "min", "max", "step",
    "rows", "cols", "for", "label", "data-change-event", "data-key", "aria-label", "data-edit-event", "title", "id", "role", "aria-selected",
  ],
  ALLOW_DATA_ATTR: false,
  RETURN_DOM_FRAGMENT: true as const,
};

export type ExtensionControl = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

export interface SavedFocusState {
  tag: "INPUT" | "SELECT" | "TEXTAREA";
  id: string;
  name: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

export interface SavedFrameState {
  scrollTop: number;
  scrollLeft: number;
  details: Map<string, boolean>;
  scroll: Map<string, { top: number; left: number }>;
  openDetailsIndices: number[];
  focus: SavedFocusState | null;
}

function safeName(name: string | null | undefined): string | null {
  if (!name || name === "__proto__" || Object.hasOwn(Object.prototype, name)) return null;
  return name;
}

/** Forces every `<input>` to an allowlisted safe type, stripping password/file values. */
export function sanitizeInputElements(root: ParentNode): void {
  for (const input of root.querySelectorAll("input")) {
    const rawAttr = input.getAttribute("type");
    const raw = (rawAttr ?? "").trim().toLowerCase();
    if (!SAFE_INPUT_TYPES.has(raw)) {
      if (raw === "password" || raw === "file") {
        input.removeAttribute("value");
        input.value = "";
      }
      input.setAttribute("type", "text");
    } else if (raw !== rawAttr) {
      input.setAttribute("type", raw);
    }
  }
}

/** Serializes a single form control to `{ [name]: string | boolean }`. */
export function serializeControlValue(el: ExtensionControl): FormValues {
  const name = safeName(el.name || el.getAttribute("name"));
  if (!name) return {};
  const tag = el.tagName.toUpperCase();
  if (tag === "INPUT") {
    const input = el as HTMLInputElement;
    const type = (input.type || input.getAttribute("type") || "text").toLowerCase();
    if (type === "checkbox") return { [name]: Boolean(input.checked) };
    if (type === "radio") return input.checked ? { [name]: input.value } : {};
    return { [name]: input.value };
  }
  return { [name]: el.value };
}

/** Serializes all enabled named controls inside a `<form>` cleanly. */
export function serializeFormValues(form: HTMLFormElement): FormValues {
  const values: FormValues = {};
  const controls = form.querySelectorAll<ExtensionControl>("input, select, textarea");
  for (const control of controls) {
    if (control.disabled) continue;
    const name = safeName(control.name || control.getAttribute("name"));
    if (!name) continue;
    const tag = control.tagName.toUpperCase();
    if (tag === "INPUT") {
      const input = control as HTMLInputElement;
      const type = (input.type || input.getAttribute("type") || "text").toLowerCase();
      if (type === "checkbox") {
        values[name] = Boolean(input.checked);
      } else if (type === "radio") {
        if (input.checked) values[name] = input.value;
      } else {
        values[name] = input.value;
      }
    } else {
      values[name] = control.value;
    }
  }
  return values;
}

/** Captures scroll position, open `<details>`, and active form control focus/selection before repainting. */
export function captureFrameState(doc: Document): SavedFrameState {
  const scroller = doc.scrollingElement ?? doc.documentElement ?? doc.body;
  const scrollTop = scroller?.scrollTop ?? 0;
  const scrollLeft = scroller?.scrollLeft ?? 0;

  const details = new Map<string, boolean>();
  const scroll = new Map<string, { top: number; left: number }>();
  for (const el of doc.querySelectorAll("[data-key]")) {
    if (el.scrollTop || el.scrollLeft) scroll.set(el.getAttribute("data-key")!, { top: el.scrollTop, left: el.scrollLeft });
  }
  const openDetailsIndices: number[] = [];
  doc.querySelectorAll("details").forEach((detail, index) => {
    const isOpen = Boolean((detail as HTMLDetailsElement).open || detail.hasAttribute("open"));
    const key = detail.getAttribute("data-key");
    if (key) details.set(key, isOpen);
    else if (isOpen) openDetailsIndices.push(index);
  });

  let focus: SavedFocusState | null = null;
  const active = doc.activeElement as (Element & Partial<HTMLInputElement>) | null;
  if (active && typeof active.tagName === "string") {
    const tag = active.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
      const id = active.getAttribute("id") ?? active.id ?? "";
      const name = active.getAttribute("name") ?? active.name ?? "";
      if (id || name) {
        let selectionStart: number | null = null;
        let selectionEnd: number | null = null;
        if (tag === "INPUT" || tag === "TEXTAREA") {
          try {
            if (typeof active.selectionStart === "number") selectionStart = active.selectionStart;
            if (typeof active.selectionEnd === "number") selectionEnd = active.selectionEnd;
          } catch {
            // expected: non-text inputs (checkbox, date, number, radio) do not expose selection ranges.
          }
        }
        focus = { tag, id, name, selectionStart, selectionEnd };
      }
    }
  }

  return { scrollTop, scrollLeft, details, scroll, openDetailsIndices, focus };
}

/** Restores open `<details>`, focused form control + text cursor, and scroll offsets after repainting. */
export function restoreFrameState(doc: Document, saved: SavedFrameState): void {
  const indexSet = new Set(saved.openDetailsIndices);
  doc.querySelectorAll("details").forEach((detail, index) => {
    const key = detail.getAttribute("data-key");
    if (key && saved.details.has(key)) detail.open = saved.details.get(key)!;
    else if (!key && indexSet.has(index)) detail.open = true;
  });
  if (saved.scroll.size) {
    for (const el of doc.querySelectorAll("[data-key]")) {
      const offset = saved.scroll.get(el.getAttribute("data-key")!);
      if (!offset) continue;
      el.scrollTop = offset.top;
      el.scrollLeft = offset.left;
    }
  }

  if (saved.focus) {
    const { tag, id, name, selectionStart, selectionEnd } = saved.focus;
    const candidates = Array.from(doc.querySelectorAll<ExtensionControl>(tag.toLowerCase()));
    const idOf = (el: Element) => el.getAttribute("id") ?? el.id ?? "";
    const nameOf = (el: ExtensionControl) => el.getAttribute("name") ?? el.name ?? "";
    const target =
      candidates.find((el) => idOf(el) === id && nameOf(el) === name) ??
      (id ? candidates.find((el) => idOf(el) === id) : undefined) ??
      (name ? candidates.find((el) => nameOf(el) === name) : undefined);

    if (target && !target.disabled) {
      try {
        target.focus({ preventScroll: true });
      } catch {
        // expected: older DOM environments may not accept FocusOptions on focus().
        target.focus();
      }
      if (
        (tag === "INPUT" || tag === "TEXTAREA") &&
        selectionStart !== null &&
        selectionEnd !== null &&
        typeof (target as HTMLInputElement).setSelectionRange === "function"
      ) {
        try {
          const length = (target as HTMLInputElement).value.length;
          const start = Math.min(selectionStart, length);
          const end = Math.min(selectionEnd, length);
          (target as HTMLInputElement).setSelectionRange(start, end);
        } catch {
          // Non-text inputs throw on setSelectionRange.
        }
      }
    }
  }

  const scroller = doc.scrollingElement ?? doc.documentElement ?? doc.body;
  if (scroller) {
    scroller.scrollTop = saved.scrollTop;
    scroller.scrollLeft = saved.scrollLeft;
  }
}

/** Cross-realm safe check (works inside `about:srcdoc` iframes where `instanceof Element` fails). */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown; closest?: (selector: string) => unknown };
  if (typeof el.tagName === "string") {
    const tag = el.tagName.toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  }
  if (el.isContentEditable === true) return true;
  if (typeof el.closest === "function") {
    return Boolean(el.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])'));
  }
  return false;
}

/** Whether a keydown inside the extension iframe should be forwarded to MiniMail's main window. */
export function shouldForwardKeydown(event: { key: string; target: EventTarget | null }): boolean {
  if (!isEditableTarget(event.target)) return true;
  return event.key === "Escape";
}

/** The guest supplies inert labels and controls. The host alone opens, positions and commits the editor. */
export function bindCellEditors(
  fragment: ParentNode,
  commit: (event: string, values: FormValues) => void,
  closed: () => void,
) {
  for (const form of fragment.querySelectorAll<HTMLFormElement>(".mm-cell > form[data-edit-event]")) {
    const trigger = form.previousElementSibling as HTMLButtonElement | null;
    if (trigger?.tagName !== "BUTTON") continue;
    trigger.type = "button";
    form.popover = "auto";
    const save = form.ownerDocument.createElement("button");
    save.type = "button";
    save.textContent = "Done";
    form.append(save);
    let before = "";
    let cancel = false;
    const open = () => {
      if (form.matches(":popover-open")) return;
      const doc = form.ownerDocument;
      const box = trigger.getBoundingClientRect();
      const width = doc.documentElement.clientWidth;
      const height = doc.documentElement.clientHeight;
      cancel = false;
      before = JSON.stringify(serializeFormValues(form));
      form.showPopover();
      form.style.left = Math.max(12, Math.min(box.left, width - form.offsetWidth - 12)) + "px";
      form.style.top = Math.max(12, Math.min(box.top - 8, height - form.offsetHeight - 12)) + "px";
      const control = form.querySelector<ExtensionControl>("input:not([type=hidden]),select,textarea");
      control?.focus({ preventScroll: true });
      if (control?.tagName === "INPUT") (control as HTMLInputElement).select();
    };
    trigger.ondblclick = open;
    trigger.onclick = (event) => { if (event.detail === 0) open(); }; // Keyboard or assistive activation.
    save.onclick = () => { if (form.reportValidity()) form.hidePopover(); };
    form.onkeydown = (e) => {
      if (e.isComposing) return;
      if (e.key === "Escape") cancel = true;
      else if (e.key !== "Enter" || (e.target as Element).tagName !== "INPUT") return;
      e.preventDefault();
      e.stopPropagation();
      if (cancel || form.reportValidity()) form.hidePopover();
    };
    form.onbeforetoggle = (event) => {
      if ((event as ToggleEvent).newState !== "closed") return;
      const values = serializeFormValues(form);
      if (!cancel && JSON.stringify(values) !== before && form.checkValidity()) {
        commit(form.dataset.editEvent!, values);
      } else {
        form.reset();
      }
      queueMicrotask(closed);
    };
  }
}

export function bindTabs(fragment: ParentNode) {
  for (const list of fragment.querySelectorAll(".mm-tabs")) {
    const tabs = [...list.querySelectorAll<HTMLButtonElement>('button[role="tab"]')];
    tabs.forEach((tab, index) => {
      tab.tabIndex = tab.getAttribute("aria-selected") === "true" ? 0 : -1;
      tab.onkeydown = (event) => {
        const step = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0;
        if (!step) return;
        event.preventDefault();
        event.stopPropagation();
        const next = tabs[(index + step + tabs.length) % tabs.length];
        next.focus();
        next.click();
      };
    });
  }
}
