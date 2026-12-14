# Sidebar tabs and AI

Create a tab from **+** or choose **Edit with…** in an existing tab. MiniMail gives the coding agent a draft with the current SDK guide, a manifest, a script and synthetic messages. Review the preview, real stored match counts, estimated maximum AI cost and permissions in MiniMail before enabling it. Editing a draft leaves the last approved version live, even after restarting MiniMail. Choose **Review update** to see the unapplied draft with sample data. **Apply update** makes the reviewed version live with the selected permissions. **Back to live tab** leaves the installed version unchanged.

**Allow all** selects every available optional permission the draft requests, including automatic AI processing of matching history, which may incur charges. **Revoke all** clears those choices. Both buttons edit the pending selection. Enabled tabs still receive matching summaries. Disable a tab to stop its access.

## Example — subscription receipts (Jev triage → PDF/body extract)

A tab can combine union `queries`, `exclude`, `lookback`, a cheap snippet-only Jev `choice` gate, gated body/attachment downloads (`downloadBodyWhen`), structured `extract` enums/arrays, and `bodyInScript: false` so raw bodies stay out of QuickJS renders. Add this to the manifest alongside its name, icon and API version.

```json
{
  "folders": ["inbox", "archive"],
  "queries": ["category:Receipts", "subject:receipt,renewal,invoice,subscription,canceled"],
  "exclude": ["category:Promotions"],
  "lookback": "1y",
  "readBody": true,
  "bodyInScript": false,
  "downloadBody": true,
  "downloadBodyWhen": { "task": "is_sub", "choice": ["yes"], "minConfidence": 0.7 },
  "readAttachments": true,
  "ai": [
    {
      "id": "is_sub",
      "kind": "choice",
      "input": "snippet",
      "instructions": "Is this email about a recurring subscription (charge, renewal, trial, price change or cancellation)?",
      "criteria": {
        "yes": "Recurring subscription billing or status event",
        "no": "One-time purchase or unrelated email"
      },
      "examples": {
        "sample-3": { "choice": "yes", "probabilities": { "yes": 0.96, "no": 0.04 } }
      }
    },
    {
      "id": "bill",
      "kind": "extract",
      "input": "body+attachments",
      "when": { "task": "is_sub", "choice": ["yes"], "minConfidence": 0.7 },
      "instructions": "Extract the recurring service, amount paid, ISO currency, renewal date and billing interval. Leave unsupported fields null.",
      "fields": {
        "service": "string",
        "amount": "number",
        "currency": "string",
        "renewal": { "type": "string", "description": "ISO date YYYY-MM-DD" },
        "interval": { "type": "enum", "values": ["monthly", "yearly", "weekly", "quarterly", "one-time"] }
      },
      "examples": {
        "sample-3": { "service": "Bluebird Music", "amount": 12.5, "currency": "USD", "renewal": "2027-01-09", "interval": "monthly" }
      }
    }
  ]
}
```

Read the result inside `render` and optionally add safe declarative forms (`ui.form`, `ui.input`, `ui.select`) for filtering or manual overrides. A control's name or id must not be a word the DOM uses (`name`, `title`, `action`, `method`): the sanitizer removes it. Always handle a missing or skipped answer.

```js
function render({ messages, state, event, values }) {
  if (event === "filter" && values) state.q = String(values.q ?? "");
  const q = (state.q ?? "").toLowerCase();
  const rows = q ? messages.filter(m => (m.subject + " " + m.from.name).toLowerCase().includes(q)) : messages;
  return {
    html: ui.form("filter", ui.input("q", { type: "search", value: state.q ?? "", placeholder: "Filter receipts..." }) + " <button>Filter</button>") +
      rows.map(m => {
        const result = m.ai?.bill
        const title = ui.open(m.id, m.subject)
        let detail = ui.escape(result?.status ?? "off")
        if (result?.status === "ready") {
          const { service, amount, currency } = result.value
          detail = ui.escape([service, amount, currency].filter(x => x != null).join(" "))
        } else if (result?.status === "idle" || result?.status === "error") {
          detail = ui.infer("bill", m.id, "Read receipt")
        }
        return '<article class="card">' + title + ' ' + detail + '</article>'
      }).join("")
  }
}
```

## Native controls and charts

Start with the built-in styles for buttons, tables, fields, select menus, and the classes `.card`, `.toolbar`, `.row`, `.chip` and `.muted`. The frame shares MiniMail’s Saira font, light and dark themes, accent, and lighting. Give scrolling containers and disclosures a stable `data-key` to keep their position and expanded state when new mail arrives.

```js
function render({ state, event, values }) {
  if (event === "all" || event === "group") state.view = event
  if (event === "edit:42") state.note = values.memo
  const tabs = ui.tabs([{ event: "all", label: "All" }, { event: "group", label: "Grouped" }], state.view || "all", "View")
  const note = ui.editable("edit:42", ui.escape(state.note || "—"), ui.input("memo", { value: state.note }), "Note")
  const chart = ui.breakdown([{ label: "Books", value: 30, text: "30 USD" }, { label: "Travel", value: 70, text: "70 USD" }])
  return { html: tabs + (state.view === "group" ? chart : note) }
}
```

- `ui.tabs` sends the selected event on click or arrow keys. Choose unique event names.
- `ui.editable` takes display HTML and named controls. Escape dynamic text and use stable row ids. Double-click or press Enter to edit. Done, Enter in an input, or clicking outside submits changed values together. Escape cancels. MiniMail defers background redraws until the editor closes.
- `ui.breakdown` calculates percentages from nonnegative values. Supply optional formatted `text` and a trusted CSS `color` per item. The default palette uses the app’s chart colors.

## Public exchange rates

With `"exchangeRates": true` in the reviewed manifest, `render({ fx })` receives [Frankfurter reference rates](https://frankfurter.dev/). Each quote in `fx.rates` is units per USD, with its own ISO date in `fx.dates`. Keep original amounts with their currency. Use `ui.convert(fx, amount, from, to)` for display and round after aggregation. It returns `null` for missing prices or quotes. Same-currency values do not require a quote.

Preview uses synthetic rates (`fx.status === "sample"`). The main process fetches one fixed table while the approved tab is open, with no mail or user choices in the request. The first render can show `loading`. On success the status is `ready`. Refresh runs hourly or when the person clicks Refresh. Requests time out after 10 seconds and failed reads retry after five minutes while open, awake and online. Mark cached quotes as such during `offline` or `error` and flag incomplete totals.

## What approval covers

| Task | MiniMail setting | Result in `message.ai[id].value` |
| --- | --- | --- |
| `choice` with a `criteria` map of labels to descriptions | Sorting model, usually Jev, through Vercel, OpenRouter or TypeSafe | `{ choice, probabilities }` |
| `extract` with a `fields` map (`string`, `number`, `boolean`, `enum`, `array`) | AI features model through Vercel or OpenRouter | Object with nullable typed fields |
| `text` with instructions | AI features model through Vercel or OpenRouter | Generated string |

Each task starts off. **When I click** allows the tab’s AI buttons. **New Inbox matches** processes matching Inbox deliveries after activation. **All matches, including history** can trigger a paid call per matching message (respecting `when` gates and `lookback`), including older mail downloaded later. Background access separately allows automatic tasks while the tab is closed. Enabling AI grants no additional mail actions.

- **Performance & concurrency:** Automatic AI runs up to 4 concurrent calls per tab in a background queue with batched UI refreshes (every 1.5 s or on completion) and backoff on consecutive failures. UI form/filter events reuse a cached mail projection, and `bodyInScript: false` omits raw bodies and attachment text from QuickJS renders. The live header offers **Pause / Resume** and **Retry failed**, and Manage offers **Reset state** and **Clear AI cache**.
- **Attachments (`readAttachments`):** Separate opt-in permission. MiniMail extracts text locally from PDFs, Office files (`.docx`, `.xlsx`, `.pptx`) and plain text/CSV/HTML attachments, caches extracted text encrypted in `mail.sqlite` (`tab_attachments`, version 7), rejects scripts/executables, masks links, and withholds the entire message if a sign-in code is found inside an attachment.
- **Daily schedule (`schedule: "daily"`):** Separate opt-in checkbox under Background. Runs `onSchedule({ state, today, coverage, limits })` at most once per local calendar day (`YYYY-MM-DD`) while MiniMail is awake and online, allowing scheduled notifications (e.g., upcoming renewal reminders) from `state`.
- **Privacy & billing:** The key stays in MiniMail. Changing the model or provider requires review. Vercel requests include zero data retention (`zeroDataRetention: true`). Encrypted `tab_answers` reuses answers for unchanged inputs, task and model across restarts; failed calls are never auto-retried. `onArrival` waits until all automatic tasks on a delivery are `ready` or `skipped`. Removing a tab or account deletes its cached answers and attachments.

## Current limitations

- **Discovery.** Queries run over locally stored mail; plain search words cannot discover a message whose body is not downloaded yet. Match likely categories, senders or subjects first (with `queries` / `exclude` / `lookback`), and gate deeper fetches with `downloadBodyWhen`. Unlisted history requires MiniMail to have downloaded the rows.
- **Content.** Sign-in mail (including codes detected inside PDF/Office attachments) is withheld. Link paths stay masked. Scanned/image-only PDFs, encrypted PDFs, embedded images and raw HTML are not readable.
- **AI.** Prompts are fixed in the reviewed manifest and run per message (with `when` gating from `choice` tasks). No free-form calls from JavaScript, multi-message synthesis prompts, per-tab model overrides or hard spend caps (only pre-approval maximum cost estimates and Pause/Resume). Models can make mistakes—always keep a `ui.open` link to the source email.
- **Interaction & network.** Safe declarative forms (`<form>`, `<input>`, `<select>`, `<textarea>`) and private JSON `state` work with scroll/focus preservation, but there is no client-side iframe JavaScript, drag-and-drop, file upload, external libraries or direct network access. The optional exchange-rate table comes from MiniMail.
- **Automation.** `onArrival` supports separately approved notifications and reversible per-message actions on new Inbox mail; `onSchedule` supports daily local checks while MiniMail is running. Tabs cannot send mail, delete permanently, unsubscribe or run while the Mac is asleep.
- **Runtime.** Guest code runs synchronously in a disposable QuickJS worker with a 5-second timeout per run. Preview renders synthetic sample data (while Review shows real stored match counts and any script error in preview).
