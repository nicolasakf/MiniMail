import { afterEach, describe, expect, it, vi } from "vitest";

import type { Account } from "@shared/types";

const mail = vi.hoisted(() => ({
  imapOptions: vi.fn(),
  smtpOptions: vi.fn(),
  smtpVerify: vi.fn(),
  smtpClose: vi.fn(),
  smtpSend: vi.fn(),
}));

vi.mock("imapflow", () => ({
  ImapFlow: class {
    usable = true;
    constructor(options: unknown) { mail.imapOptions(options); }
    on() {}
    async connect() {}
    async list() { return [{ path: "INBOX" }]; }
    async logout() {}
  },
}));

vi.mock("nodemailer", () => ({
  default: {
    createTransport(options: unknown) {
      mail.smtpOptions(options);
      return { verify: mail.smtpVerify, close: mail.smtpClose, sendMail: mail.smtpSend };
    },
  },
}));

import { ImapProvider } from "./providers/imap";

const account: Account = {
  id: "generic",
  provider: "imap",
  email: "user@example.com",
  displayName: "User",
  auth: "password",
  hue: 40,
  imapSettings: {
    incoming: { host: "imap.example.com", port: 143, security: "starttls", username: "user" },
    outgoing: { host: "smtp.example.com", port: 587, security: "starttls", username: "user@example.com" },
    serverSavesSent: false,
  },
};

afterEach(() => vi.resetAllMocks());

describe("generic IMAP account verification", () => {
  it("authenticates both servers with the configured usernames and requires STARTTLS", async () => {
    const provider = new ImapProvider(account, async () => ({ pass: "app-password" }));
    try {
      await provider.verify();
      expect(mail.imapOptions).toHaveBeenCalledWith(expect.objectContaining({
        host: "imap.example.com", port: 143, secure: false, doSTARTTLS: true,
        auth: { user: "user", pass: "app-password" },
      }));
      expect(mail.smtpOptions).toHaveBeenCalledWith(expect.objectContaining({
        host: "smtp.example.com", port: 587, secure: false, requireTLS: true,
        auth: { user: "user@example.com", pass: "app-password" },
      }));
      expect(mail.smtpVerify).toHaveBeenCalledOnce();
      expect(mail.smtpClose).toHaveBeenCalledOnce();
    } finally {
      await provider.close();
    }
  });

  it("reports outgoing authentication failures before the service can save the account", async () => {
    mail.smtpVerify.mockRejectedValueOnce(new Error("Authentication failed"));
    const provider = new ImapProvider(account, async () => ({ pass: "app-password" }));
    try {
      await expect(provider.verify()).rejects.toThrow("Outgoing mail: Authentication failed");
      expect(mail.smtpClose).toHaveBeenCalledOnce();
    } finally {
      await provider.close();
    }
  });
});

describe("answering an invitation", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "METHOD:REQUEST",
    "BEGIN:VEVENT",
    "UID:meeting-1",
    "SUMMARY:Sync",
    "ORGANIZER:mailto:boss@example.com",
    "ATTENDEE:mailto:colleague@example.com",
    "ATTENDEE:mailto:user@example.com",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  it("replies to the invitation's message, as the account and not as another recipient", async () => {
    const provider = new ImapProvider(
      { ...account, imapSettings: { ...account.imapSettings!, serverSavesSent: true } },
      async () => ({ pass: "app-password" }),
    );
    vi.spyOn(provider as unknown as { fetchParsed: () => Promise<unknown> }, "fetchParsed").mockResolvedValue({
      messageId: "<invite@example.com>",
      references: "<earlier@example.com>",
      subject: "Sync",
      from: { value: [{ name: "Boss", address: "boss@example.com" }] },
      to: { value: [{ name: "", address: "colleague@example.com" }, { name: "", address: "user@example.com" }] },
      attachments: [{ contentType: "text/calendar", content: Buffer.from(ics) }],
    });
    try {
      await provider.respondToInvitation("inbox", "7", "accepted");
      const sent = mail.smtpSend.mock.calls[0][0] as { inReplyTo: string; references: string[]; icalEvent: { content: string } };
      expect(sent.inReplyTo).toBe("<invite@example.com>");
      expect(sent.references).toEqual(["<earlier@example.com>", "<invite@example.com>"]);
      expect(sent.icalEvent.content).toContain("PARTSTAT=ACCEPTED:mailto:user@example.com");
      expect(sent.icalEvent.content).not.toContain("colleague@example.com");
    } finally {
      await provider.close();
    }
  });
});
