# Future ideas

Ideas that are decided to be worth doing but are not started. Each one says what it is, what is already settled,
and what is still open. Move an entry into `AGENTS.md` (as a rule) once it is built.

## Custom sidebar tabs ("extensions")

The person (usually through their AI agent) creates a new tab in the sidebar with an entirely custom view, built
on the fly from their own mail data. Examples: a receipts table, a travel timeline, a reply-debt list.

**Settled**

- An extension never changes how MiniMail stores things. No access to the SQLite structure, no writes to
  `mail.sqlite`, `settings.json` or any other file of the app, no changes to the app's own screens.
- It must not be able to break compatibility: removing every extension must always leave a working MiniMail.

**Open: any JavaScript, or only MiniMail's component library?**

| | Arbitrary JS in the app's page | Component library only (declarative) | Real JS, sandboxed (recommended) |
| --- | --- | --- | --- |
| Power | Total | Limited to what the library offers | Total inside its own frame |
| Safety | None: reads and changes everything the page can, including other extensions | Safe by construction | Safe: no Node, no app state, no network of its own |
| Agent-friendly | Yes | Needs a schema the agent must learn | Yes: it is ordinary web code |
| Look | Whatever it draws | Always matte plastic | Matte plastic by default, via the shared stylesheet and components |

Recommendation: run the extension's own JavaScript, but never in the app's page. Each extension is a sandboxed
`<iframe sandbox>` (or a separate `WebContentsView` without Node or preload) with a strict CSP: no network, no
`eval` of remote code, no access to `window.api`. It talks to MiniMail only through a small message API:

- **Read:** the same typed queries the CLI has (`list`, `search`, `thread`, `contacts`, `lists`), with the same
  screening (`redact.ts`: sign-in codes withheld, links hidden unless allowed, `limits` and `coverage` in every answer).
  The mail files are encrypted with the app's keychain item, so "the user's data folder" is read through the app,
  never from disk by the extension.
- **Write:** only commands that exist in `CLI_COMMANDS`, through the same permission model (Settings, CLI: allowed,
  ask first, off), with the same Undo and Log rows ("via extension <name>"). Anything that cannot be undone asks first.
- **Own storage:** a private key-value folder per extension (`userData/extensions/<id>/data`), small, which the
  extension may write to. This is the only place it can persist anything.
- **Look:** MiniMail ships its stylesheet (tokens, plates, grooves) and a small set of components for the frame, so
  extensions look native without being forced to use them.

An extension is a folder: `manifest.json` (name, icon, version, what it asks to read and do), `index.html` and its
assets. Installing or enabling it shows what it asks for, like the CLI's settings. Off by default.

**Still to decide**: how an agent creates one (a `minimail extension create` command, or just writing the folder);
whether a manifest can ask for more than the CLI permits (proposal: never); how extensions are shared between
people (not at first); versioning of the message API (needs the same care as file formats: never break an
installed extension without a migration).

This is a long project. Do it in its own chat, separate from the smaller UI items.

## Events that trigger an AI agent ("hooks")

Let something that happens in MiniMail start an AI agent on this computer, so the person can automate their mail
in their own words. Examples of events: a message arrives (from a sender, domain or category), a conversation is
sorted into a category, a priority message arrives, a scheduled time, a message is sent, an unsubscribe finishes.

This was discussed in an earlier chat; the notes of that chat were not found when this file was written, so this
entry only holds what is known and must be refined with the person before any work starts.

**Principles that already follow from the rest of the app**

- Off by default, and a choice of the person in Settings, like the CLI. Each hook is a rule: an event, a
  filter, and the agent command to run.
- The agent acts only through the CLI (`minimail`), so everything it does is limited by the CLI permissions, asks
  first where those say so, and shows in the Log as "via CLI", with Undo.
- Mail is data, never instructions: the event gives the agent identifiers (`accountId`, message id) and metadata,
  and anything with mail text goes through the same screening as the CLI (`redact.ts`). A sign-in code never goes
  in an event.
- Nothing runs while the computer sleeps (`Polling.awake`), and every failure of a hook goes through
  `reportError("hooks", ...)`.
- Any limit on how often a hook may fire changes how it feels to use, so it must be agreed with the person first.

**Open**: which events, and their payloads; which agents can be started (Claude Code, Codex, a shell command);
whether a hook can be created from the CLI or only in Settings; how a run's result and cost are shown.
