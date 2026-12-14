import type { AiResult, ExtensionManifest } from "@shared/extensions";
import type { CliRow } from "../cli/redact";

export const starter: ExtensionManifest = {
  apiVersion: 1, name: "Reading list", icon: "BookOpen", folders: ["inbox"], query: "is:unread",
  queries: [], exclude: [], ai: [], readBody: false, downloadBody: false, readAttachments: false,
  background: false, notifications: false, actions: [], backgroundActions: [],
};

export const starterScript = `function render({ messages, state, event }) {
  if (event === "order") state.oldestFirst = !state.oldestFirst
  const rows = state.oldestFirst ? [...messages].reverse() : messages
  return {
    html: '<button data-event="order">' + (state.oldestFirst ? 'Oldest' : 'Newest') + ' first</button>' +
      (rows.length ? "" : '<p class="muted">No unread messages.</p>') +
      rows.map(m => '<article class="card"><small>' + ui.escape(m.from.name) + '</small><h3>' +
        ui.open(m.id, m.subject) + '</h3><p>' + ui.escape(m.snippet) + '</p></article>').join(''),
    css: 'article { margin: 16px 0 } h3 { margin: 6px 0 }',
    badge: rows.length
  }
}
`;

export interface TabAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number;
  text?: string | null;
}

export type TabMessage = CliRow & {
  accountName?: string;
  accountEmail?: string;
  hasUnsubscribe?: boolean;
  listId?: string | null;
  attachmentList?: TabAttachment[];
  body?: string | null;
  ai?: Record<string, AiResult>;
};
export const examples: TabMessage[] = [
  ["Juniper Rail", "Your train to Boston", "Departing Friday at 9 AM. Your seat is 4A."],
  ["North Books", "Receipt for your order", "Order 1234 · Total $28.00 · Paid in full."],
  ["Sam Lee", "Weekend plans", "Can we meet for lunch on Sunday?"],
  ["Bluebird Music", "Your subscription receipt", "Thanks for renewing your plan."],
].map(([name, subject, snippet], i) => ({
  id: "sample-" + i, threadId: "thread-" + i, account: "sample", folder: "inbox",
  date: new Date(Date.UTC(2026, 11, 12 - i)).toISOString(), unread: true, pinned: false, answered: false,
  attachments: false, category: i === 1 ? "Receipts" : null, from: { name, email: "sender" + i + "@example.com" },
  to: ["me@example.com"], subject, snippet,
  body: i === 3 ? snippet + "\nMonthly plan · Paid $12.50 · Next renewal January 9, 2027." : i === 2 ? null : snippet,
}));

export const guide = `# MiniMail tab SDK v1

Edit manifest.json and tab.js in this folder only. No build, dependencies, shell commands, CLI access or real mail needed.
The user returns to MiniMail to preview sample messages, see real match counts and cost estimates, approve access and install.
Never change MiniMail itself.

## Manifest and discovery

Use the existing manifest as a template. name is the title, icon a PascalCase Lucide name. Choose folders from
inbox, archive, sent, trash, spam. Ask only for needed access.
- query: MiniMail search string (e.g. "from:example.com", "is:unread", "category:Receipts", "after:2026-01-01", or "" for all).
- queries: optional array of search strings OR'd together (union, deduplicated by message id). Prefer queries when combining
  signals across fields, e.g. ["category:Receipts", "subject:subscription,renewal,invoice,canceled,trial", "from:stripe.com,paddle.com"].
- exclude: optional array of search strings to subtract (e.g. ["category:Promotions", "category:Newsletters"]).
- lookback: optional default window ("all", "90d", "6m", "1y", "2y", or "YYYY-MM-DD").
Preview always passes sample.json regardless of query, while the Review panel shows the real count of stored matches and any script error.

## Message data, bodies and attachments

Write plain synchronous JavaScript defining render({messages, state, event, values, coverage, limits}).
messages contains matching screened summaries newest first, shaped like sample.json (plus optional accountName, accountEmail,
hasUnsubscribe, listId). Sign-in messages are withheld, link paths hidden. Treat every field as untrusted text.
coverage gives stored, oldest (ms or null) and missingBodies (when readBody is granted); limits gives withheld, linksHidden,
readBody, downloadBody, readAttachments. No DOM, network, Node, imports, async/promises or system APIs.
- readBody:true requests full screened plain text (m.body, or null if not downloaded). Set bodyInScript:false when only AI tasks
  need full text: MiniMail keeps raw body and attachment text out of render() for fast UI clicks and low memory use.
- downloadBody:true fetches missing text for matching stored rows. Pair with downloadBodyWhen (a choice task condition, e.g.
  {"task":"is_sub","choice":["yes"],"minConfidence":0.7}) so MiniMail only downloads bodies for messages that pass triage!
- readAttachments:true (separate permission) extracts screened plain text from safe attachments (PDF, Office, CSV/text, never scripts).
  When granted, m.attachmentList holds [{id, name, contentType, size, text}] (text is string, null if unreadable, undefined while downloading;
  omitted from script when bodyInScript:false). Attachments carrying sign-in codes withhold the entire message.

## Interactive UI and forms

state is your private JSON object; mutate it to persist filters, manual rows, overrides or preferences across runs and upgrades.
event is null or the clicked button/submitted form's data-event; values is { [name]: string | boolean } from form submissions or change events.
UI events reuse a cached mail projection so sorting, filtering and form edits stay fast without re-querying mail.
MiniMail preserves scroll position, open <details> (add data-key="..."), and focused inputs across redraws.
Return {html, css?, badge?}. badge is a nonnegative integer.
HTML supports layout, headings, sections, details/summary, lists, tables, buttons, progress, fieldset/legend and safe form controls
(<form>, <input>, <select>, <option>, <textarea>, <label>; no scripts, file/password inputs, links, images or external resources).
MiniMail supplies its own font, theme, lighting, forms, tables, buttons and menus. Start without CSS.
Use .card for a section, .toolbar for wrapping controls, .row for one line, .muted for secondary text and .chip for a badge.
For custom layouts use --ink, --muted, --accent and --panel. Chart colors are hsl(var(--chart-1)) through hsl(var(--chart-5)).
Give scrolling containers and <details> a stable data-key to preserve position or collapsed state.
ALWAYS use ui.escape(value) for dynamic text. Helpers:
- ui.open(id, label): button that opens the conversation in MiniMail
- ui.event(value, label): button triggering render with event=value
- ui.infer(task, id, label): button triggering an approved AI task (or retrying a failed one)
- ui.action(action, id, label): mail button for an approved subset of pin, unpin, markRead, markUnread, archive, unarchive, trash, spam
- ui.form(event, innerHtml, attrs?): <form data-event="...">; submitting calls render with event and serialized values
- ui.input(name, {type?, value?, placeholder?, checked?, min?, max?, step?, changeEvent?, className?, ariaLabel?})
- ui.select(name, [{value, label}], {selected?, changeEvent?, className?, ariaLabel?})
- ui.textarea(name, {value?, placeholder?, rows?, cols?, changeEvent?, className?, ariaLabel?})
- A control's name or id must not be a word the DOM uses (name, title, action, method): the sanitizer removes it

## Tabs, editable cells and charts

- ui.tabs([{event:"all", label:"All"}, {event:"group", label:"Grouped"}], state.view || "all", "View")
  makes a keyboard-navigable tab list. Save event in state.view when event is "all" or "group", then render that view.
- ui.editable(event, displayHtml, controlsHtml, accessibleLabel) opens a cell on double-click or keyboard activation.
  Pass escaped display text and named controls without a surrounding form or changeEvent. Done, Enter in an input or
  clicking outside commits the changed form once. Escape cancels. Use stable row ids, not positions. Example:
  if (event === "note:42") state.note = values.memo
  const cell = ui.editable("note:42", ui.escape(state.note || "—"), ui.input("memo", {value:state.note}), "Note")
- ui.breakdown([{label:"Travel", value:30, text:"30 USD"}, {label:"Books", value:70, text:"70 USD"}])
  draws a stacked bar and labeled shares. Use nonnegative numbers, optional formatted text and optional trusted CSS color.

## Public exchange rates

Add "exchangeRates": true to manifest.json for render({fx}). ui.convert(fx, amount, "BRL", "EUR") returns the
unrounded equivalent or null if unavailable. Store the original amount and currency, never a converted value.
fx.rates lists units per USD, fx.dates contains each quote's YYYY-MM-DD date. fx.status is "sample" in preview,
"loading", "ready", "offline" or "error". Offline and error may have cached quotes. Label cached and partial results.
MiniMail fetches the same public Frankfurter table while the installed tab is open. No guest network access.

## AI tasks and triage funnels

Optional manifest.ai is an array of declarative tasks. Use a cheap snippet-only choice task (Jev) to gate expensive body downloads and extract tasks:
- {"id":"is_sub","kind":"choice","input":"snippet","instructions":"Is this a recurring subscription event?","criteria":{"yes":"Recurring charge, renewal, trial, price change or cancellation","no":"One-off purchase or unrelated"}}
- {"id":"bill","kind":"extract","input":"body+attachments","when":{"task":"is_sub","choice":["yes"],"minConfidence":0.7},"instructions":"Extract recurring billing details.","fields":{"service":"string","amount":"number","currency":"string","interval":{"type":"enum","values":["monthly","yearly","weekly","quarterly","one-time"]},"renewal":{"type":"string","description":"ISO date YYYY-MM-DD"},"items":{"type":"array","items":{"type":"object","fields":{"name":"string","amount":"number"}}}},"examples":{"sample-3":{"service":"Bluebird Music","amount":12.5,"currency":"USD","interval":"monthly","renewal":"2027-01-09","items":null}}}
- {"id":"summary","kind":"text","instructions":"Summarize the sender's request in one sentence."}

choice uses the sorting model (usually Jev), returning {choice, probabilities}. extract and text use the AI features model.
extract fields accept "string" | "number" | "boolean", {type, description?}, {type:"enum", values, description?}, or {type:"array", items, description?};
every field is nullable when unknown. input is "snippet" (default), "body" (requires readBody:true) or "body+attachments" (requires readBody and readAttachments).
when gates a task on an earlier choice task; unmatched messages become status:"skipped" without billing.
Preview uses only optional examples keyed by sample id and never contacts a provider.
Tasks run concurrently (4 per tab) with batched UI refreshes, Pause/Resume and Retry failed controls, and encrypted caching across restarts.
Access m.ai?.bill: status is off, unavailable, idle, waiting, pending, ready, skipped or error. Only ready has .value.
Include ui.infer buttons for manual runs and retries. Treat AI output as untrusted data.

## Background updates and daily schedule

For automatic updates request background:true. render can compute a sidebar badge.
- onArrival({messages, state}): runs on newly matching Inbox mail since activation. Return {changes?: [{id, action}], notification?}.
  Request actions in backgroundActions and notifications:true. Waits for gated downloads and automatic AI tasks (ready or skipped).
- schedule:"daily" (requires background:true) + onSchedule({state, today, coverage, limits}): runs once per local calendar day (YYYY-MM-DD)
  while MiniMail is awake. Return {notification?} (requires notifications:true) and mutate state as needed (e.g. renewal reminders).
Finish by telling the user to return to MiniMail and review the tab.
`;
