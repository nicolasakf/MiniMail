/**
 * The `mailto:` links other apps hand to MiniMail once it is the default mail app, read as RFC 6068
 * describes them. A link is written by whoever made the page, so only the address, subject and body
 * fields are taken: it can never attach a file, pick the sending account or send anything.
 */

import { parseRecipients, uniqueContacts } from "./recipients";
import { MAX_DRAFT_TEXT } from "./schemas";
import type { Contact } from "./types";

/** What a link asks the composer to hold; the person still reads it and presses Send. */
export interface MailLink {
  to: Contact[];
  cc: Contact[];
  bcc: Contact[];
  /** Entries that are not addresses, kept so they show in their boxes instead of vanishing. */
  pendingText: { to: string; cc: string; bcc: string };
  subject: string;
  body: string;
}

/** Whether MiniMail is what macOS opens email links with. */
export interface DefaultMailState {
  /** Only the installed app can be chosen: a development run would register Electron instead. */
  available: boolean;
  isDefault: boolean;
  /** The app that opens them now, by the name macOS shows; empty when none does. */
  appName: string;
}

const MAX_RECIPIENTS = 500;
const MAX_PENDING_TEXT = 2000;
const MAX_SUBJECT = 2000;

/** `decodeURIComponent` that leaves a broken escape as it was written instead of failing on the whole value. */
function decode(value: string): string {
  return value.replace(/(?:%[0-9a-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // expected: the bytes are not UTF-8 (an old Latin-1 link); they stay as written.
      return run;
    }
  });
}

function recipients(values: readonly string[]): { contacts: Contact[]; rest: string } {
  const { contacts, invalid } = parseRecipients(values.join(","));
  return {
    contacts: uniqueContacts(contacts).slice(0, MAX_RECIPIENTS),
    rest: invalid.join(", ").slice(0, MAX_PENDING_TEXT),
  };
}

/** Null when the text is not a `mailto:` link. */
export function parseMailto(url: string): MailLink | null {
  const match = /^mailto:([^?]*)(?:\?(.*))?$/is.exec(url.trim());
  if (!match) return null;
  const fields = new Map<string, string[]>([["to", [decode(match[1])]]]);
  for (const pair of (match[2] ?? "").split("&")) {
    const equals = pair.indexOf("=");
    if (equals < 0) continue;
    const name = decode(pair.slice(0, equals)).toLowerCase();
    // A "+" is a plus sign here, not a space (RFC 6068, unlike a web form).
    fields.set(name, [...(fields.get(name) ?? []), decode(pair.slice(equals + 1))]);
  }
  const to = recipients(fields.get("to") ?? []);
  const cc = recipients(fields.get("cc") ?? []);
  const bcc = recipients(fields.get("bcc") ?? []);
  return {
    to: to.contacts,
    cc: cc.contacts,
    bcc: bcc.contacts,
    pendingText: { to: to.rest, cc: cc.rest, bcc: bcc.rest },
    // One line: a subject with a line break would otherwise write mail headers of its own.
    subject: (fields.get("subject")?.[0] ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_SUBJECT),
    body: (fields.get("body")?.[0] ?? "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
      .slice(0, MAX_DRAFT_TEXT),
  };
}
