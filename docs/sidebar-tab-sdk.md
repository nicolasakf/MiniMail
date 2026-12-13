# Sidebar tabs and AI

Create a tab from **+** or choose **Edit with…** in an existing tab. MiniMail gives the coding agent a draft with the current SDK guide, a manifest, a script and synthetic messages. Review the preview, real stored match counts, estimated maximum AI cost and permissions in MiniMail before enabling it. Editing the draft leaves the installed version running until you approve an update.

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

Read the result inside `render` and optionally add safe declarative forms (`ui.form`, `ui.input`, `ui.select`) for filtering or manual overrides. Always handle a missing or skipped answer.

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
- **Interaction & network.** Safe declarative forms (`<form>`, `<input>`, `<select>`, `<textarea>`) and private JSON `state` work with scroll/focus preservation, but there is no client-side iframe JavaScript, drag-and-drop, file upload, external libraries or network access (a tab cannot sync with Notion or fetch live FX rates).
- **Automation.** `onArrival` supports separately approved notifications and reversible per-message actions on new Inbox mail; `onSchedule` supports daily local checks while MiniMail is running. Tabs cannot send mail, delete permanently, unsubscribe or run while the Mac is asleep.
- **Runtime.** Guest code runs synchronously in a disposable QuickJS worker with a 5-second timeout per run. Preview renders synthetic sample data (while Review shows real stored match counts and any script error in preview).
