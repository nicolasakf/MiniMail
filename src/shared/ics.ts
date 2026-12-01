import { meetingLinkIn, normalizeLink } from "./links";
import type { Contact, Invitation, InvitationResponse } from "./types";

/** One `NAME;PARAM=value:value` line of an iCalendar file. */
export interface IcsLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** The first event of an iCalendar file, with its lines kept so a reply can quote them back. */
export interface IcsEvent {
  /** The calendar's METHOD (REQUEST, CANCEL, REPLY, ...), upper-cased, or null. */
  method: string | null;
  uid: string;
  sequence: number;
  lines: IcsLine[];
  /** The calendar's own time zones (VTIMEZONE), by TZID: the lines of each STANDARD and DAYLIGHT part. */
  zones: Map<string, IcsLine[][]>;
}

/** Undoes RFC 5545 line folding: a line that starts with a space or tab continues the one before. */
function unfold(text: string): string[] {
  const lines: string[] = [];
  for (const raw of text.split(/\r\n|\n|\r/)) {
    if ((raw.startsWith(" ") || raw.startsWith("\t")) && lines.length > 0) lines[lines.length - 1] += raw.slice(1);
    else lines.push(raw);
  }
  return lines;
}

/** Splits at the first `:` that is not inside a quoted parameter value. */
function parseLine(line: string): IcsLine | null {
  let quoted = false;
  let colon = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === ":" && !quoted) {
      colon = index;
      break;
    }
  }
  if (colon <= 0) return null;
  const [name, ...rawParams] = splitOutsideQuotes(line.slice(0, colon), ";");
  const params: Record<string, string> = {};
  for (const rawParam of rawParams) {
    const equals = rawParam.indexOf("=");
    if (equals <= 0) continue;
    params[rawParam.slice(0, equals).toUpperCase()] = rawParam.slice(equals + 1).replace(/^"|"$/g, "");
  }
  return { name: name.toUpperCase(), params, value: line.slice(colon + 1) };
}

function splitOutsideQuotes(text: string, separator: string): string[] {
  const parts: string[] = [];
  let quoted = false;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '"') quoted = !quoted;
    else if (text[index] === separator && !quoted) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/** The time zones a calendar defines for itself. */
function zonesOf(all: readonly IcsLine[]): Map<string, IcsLine[][]> {
  const zones = new Map<string, IcsLine[][]>();
  let zone: { name: string; parts: IcsLine[][] } | null = null;
  let part: IcsLine[] | null = null;
  for (const line of all) {
    const value = line.value.trim().toUpperCase();
    const marksPart = value === "STANDARD" || value === "DAYLIGHT";
    if (line.name === "BEGIN" && value === "VTIMEZONE") zone = { name: "", parts: [] };
    else if (!zone) continue;
    else if (line.name === "BEGIN" && marksPart) part = [];
    else if (line.name === "END" && marksPart && part) {
      zone.parts.push(part);
      part = null;
    } else if (line.name === "END" && value === "VTIMEZONE") {
      if (zone.name) zones.set(zone.name, zone.parts);
      zone = null;
      part = null;
    } else if (part) part.push(line);
    else if (line.name === "TZID") zone.name = unescapeText(line.value).trim();
  }
  return zones;
}

/** Reads the first VEVENT of an iCalendar file; null when there is none or it has no UID. */
export function parseIcs(text: string): IcsEvent | null {
  let method: string | null = null;
  let inEvent = false;
  let depth = 0;
  const lines: IcsLine[] = [];
  const all = unfold(text)
    .map(parseLine)
    .filter((line): line is IcsLine => line !== null);
  for (const line of all) {
    if (line.name === "BEGIN") {
      if (inEvent) depth += 1;
      else if (line.value.toUpperCase() === "VEVENT") inEvent = true;
      continue;
    }
    if (line.name === "END") {
      if (inEvent && depth > 0) depth -= 1;
      else if (inEvent) break;
      continue;
    }
    if (!inEvent) {
      if (line.name === "METHOD") method = line.value.trim().toUpperCase();
      continue;
    }
    if (depth === 0) lines.push(line); // Skip a VALARM's own lines.
  }
  const uid = lines.find((line) => line.name === "UID")?.value.trim();
  if (!uid) return null;
  const sequence = Number(lines.find((line) => line.name === "SEQUENCE")?.value) || 0;
  return { method, uid, sequence, lines, zones: zonesOf(all) };
}

const first = (event: IcsEvent, name: string): IcsLine | undefined => event.lines.find((line) => line.name === name);

/** Reverses iCalendar's TEXT escaping. */
export function unescapeText(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_match, char: string) => (char === "n" || char === "N" ? "\n" : char));
}

/** A `mailto:` calendar address as a contact. */
function contactOf(line: IcsLine | undefined): Contact | null {
  if (!line) return null;
  const email = line.value.replace(/^mailto:/i, "").trim();
  if (!email.includes("@")) return null;
  return { name: line.params.CN ?? "", email };
}

/** Milliseconds a zone is ahead of UTC at the given instant. */
function zoneOffset(timeZone: string, at: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(at));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second")) - Math.floor(at / 1000) * 1000;
}

/** `YYYYMMDDTHHMMSS` read as if it were UTC, so that wall-clock times compare as numbers; null when it is not one. */
function wallTime(value: string): number | null {
  const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(value.trim());
  if (!stamp) return null;
  const [, year, month, day, hour, minute, second] = stamp.map(Number);
  return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** `+0530` or `-0300` as milliseconds ahead of UTC. */
function utcOffset(value: string): number | null {
  const parts = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(value);
  if (!parts) return null;
  const seconds = Number(parts[2]) * 3600 + Number(parts[3]) * 60 + Number(parts[4] ?? 0);
  return (parts[1] === "-" ? -seconds : seconds) * 1000;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/**
 * When a yearly rule (`FREQ=YEARLY;BYMONTH=3;BYDAY=2SU`) falls in `year`, at the time of day of `first`;
 * null for a rule of any other shape.
 */
function yearlyOnset(rule: string, first: number, year: number): number | null {
  const parts: Record<string, string | undefined> = Object.fromEntries(rule.toUpperCase().split(";").map((part) => part.split("=")));
  if (parts.FREQ !== "YEARLY" || parts.BYMONTHDAY || parts.BYYEARDAY || parts.BYWEEKNO) return null;
  const base = new Date(first);
  const month = parts.BYMONTH ? Number(parts.BYMONTH) - 1 : base.getUTCMonth();
  let day = base.getUTCDate();
  if (parts.BYDAY) {
    const match = /^([+-]?[1-5])(SU|MO|TU|WE|TH|FR|SA)$/.exec(parts.BYDAY);
    if (!match) return null;
    const nth = Number(match[1]);
    const weekday = WEEKDAYS.indexOf(match[2]);
    if (nth > 0) {
      day = 1 + ((weekday - new Date(Date.UTC(year, month, 1)).getUTCDay() + 7) % 7) + (nth - 1) * 7;
    } else {
      const last = new Date(Date.UTC(year, month + 1, 0));
      day = last.getUTCDate() - ((last.getUTCDay() - weekday + 7) % 7) + (nth + 1) * 7;
    }
  }
  return Date.UTC(year, month, day, base.getUTCHours(), base.getUTCMinutes(), base.getUTCSeconds());
}

/**
 * Milliseconds ahead of UTC at a wall-clock time, by the calendar's own definition of the zone: the offset of
 * the change that came last before it. Null when the definition is missing or cannot be read.
 */
function definedOffset(parts: readonly IcsLine[][] | undefined, wall: number): number | null {
  let latest: { at: number; offset: number } | null = null;
  let earliest: { at: number; offset: number } | null = null;
  for (const part of parts ?? []) {
    const value = (name: string) => part.find((line) => line.name === name)?.value.trim() ?? "";
    const start = wallTime(value("DTSTART"));
    const to = utcOffset(value("TZOFFSETTO"));
    const from = utcOffset(value("TZOFFSETFROM"));
    if (start === null || to === null || from === null) return null;
    const onsets = [start];
    for (const date of value("RDATE").split(",")) {
      const onset = wallTime(date);
      if (onset !== null) onsets.push(onset);
    }
    const rule = value("RRULE");
    if (rule) {
      const until = wallTime(/UNTIL=([^;]+)/i.exec(rule)?.[1] ?? "");
      const year = new Date(wall).getUTCFullYear();
      // A rule that has ended still says what the clocks have shown since its last change.
      for (const wanted of [year - 1, year, ...(until === null ? [] : [new Date(until).getUTCFullYear()])]) {
        const onset = yearlyOnset(rule, start, wanted);
        if (onset === null) return null;
        if (onset >= start && (until === null || onset <= until)) onsets.push(onset);
      }
    }
    for (const at of onsets) {
      if (at <= wall && (!latest || at > latest.at)) latest = { at, offset: to };
      if (!earliest || at < earliest.at) earliest = { at, offset: from };
    }
  }
  return (latest ?? earliest)?.offset ?? null;
}

/** Milliseconds ahead of UTC at a wall-clock time in a zone this runtime knows by name; null for any other name. */
function namedOffset(timeZone: string, wall: number): number | null {
  try {
    // The offset depends on the instant, which depends on the offset: one correction settles it.
    const guess = wall - zoneOffset(timeZone, wall);
    return zoneOffset(timeZone, guess);
  } catch {
    // expected: not a time zone name this runtime knows (Outlook writes Windows names); the calendar defines it.
    return null;
  }
}

interface ParsedTime {
  /** An ISO timestamp, or `YYYY-MM-DD` for an all-day value. */
  iso: string;
  allDay: boolean;
}

/**
 * DTSTART/DTEND as UTC (`...Z`), a time in a named zone, a floating time (read as UTC), or a date. Null when
 * the value is none of these, or its zone is neither known nor defined by the calendar: no time is better
 * than a wrong one.
 */
function parseTime(line: IcsLine | undefined, zones: IcsEvent["zones"]): ParsedTime | null {
  if (!line) return null;
  const value = line.value.trim();
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (date) return { iso: `${date[1]}-${date[2]}-${date[3]}`, allDay: true };
  const wall = wallTime(value);
  if (wall === null) return null;
  const zone = line.params.TZID;
  if (value.endsWith("Z") || !zone) return { iso: new Date(wall).toISOString(), allDay: false };
  const offset = namedOffset(zone, wall) ?? definedOffset(zones.get(zone), wall);
  return offset === null ? null : { iso: new Date(wall - offset).toISOString(), allDay: false };
}

/** The most of the organizer's notes that is kept. */
export const MAX_NOTES_CHARS = 4000;

/** Where to join the call: the calendar's own conference address, else a call link in the location or the notes. */
function joinUrlOf(event: IcsEvent, location: string | null, notes: string | null): string | null {
  for (const name of ["X-GOOGLE-CONFERENCE", "X-MICROSOFT-SKYPETEAMSMEETINGURL", "URL"]) {
    const address = first(event, name)?.value;
    const url = address ? normalizeLink(unescapeText(address)) : null;
    if (url) return url;
  }
  return meetingLinkIn(location) ?? meetingLinkIn(notes);
}

/** The invitation an iCalendar REQUEST or CANCEL describes; null for any other method. */
export function invitationFromIcs(event: IcsEvent): Invitation | null {
  if (event.method !== "REQUEST" && event.method !== "CANCEL") return null;
  const start = parseTime(first(event, "DTSTART"), event.zones);
  const end = parseTime(first(event, "DTEND"), event.zones);
  const summary = first(event, "SUMMARY")?.value;
  const location = first(event, "LOCATION")?.value;
  const place = location ? unescapeText(location).trim() || null : null;
  const description = first(event, "DESCRIPTION")?.value;
  const notes = description ? unescapeText(description).trim().slice(0, MAX_NOTES_CHARS) || null : null;
  return {
    uid: event.uid,
    method: event.method,
    title: summary ? unescapeText(summary).trim() || "(no title)" : "(no title)",
    start: start?.iso ?? null,
    end: end?.iso ?? null,
    allDay: start?.allDay ?? false,
    location: place,
    organizer: contactOf(first(event, "ORGANIZER")),
    response: null,
    url: event.method === "CANCEL" ? null : joinUrlOf(event, place, notes),
    notes,
    timeZone: first(event, "DTSTART")?.params.TZID ?? null,
  };
}

/**
 * The addresses the user may be answering as, best first: the account's own, then the one the message was sent
 * to when it was the only recipient (an alias of the account). With several, any of them may be someone else.
 */
export function replyAddresses(account: string, recipients: readonly string[]): string[] {
  const [only] = recipients;
  return recipients.length === 1 && only.toLowerCase() !== account.toLowerCase() ? [account, only] : [account];
}

/** The attendee line that stands for the user: the first of `own` (best first) that is a guest, else a new one. */
function attendeeFor(event: IcsEvent, own: readonly string[]): IcsLine {
  for (const address of own) {
    const wanted = address.toLowerCase();
    const found = event.lines.find(
      (line) => line.name === "ATTENDEE" && line.value.replace(/^mailto:/i, "").trim().toLowerCase() === wanted,
    );
    if (found) return found;
  }
  return { name: "ATTENDEE", params: {}, value: `mailto:${own[0] ?? ""}` };
}

const PARTSTAT: Record<InvitationResponse, string> = {
  accepted: "ACCEPTED",
  tentative: "TENTATIVE",
  declined: "DECLINED",
};

/** Folds a line to 75 characters, as RFC 5545 asks. */
function fold(line: string): string {
  const chunks: string[] = [];
  let rest = line;
  while (rest.length > 75) {
    chunks.push(rest.slice(0, 75));
    rest = ` ${rest.slice(75)}`;
  }
  chunks.push(rest);
  return chunks.join("\r\n");
}

function format(line: IcsLine): string {
  const params = Object.entries(line.params)
    .map(([key, value]) => `${key}=${/[;:,]/.test(value) ? `"${value}"` : value}`)
    .join(";");
  return `${line.name}${params ? `;${params}` : ""}:${line.value}`;
}

/** The reply an attendee sends back to the organizer (RFC 5546 METHOD:REPLY) for one event. */
export function buildReplyIcs(
  event: IcsEvent,
  response: InvitationResponse,
  own: readonly string[],
  displayName: string,
  now: Date = new Date(),
): string {
  const attendee = attendeeFor(event, own);
  const answer: IcsLine = {
    name: "ATTENDEE",
    params: { ...(attendee.params.CN || displayName ? { CN: attendee.params.CN ?? displayName } : {}), PARTSTAT: PARTSTAT[response] },
    value: attendee.value,
  };
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const keep = ["ORGANIZER", "DTSTART", "DTEND", "RECURRENCE-ID", "SUMMARY"];
  const body: IcsLine[] = [
    { name: "UID", params: {}, value: event.uid },
    { name: "SEQUENCE", params: {}, value: String(event.sequence) },
    { name: "DTSTAMP", params: {}, value: stamp },
    ...event.lines.filter((line) => keep.includes(line.name)),
    answer,
  ];
  return [
    "BEGIN:VCALENDAR",
    "PRODID:-//MiniMail//EN",
    "VERSION:2.0",
    "CALSCALE:GREGORIAN",
    "METHOD:REPLY",
    "BEGIN:VEVENT",
    ...body.map((line) => fold(format(line))),
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}

/** Who the reply goes to: the organizer, else whoever sent the invitation. */
export function replyRecipient(event: IcsEvent, sender: Contact): Contact {
  return contactOf(first(event, "ORGANIZER")) ?? sender;
}

/** The title and body line of the reply message. */
export function replyWording(
  response: InvitationResponse,
  title: string,
  name: string,
): { subject: string; text: string } {
  const verb = { accepted: "Accepted", tentative: "Tentative", declined: "Declined" }[response];
  const said = { accepted: "accepted", tentative: "tentatively accepted", declined: "declined" }[response];
  return { subject: `${verb}: ${title}`, text: `${name} has ${said} this invitation.` };
}
