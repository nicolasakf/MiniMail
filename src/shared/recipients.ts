import type { Contact } from "./types";

/** Splits on commas, semicolons and newlines, except inside a quoted display name. */
function splitOutsideQuotes(input: string): string[] {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  for (const char of input) {
    if (char === '"') inQuotes = !inQuotes;
    if (!inQuotes && (char === "," || char === ";" || char === "\n")) {
      parts.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts;
}

const ADDRESS_PATTERN =/^(?:"?([^"<]*?)"?\s*)?<([^<>@\s]+@[^<>@\s]+)>$|^([^<>@\s,;]+@[^<>@\s,;]+)$/;

/** Whether `email` is a plain address ("a@x.com"): something, an @, something, and no spaces or commas. */
export function isValidAddress(email: string): boolean {
  return /^[^<>@\s,;]+@[^<>@\s,;]+$/.test(email);
}

/**
 * Parses what the user typed into a recipient box ("a@x.com, Bob <b@y.com>").
 * Anything that is not an address is reported back so the UI can flag it.
 */
export function parseRecipients(input: string): { contacts: Contact[]; invalid: string[] } {
  const contacts: Contact[] = [];
  const invalid: string[] = [];
  for (const part of splitOutsideQuotes(input)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const match = ADDRESS_PATTERN.exec(trimmed);
    if (!match) {
      invalid.push(trimmed);
    } else if (match[2]) {
      contacts.push({ name: (match[1] ?? "").trim(), email: match[2] });
    } else {
      contacts.push({ name: "", email: match[3] });
    }
  }
  return { contacts, invalid };
}

/** The same address once, in the order first given. */
export function uniqueContacts(contacts: readonly Contact[]): Contact[] {
  const seen = new Set<string>();
  return contacts.filter((contact) => {
    const key = contact.email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface ResolvedRecipients {
  to: Contact[];
  cc: Contact[];
  bcc: Contact[];
  /** Typed text that is not an address. */
  invalid: string[];
}

/** The chips plus whatever complete addresses were typed and not yet turned into chips. */
export function resolveRecipients(fields: {
  to: readonly Contact[]; cc: readonly Contact[]; bcc: readonly Contact[];
  toText: string; ccText: string; bccText: string;
}): ResolvedRecipients {
  const to = parseRecipients(fields.toText);
  const cc = parseRecipients(fields.ccText);
  const bcc = parseRecipients(fields.bccText);
  // A chip can hold something that is not an address (it is shown in red); it never gets sent to.
  const bad = (list: readonly Contact[]) => list.filter((contact) => !isValidAddress(contact.email));
  const good = (list: readonly Contact[]) => list.filter((contact) => isValidAddress(contact.email));
  return {
    to: uniqueContacts([...good(fields.to), ...to.contacts]),
    cc: uniqueContacts([...good(fields.cc), ...cc.contacts]),
    bcc: uniqueContacts([...good(fields.bcc), ...bcc.contacts]),
    invalid: [
      ...bad(fields.to).map((contact) => contact.email),
      ...to.invalid,
      ...bad(fields.cc).map((contact) => contact.email),
      ...cc.invalid,
      ...bad(fields.bcc).map((contact) => contact.email),
      ...bcc.invalid,
    ],
  };
}
