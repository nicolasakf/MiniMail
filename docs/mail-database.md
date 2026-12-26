# The mail database

`mail.sqlite`, in MiniMail's application data folder (`~/Library/Application Support/MiniMail/` on macOS), with its
`-wal` and `-shm` files. It holds what grows with the mail: a copy of the list row of every message on the servers and the
text of the downloaded ones, each conversation's category, the conversations the person merged by hand, the previews a sort
could not download, and the sender logos.

It was called `message-text.sqlite`, from when it held only text; an existing file is renamed at start
(`src/main/mail-database-file.ts`).

Code: `src/main/body-store.ts` (opens the file, upgrades it, saved text), `src/main/row-store.ts` (rows, folders),
`src/main/classification-table.ts` (categories of conversations), `src/main/thread-link-table.ts` (merged conversations)
and `src/main/logos/logo-cache.ts` (logos).

## Diagram

```mermaid
erDiagram
    folders ||--o{ rows : "account, folder"
    rows ||--o| bodies : "account, folder, native"
    rows ||--o| preview_failures : "account, folder, native"

    meta {
        TEXT key PK
        TEXT value
    }
    folders {
        TEXT account PK
        TEXT folder PK
        TEXT validity
        BLOB delta "encrypted"
        INTEGER complete
        TEXT top
    }
    rows {
        TEXT account PK
        TEXT folder PK
        TEXT native PK
        INTEGER date
        BLOB data "encrypted"
    }
    bodies {
        TEXT account PK
        TEXT folder PK
        TEXT native PK
        TEXT scope PK
        INTEGER size
        INTEGER saved
        INTEGER accessed
        BLOB data "encrypted"
    }
    classifications {
        TEXT account PK
        TEXT thread PK "hash"
        INTEGER manual
        BLOB data "encrypted"
    }
    thread_links {
        TEXT account PK
        TEXT thread PK "hash"
        BLOB data "encrypted"
    }
    snoozes {
        TEXT account PK
        TEXT thread PK "hash"
        BLOB data "encrypted"
    }
    preview_failures {
        TEXT account PK
        TEXT folder PK
        TEXT native PK
        INTEGER attempts
        INTEGER failed
    }
    logos {
        INTEGER id PK
        BLOB data "encrypted"
    }
```

The lines are how the tables relate. SQLite does not enforce them: there are no foreign keys, and the code removes
rows from each table itself. `meta`, `classifications`, `thread_links`, `snoozes` and `logos` stand alone: a conversation is known only inside the
encrypted `data` of its rows.

All tables are `WITHOUT ROWID`. Times are milliseconds since 1970.

## The shared key columns

| Column | Meaning |
| --- | --- |
| `account` | MiniMail's id for the account. A removed and re-added account gets a new one. |
| `folder` | `inbox`, `sent`, `drafts`, `archive`, `trash`, `spam` or `pinned`. |
| `native` | The server's id of the message in that folder: the IMAP UID, or the Outlook (Graph) id. It changes when the message moves. For mail of an extra IMAP mailbox: `<key>.<UIDVALIDITY>.<UID>` (see below). |

`pinned` is a view of the Inbox. `rows` and `folders` list it as its own folder; `bodies` saves its text under `inbox`.

### Extra IMAP mailboxes

Each folder has one IMAP mailbox of its own. The server's other mailboxes are shown inside the Inbox (a second Sent,
Drafts, Trash, Spam or Archive mailbox inside that folder), and their messages are rows of that folder. A UID is only
unique inside its mailbox, so `native` is `<key>.<UIDVALIDITY>.<UID>`, where `key` is the first 16 characters of the
SHA-256 of the mailbox's path. The folder's own mailbox keeps the plain UID, as files written before this did.

Each extra mailbox also has a row in `folders`, with `folder` = `<folder>/<key>`: `validity`, `complete` and `top` mean
what they do for a folder. It appears once the mailbox has been downloaded the first time. When the server no longer has
the mailbox, its rows, text and `folders` row are removed.

## `rows`: one per message listed

| Column | Meaning |
| --- | --- |
| `account`, `folder`, `native` | Primary key. |
| `date` | When the message was received. Plain, so the newest can be picked without decrypting. |
| `data` | Encrypted JSON of a `MessageSummary` (`src/shared/types.ts`). |

`data` holds: `id`, `accountId`, `folder`, `threadId`, `internetId`, `from`, `to`, `subject`, `snippet` (about 500
characters), `date`, `unread`, `pinned`, `answered`, `hasAttachments`, `authenticated`, `unsubscribe`, `signal` and
`categoryId` (always null here; see `classifications`). `partial: true` marks a row saved from its
headers alone, with an empty `snippet`.

Index `rows_date (account, folder, date)`.

No limit on the number of rows. A refresh covers the newest 500 of each folder; the lists read the older ones from here
as they are scrolled, and the Dashboard and search read all of them. Read, unread and
pinned are current for the newest 500, and may be out of date on older rows.

## `folders`: one per account and folder

| Column | Meaning |
| --- | --- |
| `account`, `folder` | Primary key. |
| `validity` | IMAP: the folder's UIDVALIDITY. If the server changes it, the folder's rows and text are discarded. Outlook: the word `graph`. |
| `delta` | Outlook only: encrypted JSON of the change feed position (`link`, `since`, `syncedAt`). Otherwise null. |
| `complete` | `1` once the folder's whole history has been downloaded. |
| `top` | How far the history download got. See below. Empty before it starts. |

| `top` | `complete = 0` | `complete = 1` |
| --- | --- | --- |
| IMAP | empty | the highest UID downloaded; the next run asks for higher ones |
| Outlook | `start time\|oldest date reached`, where a stopped download resumes | the time of the last run; the next asks for mail changed since |

`drafts` and `pinned` have no history download, so they stay at `0`.

## `bodies`: the saved text

| Column | Meaning |
| --- | --- |
| `account`, `folder`, `native`, `scope` | Primary key. `scope` is the IMAP UIDVALIDITY the text was saved under, empty for Outlook, and `id` for mail of an extra IMAP mailbox (its `native` already carries the UIDVALIDITY). |
| `size` | Bytes of `data`. |
| `saved` | When the text was written. |
| `accessed` | The rank for eviction: when it was last opened, or the message's own date if it was downloaded ahead of time and never opened (pinned mail: when downloaded). |
| `data` | Encrypted JSON of `cc`, `replyTo`, `messageId`, `references`, `html`, `text`, `attachments` (names, types and sizes), `invitation` and `inline` (embedded images, listed only). |

Index `bodies_accessed (accessed)`.

A saved `invitation` without `timeZone` was written before the calendar's own time zones were read and may hold the
wrong time: the message is downloaded again when opened, and the new row replaces it.

Attachment files are not stored, and neither is the text of drafts. When `sum(size)` passes the limit set on the
Advanced page, the rows with the lowest `accessed` are deleted. The limit does not count `rows`.

## `classifications`: the category of each conversation

| Column | Meaning |
| --- | --- |
| `account`, `thread` | Primary key. `thread` is the SHA-256 of the conversation's `threadId`, which can be a Message-ID naming a domain. |
| `manual` | `1` when the person chose the category. Sorting again leaves those. |
| `data` | Encrypted JSON of `categoryId` (null: none), `probability` and `at`. |

No limit on the number of rows. The categories themselves (names and descriptions) are in `categories.json`. A hand-picked
category exists only here: it cannot be downloaded again.

## `thread_links`: conversations merged by hand

A reply can arrive under another thread id than the conversation it belongs to (the other person's client dropped the
headers, or changed the subject). **Merge** shows such conversations as one: the stored rows keep the thread id the
server gave them, and the main process rewrites it on the way out (`ThreadLinks`, `src/main/thread-links.ts`), so the
lists, categories, priority and mute marks, search and the CLI see one conversation. **Split** and Undo delete the rows.

| Column | Meaning |
| --- | --- |
| `account`, `thread` | Primary key. `thread` is the SHA-256 of the server's thread id of the conversation that joins another. |
| `data` | Encrypted JSON of `thread` and `main` (the server's thread ids of the joined and the main conversation) and `at`. |

One row per conversation that joins, each pointing straight at the main one (never at another joined one): a group of
three has two rows. The main conversation has no row. The rows are read once at start and kept in memory; no limit on
their number. A category chosen by hand for a joined conversation is copied to the main one when it has none, in
`classifications`; the joined conversation's own answer stays there, so a split gives it back.

## `snoozes`: conversations put away until a time

| Column | Meaning |
| --- | --- |
| `account`, `thread` | Primary key. `thread` is the SHA-256 of the conversation's thread id. |
| `data` | Encrypted JSON of `threadId`, `at` (when it was snoozed), `until` (when it comes back), `newest` (the date of its latest message then: anything later from someone else is an answer), `awaiting` (the latest message was the person's own, so the reminder is about a missing reply), `firedAt` (when it came back; null: still waiting) and `seenAt` (when the person looked at it; null: not yet). |

One row per snoozed conversation, no limit on their number, read once at start and kept in memory. A row is removed when
somebody answers, when the person stops or dismisses it, when the conversation is archived or deleted, and with its account.
It exists only here: the server is never told.

## `preview_failures`: previews a sort could not download

| Column | Meaning |
| --- | --- |
| `account`, `folder`, `native` | Primary key: the message, as in `rows`. |
| `attempts` | How many times its preview was asked for and did not come. |
| `failed` | When it last failed. The sort asks again 24 hours later. |

Past 5 failures (the 6th) an error is logged and the sort stops asking. A row is removed when the preview arrives, with
its message or account, and all of them when a new sort starts.

## `logos`: sender logos and photos

| Column | Meaning |
| --- | --- |
| `id` | Primary key, in the order written. |
| `data` | Encrypted JSON of `key` (`site:<domain>` or `person:<hash>`), `dataUrl` (null: none found) and `expires`. |

At most 500 rows, oldest dropped first.

## `meta`

One row: `version`, the format of the file, now `8`.

| Version | Tables |
| --- | --- |
| 1 | `meta`, `bodies` |
| 2 | adds `rows` and `folders`; the lists move here from `mail-cache.json`, which is then removed |
| 3 | adds `classifications` and `logos`; they move here from `categories.json` (whose `classifications` is then written empty) and `logos.json`, which is then removed |
| 4 | adds `preview_failures` |
| 5 | adds `thread_links` |
| 6 | adds `tab_answers` (the AI answers of sidebar tabs) |
| 7 | adds `tab_attachments` (the text of attachments sidebar tabs read) |
| 8 | adds `snoozes` |

A change to any table, or to what `data` holds, needs a step in `STEPS` (`body-store.ts`) and a test that opens the old
format. A file from a newer version of MiniMail is left alone.

## Encryption

Each `data` and `delta` value is encrypted with a key kept in the macOS Keychain. Account ids, folder names, server ids,
dates, sizes, thread hashes, `manual`, `validity` and `top` are plain. Without the Keychain nothing is written, and rows are kept in memory only.

## Looking inside

Read-only, so a running app is not disturbed:

```bash
sqlite3 -readonly ~/Library/Application\ Support/MiniMail/mail.sqlite ".schema"
```

```bash
sqlite3 -readonly ~/Library/Application\ Support/MiniMail/mail.sqlite "select folder, count(*) from rows group by folder"
```
