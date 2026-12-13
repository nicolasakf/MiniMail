# Future ideas

Ideas that are decided to be worth doing but are not started. Each one says what it is, what is already settled,
and what is still open. Move an entry into `AGENTS.md` (as a rule) once it is built.

## Further work on custom sidebar tabs

The installed SDK v1 and its compatibility rules are in [AGENTS.md](../AGENTS.md#custom-sidebar-tabs-extensions).
Open questions for later are how people could share tabs and which additional mail capabilities to expose.
Attachment text, contacts, list queries and commands that require confirmation would each need an explicit
permission model and the same screening or approval as the corresponding CLI operation.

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
