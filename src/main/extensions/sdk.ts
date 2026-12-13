/** Injected into the guest interpreter, never into the app's JavaScript environment. */
export const sdk = `
const ui = (() => {
  const INPUT_TYPES = new Set(["text", "search", "number", "date", "checkbox", "hidden", "radio"])
  function escape(value) {
    return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;").replaceAll("'", "&#39;")
  }
  function attr(name, value) {
    return value == null ? "" : ' ' + name + '="' + escape(value) + '"'
  }
  function flag(name, value) {
    return value ? ' ' + name : ""
  }
  function button(attributes, label) {
    return '<button ' + attributes + '>' + escape(label) + '</button>'
  }
  function form(event, body, attrs) {
    const o = typeof attrs === "string" ? { className: attrs } : (attrs || {})
    return '<form' + attr("data-event", event) + attr("class", o.className ?? o.class) +
      attr("id", o.id) + attr("aria-label", o.ariaLabel) + '>' + (body ?? "") + '</form>'
  }
  function input(name, opts) {
    const o = opts || {}
    const type = INPUT_TYPES.has(o.type) ? o.type : "text"
    return '<input' + attr("type", type) + attr("name", name) + attr("value", o.value) +
      attr("placeholder", o.placeholder) + flag("checked", o.checked) + attr("min", o.min) +
      attr("max", o.max) + attr("step", o.step) + flag("disabled", o.disabled) + flag("readonly", o.readonly) +
      attr("data-change-event", o.changeEvent) + attr("class", o.className ?? o.class) +
      attr("id", o.id) + attr("aria-label", o.ariaLabel) + '>'
  }
  function select(name, options, opts) {
    const o = opts || {}
    const items = Array.isArray(options) ? options : []
    const body = items.map((item) => {
      const val = item && typeof item === "object" ? item.value : item
      const label = item && typeof item === "object" ? (item.label ?? item.value) : item
      const isSelected = o.selected != null ? String(val) === String(o.selected) : Boolean(item && typeof item === "object" && item.selected)
      return '<option' + attr("value", val) + flag("selected", isSelected) + '>' + escape(label) + '</option>'
    }).join("")
    return '<select' + attr("name", name) + flag("disabled", o.disabled) +
      attr("data-change-event", o.changeEvent) + attr("class", o.className ?? o.class) +
      attr("id", o.id) + attr("aria-label", o.ariaLabel) + '>' + body + '</select>'
  }
  function textarea(name, opts) {
    const o = opts || {}
    return '<textarea' + attr("name", name) + attr("placeholder", o.placeholder) +
      attr("rows", o.rows) + attr("cols", o.cols) + flag("disabled", o.disabled) + flag("readonly", o.readonly) +
      attr("data-change-event", o.changeEvent) + attr("class", o.className ?? o.class) +
      attr("id", o.id) + attr("aria-label", o.ariaLabel) + '>' + escape(o.value) + '</textarea>'
  }
  return {
    escape,
    open: (id, label) => button('data-open="' + escape(id) + '"', label),
    event: (value, label) => button('data-event="' + escape(value) + '"', label),
    infer: (task, id, label) => button('data-task="' + escape(task) + '" data-id="' + escape(id) + '"', label),
    action: (action, id, label) => button('data-action="' + escape(action) + '" data-id="' + escape(id) + '"', label),
    form,
    input,
    select,
    textarea
  }
})()
`;
