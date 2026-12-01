import { describe, expect, it } from "vitest";

import { buildReplyIcs, invitationFromIcs, parseIcs, replyAddresses, replyRecipient, replyWording } from "./ics";

const REQUEST = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "METHOD:REQUEST",
  "BEGIN:VEVENT",
  "UID:abc-123@example.com",
  "SEQUENCE:2",
  "DTSTART:20261112T150000Z",
  "DTEND:20261112T160000Z",
  "SUMMARY:Planning\\, part 2",
  "LOCATION:Room 4\; Floor 2",
  'ORGANIZER;CN="Ada Lovelace":mailto:ada@example.com',
  "ATTENDEE;CN=Me;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:me@example.com",
  "ATTENDEE;PARTSTAT=ACCEPTED:mailto:ada@example.com",
  "BEGIN:VALARM",
  "TRIGGER:-PT15M",
  "END:VALARM",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

describe("parseIcs", () => {
  it("reads the event and skips its alarm", () => {
    const event = parseIcs(REQUEST)!;
    expect(event.method).toBe("REQUEST");
    expect(event.uid).toBe("abc-123@example.com");
    expect(event.sequence).toBe(2);
    expect(event.lines.some((line) => line.name === "TRIGGER")).toBe(false);
  });

  it("unfolds continued lines", () => {
    const event = parseIcs("BEGIN:VEVENT\r\nUID:u1\r\nSUMMARY:A very long\r\n  title\r\nEND:VEVENT")!;
    expect(event.lines.find((line) => line.name === "SUMMARY")?.value).toBe("A very long title");
  });

  it("returns null without an event or a UID", () => {
    expect(parseIcs("BEGIN:VCALENDAR\r\nEND:VCALENDAR")).toBeNull();
    expect(parseIcs("BEGIN:VEVENT\r\nSUMMARY:x\r\nEND:VEVENT")).toBeNull();
  });
});

describe("invitationFromIcs", () => {
  it("describes a request", () => {
    expect(invitationFromIcs(parseIcs(REQUEST)!)).toEqual({
      uid: "abc-123@example.com",
      method: "REQUEST",
      title: "Planning, part 2",
      start: "2026-11-12T15:00:00.000Z",
      end: "2026-11-12T16:00:00.000Z",
      allDay: false,
      location: "Room 4; Floor 2",
      organizer: { name: "Ada Lovelace", email: "ada@example.com" },
      response: null,
      url: null,
      notes: null,
      timeZone: null,
    });
  });

  it("reads the call link and the notes", () => {
    const withNotes = (...lines: string[]) => REQUEST.replace("SUMMARY:", [...lines, "SUMMARY:"].join("\r\n"));
    const notes = "DESCRIPTION:Agenda\\nJoin: https://us02web.zoom.us/j/123?pwd=x\\, see you";
    const read = (text: string) => invitationFromIcs(parseIcs(text)!);

    expect(read(withNotes(notes))).toMatchObject({
      url: "https://us02web.zoom.us/j/123?pwd=x",
      notes: "Agenda\nJoin: https://us02web.zoom.us/j/123?pwd=x, see you",
    });
    // The calendar's own conference address comes first, then the location.
    expect(read(withNotes(notes, "X-GOOGLE-CONFERENCE:https://meet.google.com/abc-defg-hij"))?.url).toBe("https://meet.google.com/abc-defg-hij");
    expect(read(withNotes("LOCATION:https://meet.google.com/abc-defg-hij"))?.url).toBe("https://meet.google.com/abc-defg-hij");
    // A file link in the notes is not a call; a cancelled meeting has nothing to join.
    expect(read(withNotes("DESCRIPTION:https://drive.google.com/file/d/abc/view"))?.url).toBeNull();
    expect(read(withNotes(notes).replace("METHOD:REQUEST", "METHOD:CANCEL"))?.url).toBeNull();
  });

  it("reads a time in a named zone", () => {
    const text = REQUEST.replace("DTSTART:20261112T150000Z", "DTSTART;TZID=America/Sao_Paulo:20261112T150000");
    // Brazil has no daylight saving time any more: UTC-3.
    expect(invitationFromIcs(parseIcs(text)!)?.start).toBe("2026-11-12T18:00:00.000Z");
    const winter = REQUEST.replace("DTSTART:20261112T150000Z", "DTSTART;TZID=America/New_York:20261112T150000");
    expect(invitationFromIcs(parseIcs(winter)!)?.start).toBe("2026-11-12T20:00:00.000Z");
  });

  it("reads a Windows zone name from the calendar's own definition", () => {
    const zone = (name: string, standard: string[], daylight: string[]) =>
      ["BEGIN:VTIMEZONE", `TZID:${name}`, "BEGIN:STANDARD", ...standard, "END:STANDARD", "BEGIN:DAYLIGHT", ...daylight, "END:DAYLIGHT", "END:VTIMEZONE"].join("\r\n");
    const flat = ["DTSTART:16010101T000000", "TZOFFSETFROM:-0300", "TZOFFSETTO:-0300"];
    const brazil = zone("E. South America Standard Time", flat, flat);
    const eastern = zone(
      "Eastern Standard Time",
      ["DTSTART:16010101T020000", "TZOFFSETFROM:-0400", "TZOFFSETTO:-0500", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=1SU;BYMONTH=11"],
      ["DTSTART:16010101T020000", "TZOFFSETFROM:-0500", "TZOFFSETTO:-0400", "RRULE:FREQ=YEARLY;INTERVAL=1;BYDAY=2SU;BYMONTH=3"],
    );
    const startAt = (definition: string, name: string, local: string) => {
      const text = REQUEST.replace("BEGIN:VEVENT", `${definition}\r\nBEGIN:VEVENT`).replace("DTSTART:20261112T150000Z", `DTSTART;TZID=${name}:${local}`);
      return invitationFromIcs(parseIcs(text)!)!;
    };

    expect(startAt(brazil, "E. South America Standard Time", "20261204T140000")).toMatchObject({
      start: "2026-12-04T17:00:00.000Z",
      timeZone: "E. South America Standard Time",
    });
    // Either side of both changes of the clocks (8 March and 1 November 2026).
    const at = (local: string) => startAt(eastern, "Eastern Standard Time", local).start;
    expect(at("20260307T120000")).toBe("2026-03-07T17:00:00.000Z");
    expect(at("20260309T120000")).toBe("2026-03-09T16:00:00.000Z");
    expect(at("20261031T120000")).toBe("2026-10-31T16:00:00.000Z");
    expect(at("20261102T120000")).toBe("2026-11-02T17:00:00.000Z");
  });

  it("gives no time rather than a wrong one for a zone nothing defines", () => {
    const text = REQUEST.replace("DTSTART:20261112T150000Z", "DTSTART;TZID=Customized Time Zone:20261112T150000");
    expect(invitationFromIcs(parseIcs(text)!)?.start).toBeNull();
  });

  it("reads an all-day event", () => {
    const text = REQUEST.replace("DTSTART:20261112T150000Z", "DTSTART;VALUE=DATE:20261112");
    const invitation = invitationFromIcs(parseIcs(text)!)!;
    expect(invitation.allDay).toBe(true);
    expect(invitation.start).toBe("2026-11-12");
  });

  it("describes a cancellation and ignores replies", () => {
    expect(invitationFromIcs(parseIcs(REQUEST.replace("METHOD:REQUEST", "METHOD:CANCEL"))!)?.method).toBe("CANCEL");
    expect(invitationFromIcs(parseIcs(REQUEST.replace("METHOD:REQUEST", "METHOD:REPLY"))!)).toBeNull();
  });
});

describe("buildReplyIcs", () => {
  const event = parseIcs(REQUEST)!;
  const now = new Date("2026-11-12T10:00:00Z");

  it("answers as the attendee that is the user", () => {
    const reply = buildReplyIcs(event, "accepted", ["ME@example.com"], "Me", now);
    expect(reply).toContain("METHOD:REPLY");
    expect(reply).toContain("UID:abc-123@example.com");
    expect(reply).toContain("SEQUENCE:2");
    expect(reply).toContain("DTSTAMP:20261112T100000Z");
    expect(reply).toContain("ATTENDEE;CN=Me;PARTSTAT=ACCEPTED:mailto:me@example.com");
    expect(reply.match(/ATTENDEE/g)).toHaveLength(1);
    expect(reply.endsWith("\r\n")).toBe(true);
  });

  it("maps the other answers", () => {
    expect(buildReplyIcs(event, "tentative", ["me@example.com"], "Me", now)).toContain("PARTSTAT=TENTATIVE");
    expect(buildReplyIcs(event, "declined", ["me@example.com"], "Me", now)).toContain("PARTSTAT=DECLINED");
  });

  it("answers as the account even when another guest comes first", () => {
    // The account is Ada's here; Me is also a recipient and comes first among the guests.
    const reply = buildReplyIcs(event, "accepted", replyAddresses("ada@example.com", ["me@example.com", "ada@example.com"]), "Ada", now);
    expect(reply).toContain("mailto:ada@example.com\r\nEND:VEVENT");
    expect(reply).not.toContain("mailto:me@example.com");
  });

  it("takes another address for the account's only when it was the one recipient", () => {
    expect(replyAddresses("me@example.com", ["alias@example.com"])).toEqual(["me@example.com", "alias@example.com"]);
    expect(replyAddresses("me@example.com", ["ME@example.com"])).toEqual(["me@example.com"]);
    expect(replyAddresses("me@example.com", ["ada@example.com", "alias@example.com"])).toEqual(["me@example.com"]);
    expect(replyAddresses("me@example.com", [])).toEqual(["me@example.com"]);
  });

  it("falls back to the account address when no attendee matches", () => {
    const reply = buildReplyIcs(event, "accepted", ["other@example.com"], "Other", now);
    expect(reply).toContain("mailto:other@example.com");
  });
});

describe("reply routing", () => {
  const event = parseIcs(REQUEST)!;
  it("goes to the organizer, else the sender", () => {
    expect(replyRecipient(event, { name: "S", email: "s@example.com" }).email).toBe("ada@example.com");
    const noOrganizer = parseIcs(REQUEST.replace(/ORGANIZER.*\r\n/, ""))!;
    expect(replyRecipient(noOrganizer, { name: "S", email: "s@example.com" }).email).toBe("s@example.com");
  });

  it("words the message", () => {
    expect(replyWording("declined", "Planning", "Me")).toEqual({
      subject: "Declined: Planning",
      text: "Me has declined this invitation.",
    });
  });
});
