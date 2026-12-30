import { parseMailto } from "@shared/mailto";
import { draftVersionInfo, sameDraftContent, type DraftVersion } from "@shared/draft-versions";
import { normalizeAlias, providerForEmailDomain } from "@shared/accounts";
import { zohoSettings } from "@shared/imap-settings";
import { MENTION_APPS } from "@shared/mention";
import { defaultUiPrefs } from "@shared/prefs";
import { snoozeFacts, snoozeKey, snoozeState, wasAnswered, endsOnAnswer, SNOOZE_MAIL, type Snooze, type SnoozeChange, type SnoozeTarget } from "@shared/snooze";
import { trustKey } from "@shared/trust";
import { ThreadLinkMap } from "@shared/thread-link-map";
import { DEFAULT_NOTIFICATION_SETTINGS, type NotificationSettings } from "@shared/notifications";
import { DEFAULT_OFFLINE_SETTINGS, type OfflineSettings } from "@shared/offline";
import { DEFAULT_UPDATE_SETTINGS, type UpdateSettings } from "@shared/updates";
import { DEFAULT_CLI_SETTINGS, SKILL_TARGETS, type CliSettings, type CliState } from "@shared/cli";
import { DEFAULT_LOGO_SETTINGS, isFreemail, logoKey, type LogoRequest, type LogoSettings } from "@shared/logos";
import type { AccountCapabilities, MiniMailApi } from "@shared/api";
import type { AppEvent } from "@shared/events";
import { SORT_MODEL_PATTERN } from "@shared/ai-models";
import { DEFAULT_COMPLETION, type CompletionSettings } from "@shared/completion";
import { buildSortEstimate } from "@shared/sort-estimate";
import { DEFAULT_RANGE, rangeStart, reachesBack, type SortRange } from "@shared/sort-range";
import {
  DEFAULT_CODE_MODELS,
  DEFAULT_COMPLETION_MODELS,
  DEFAULT_SORT_MODELS,
  noKeys,
  PROVIDER_LABELS,
  type AiProvider,
  type ChatProvider,
} from "@shared/ai-providers";
import { categoryProblems, defaultCategories, ruleBasedCategoryId } from "@shared/categories";
import {
  CODE_MODEL_PATTERN,
  extractVerificationCode,
  htmlToText,
} from "@shared/verification-code";
import { MAIL_WINDOW } from "@shared/mail-window";
import { olderStep } from "@shared/older-mail";
import { buildContactIndex } from "@shared/contacts";
import { isEmptySearch, matchesSearch, parseSearch } from "@shared/search-query";
import { makeMessageId, parseMessageId } from "@shared/ids";
import type {
  Account,
  AddAccountInput,
  Category,
  CategoryState,
  Contact,
  Draft,
  Invitation,
  InvitationResponse,
  MailAction,
  MailFolder,
  MessageDetail,
  MessageSummary,
  SavedDraft,
  SmartCategory,
  SortFolder,
  UiPrefs,
} from "@shared/types";
import { SORT_FOLDERS } from "@shared/types";

/**
 * In-memory backend with fictional accounts and mail. Used when the renderer runs
 * outside Electron so the UI can be developed and screenshotted without credentials.
 */

/** The seed that is listed but gone when opened. */
const GONE_KEY = "gone-elsewhere";

const ME_GMAIL: Account = {
  id: "demo-gmail",
  provider: "gmail",
  email: "alex.morgan@gmail.com",
  displayName: "Alex Morgan",
  alias: "Personal",
  auth: "oauth",
  hue: 210,
};
const ME_UNIVERSITY: Account = {
  id: "demo-university",
  provider: "outlook",
  email: "alex@university.example",
  displayName: "Alex Morgan",
  alias: "University",
  auth: "oauth",
  hue: 150,
  outlookKind: "work-school",
};
const ME_ZOHO: Account = {
  id: "demo-zoho",
  provider: "zoho",
  email: "alex@acme.example",
  displayName: "Alex Morgan",
  alias: "Work",
  auth: "password",
  hue: 30,
  zohoRegion: "com",
  zohoWorkplace: true,
};

/** Timestamp `days` days from now at the given local time. */
function inDays(days: number, hour: number, minute = 0): string {
  const date = new Date();
  date.setDate(date.getDate() + days);
  date.setHours(hour, minute, 0, 0);
  return date.toISOString();
}

/** Timestamp `daysAgo` days before now at the given local time. */
function at(daysAgo: number, hour: number, minute = 0): string {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, minute, 0, 0);
  // Never create mail from the future (matters when the demo runs early in the day).
  return new Date(Math.min(date.getTime(), Date.now() - 60_000)).toISOString();
}

const person = (name: string, email: string): Contact => ({ name, email });

const paragraphs = (...lines: string[]) => lines.join("\n\n");

const NEWSLETTER_HTML = (title: string, body: string) => `
<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:24px;color:#222;background:#fff">
  <h1 style="font-size:26px;margin:0 0 12px">${title}</h1>
  <img src="https://images.example.com/hero.jpg" alt="" width="512" height="200" style="display:block;background:#e5e5e5;margin:12px 0" />
  <p style="font-size:16px;line-height:1.6">${body}</p>
  <p style="font-size:16px;line-height:1.6"><a href="https://example.com/read-more">Read the full story</a></p>
  <hr style="border:none;border-top:1px solid #ddd;margin:24px 0" />
  <p style="font-size:12px;color:#888">You are receiving this because you subscribed. <a href="https://example.com/unsubscribe">Unsubscribe</a></p>
</div>`;

const NOTIFICATION_HTML = (heading: string, detail: string) => `
<div style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;padding:20px;color:#1f2328;background:#fff">
  <h2 style="margin:0 0 8px;font-size:18px">${heading}</h2>
  <p style="font-size:14px;line-height:1.5">${detail}</p>
  <p><a href="https://example.com/details" style="background:#1f2328;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none;font-size:14px">View details</a></p>
</div>`;

interface Seed {
  key: string;
  account: Account;
  folder?: MessageSummary["folder"];
  thread?: string;
  from: Contact;
  to?: Contact[];
  subject: string;
  date: string;
  unread?: boolean;
  pinned?: boolean;
  attachments?: boolean;
  /** Files listed as attachments, when the single default one will not do: name, type, size. */
  files?: [string, string, number][];
  invitation?: Invitation;
  signal?: SmartCategory;
  answered?: boolean;
  text?: string;
  html?: string;
}

/** Small deterministic generator, so the demo history is the same on every launch. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return state / 4_294_967_296;
  };
}

/**
 * Six weeks of already-archived mail, so the Dashboard has a history to chart. Busier on
 * weekday mornings, quieter at night and on weekends, like a real inbox.
 */
function archiveHistory(): Seed[] {
  const random = seededRandom(42);
  const senders: { from: Contact; signal: SmartCategory; subjects: string[]; weight: number; account: Account }[] = [
    { from: person("GitHub", "notifications@github.example"), signal: "notification", weight: 9, account: ME_ZOHO, subjects: ["[acme/web] CI failed on main", "[acme/web] New comment on #482", "[acme/api] Review requested"] },
    { from: person("Linear", "updates@linear.example"), signal: "notification", weight: 6, account: ME_ZOHO, subjects: ["3 issues assigned to you", "Cycle 42 summary"] },
    { from: person("Amazon", "shipment@amazon.example"), signal: "notification", weight: 4, account: ME_GMAIL, subjects: ["Your package has shipped", "Delivered: your order"] },
    { from: person("Morning Brew", "crew@morningbrew.example"), signal: "newsletter", weight: 5, account: ME_GMAIL, subjects: ["Markets wobble, again", "The weekend read"] },
    { from: person("The Verge", "newsletter@theverge.example"), signal: "newsletter", weight: 3, account: ME_GMAIL, subjects: ["Verge Daily: chips, phones and more"] },
    { from: person("Shopify Deals", "deals@mail.shop.example"), signal: "newsletter", weight: 4, account: ME_GMAIL, subjects: ["48 hours only: 30% off", "New arrivals you'll love"] },
    { from: person("Shop Support", "help@shop.example"), signal: "notification", weight: 2, account: ME_GMAIL, subjects: ["Your return was received"] },
    { from: person("Canvas", "notifications@instructure.example"), signal: "notification", weight: 5, account: ME_UNIVERSITY, subjects: ["New announcement: Lab 4", "Assignment graded"] },
    { from: person("Prof. Lina Ortiz", "lina.ortiz@university.example"), signal: "person", weight: 3, account: ME_UNIVERSITY, subjects: ["Office hours moved", "Thesis outline feedback"] },
    { from: person("Marcus Chen", "marcus.chen@example.com"), signal: "person", weight: 4, account: ME_GMAIL, subjects: ["Dinner Thursday?", "Photos from the trip"] },
    { from: person("Dana Whitfield", "dana@clientco.example"), signal: "person", weight: 3, account: ME_ZOHO, subjects: ["Contract redlines", "Quick question on the estimate"] },
    { from: person("Calendar", "calendar@clientco.example"), signal: "invitation", weight: 2, account: ME_ZOHO, subjects: ["Invitation: Weekly sync"] },
    { from: person("Google", "no-reply@accounts.google.example"), signal: "notification", weight: 2, account: ME_GMAIL, subjects: ["Your verification code is 482913"] },
    { from: person("Stripe", "receipts@stripe.example"), signal: "notification", weight: 3, account: ME_ZOHO, subjects: ["Your receipt from Acme Hosting", "Payout sent"] },
  ];
  const totalWeight = senders.reduce((sum, sender) => sum + sender.weight, 0);
  const pick = () => {
    let roll = random() * totalWeight;
    for (const sender of senders) {
      roll -= sender.weight;
      if (roll <= 0) return sender;
    }
    return senders[0];
  };
  const hourWeights = [0, 0, 0, 0, 0, 1, 2, 4, 7, 9, 8, 7, 5, 6, 7, 6, 5, 4, 3, 3, 2, 2, 1, 1];
  const hourTotal = hourWeights.reduce((sum, weight) => sum + weight, 0);
  const pickHour = () => {
    let roll = random() * hourTotal;
    for (let hour = 0; hour < 24; hour += 1) {
      roll -= hourWeights[hour];
      if (roll <= 0) return hour;
    }
    return 9;
  };

  const seeds: Seed[] = [];
  for (let daysAgo = 1; daysAgo <= 42; daysAgo += 1) {
    const day = new Date();
    day.setDate(day.getDate() - daysAgo);
    const weekend = day.getDay() === 0 || day.getDay() === 6;
    const count = Math.round((weekend ? 3 : 8) + random() * (weekend ? 3 : 7));
    for (let index = 0; index < count; index += 1) {
      const sender = pick();
      seeds.push({
        key: `history-${daysAgo}-${index}`,
        folder: "archive",
        account: sender.account,
        from: sender.from,
        subject: sender.subjects[Math.floor(random() * sender.subjects.length)],
        date: at(daysAgo, pickHour(), Math.floor(random() * 60)),
        signal: sender.signal,
        unread: random() < 0.12,
        answered: sender.signal === "person" && random() < 0.5,
        attachments: random() < 0.08,
        text: "Archived demo message.",
      });
    }
  }
  return seeds;
}

/** A support case that ran for a week and twelve messages, the kind a conversation count is for. */
function refundThread(): Seed[] {
  const support = person("Northwind Support", "support@northwind-support.example");
  const owner = person(ME_GMAIL.displayName, ME_GMAIL.email);
  const days = [9, 9, 8, 8, 7, 6, 6, 5, 4, 3, 2, 1];
  const texts = [
    "Hello, I would like a refund for the blender from order #55120. It stopped working after two days.",
    "Hi Alex, we are sorry to hear that. Could you send a photo of the blender and the receipt?",
    "Of course, both are attached.",
    "Thank you. We have opened a case and an agent will review it.",
    "Any news on the case?",
    "Hi Alex, the agent asked for the serial number printed under the base.",
    "It is NB-20931-7.",
    "Thank you, that matches our records. We are checking the warranty.",
    "Great. How long will it take?",
    "Hi Alex, the warranty applies. We are preparing the refund.",
    "Perfect, thank you.",
    "Hi Alex, thank you for the receipt. Your refund was approved and should reach your card within 5 to 7 business days.",
  ];
  return days.map((daysAgo, index) => ({
    key: `refund-${index + 1}`,
    thread: "refund",
    account: ME_GMAIL,
    from: index % 2 === 0 ? owner : support,
    to: [index % 2 === 0 ? support : owner],
    subject: index === 0 ? "Refund request | Case 48213" : "Re: Refund request | Case 48213",
    date: at(daysAgo, 9 + (index % 6), (index * 7) % 60),
    text: texts[index],
  }));
}

/**
 * Older mail that the categories already hold, so each card shows a count worth sorting by
 * itself. Read, one conversation each, and never newer than a week, so the senders on the cards
 * stay the ones written out above.
 */
function categoryBacklog(): Seed[] {
  const random = seededRandom(7);
  const accounts = [ME_GMAIL, ME_GMAIL, ME_UNIVERSITY, ME_ZOHO];
  const pools: { signal: SmartCategory; count: number; senders: Contact[]; subjects: string[] }[] = [
    {
      signal: "notification",
      count: 120,
      senders: [
        person("Deploy Bot", "deploys@harborapp.example"),
        person("Contoso Alerts", "alerts@contoso-alerts.example"),
        person("Fabrikam Status", "status@fabrikam-status.example"),
        person("Code Hosting", "noreply@codehosting.example"),
        person("Linear", "notifications@linear.example"),
      ],
      subjects: ["Deployment finished: production", "Build failed on main", "Uptime check recovered", "New sign-in from Chrome", "3 new comments on your pull request"],
    },
    {
      signal: "notification",
      count: 70,
      senders: [
        person("Northwind Market", "orders@northwind-market.example"),
        person("Acme Billing", "billing@acme-billing.example"),
        person("Tailspin Rides", "receipts@tailspin-rides.example"),
        person("Cinema Orion", "tickets@cinema-orion.example"),
        person("Globex Pay", "no-reply@globex-pay.example"),
      ],
      subjects: ["Your receipt", "Your invoice is ready", "Payment confirmation", "Your tickets for the weekend"],
    },
    {
      signal: "newsletter",
      count: 160,
      senders: [
        person("The Daily Digest", "news@dailydigest.example"),
        person("Weekly Wrap", "hello@weeklywrap.example"),
        person("Field Notes", "editor@fieldnotes.example"),
        person("The Briefing", "team@thebriefing.example"),
        person("Slow Mail", "letters@slowmail.example"),
      ],
      subjects: ["This week in review", "Five things worth reading", "A short note from the editor", "The long read"],
    },
    {
      signal: "newsletter",
      count: 45,
      senders: [
        person("Fabrikam Outlet", "deals@fabrikam-outlet.example"),
        person("Contoso Travel", "offers@contoso-travel.example"),
        person("Wingtip Toys", "hello@wingtiptoys.example"),
        person("Litware Coffee", "news@litware-coffee.example"),
        person("Adventure Works", "gear@adventure-works.example"),
      ],
      subjects: ["Weekend sale: 25% off", "New arrivals you'll love", "Last chance: free shipping", "Members' deals are back"],
    },
    {
      signal: "invitation",
      count: 8,
      senders: [person("Harbor Meetup", "events@harbormeetup.example"), person("Pine Street Co-op", "hello@pinestreet.example")],
      subjects: ["Invitation: Monthly meetup", "Invitation: Volunteer day"],
    },
    {
      signal: "notification",
      count: 12,
      senders: [person("Contoso ID", "no-reply@contoso-id.example"), person("Tailspin Login", "login@tailspin-login.example")],
      subjects: ["Your login code", "Your verification code"],
    },
  ];
  const seeds: Seed[] = [];
  pools.forEach((pool, poolIndex) => {
    for (let index = 0; index < pool.count; index += 1) {
      const from = pool.senders[Math.floor(random() * pool.senders.length)];
      seeds.push({
        key: `backlog-${poolIndex}-${index}`,
        account: accounts[Math.floor(random() * accounts.length)],
        from,
        subject: pool.subjects[Math.floor(random() * pool.subjects.length)],
        date: at(8 + Math.floor(random() * 140), 6 + Math.floor(random() * 14), Math.floor(random() * 60)),
        signal: pool.signal,
        text: "Older mail the categories already hold.",
      });
    }
  });
  return seeds;
}

function seedMessages(): MessageDetail[] {
  const me = (account: Account) => person(account.displayName, account.email);
  const seeds: Seed[] = [
    // --- Conversations with people -------------------------------------------------
    {
      key: "quote-1",
      thread: "quote",
      account: ME_GMAIL,
      from: person("Noor Haddad", "noor.haddad@gmail.com"),
      subject: "Kitchen renovation quote",
      date: at(8, 10, 5),
      text: "Hi Alex, here is the first quote for the kitchen. Let me know what you think of the cabinet options.",
    },
    {
      key: "quote-2",
      thread: "quote",
      account: ME_GMAIL,
      from: me(ME_GMAIL),
      to: [person("Noor Haddad", "noor.haddad@gmail.com")],
      subject: "Re: Kitchen renovation quote",
      date: at(7, 18, 40),
      // A plain-text reply: the conversation folds the quoted history under an ellipsis.
      text: [
        "Thanks Noor. The oak option looks right. Could you also price the island with a sink?",
        "",
        "On Mon, Nov 23, 2026 at 10:05 AM Noor Haddad <noor.haddad@gmail.com> wrote:",
        "> Hi Alex, here is the first quote for the kitchen. Let me know what you think of the cabinet options.",
      ].join("\n"),
    },
    {
      key: "quote-3",
      thread: "quote",
      account: ME_GMAIL,
      from: person("Noor Haddad", "noor.haddad@gmail.com"),
      subject: "Re: Kitchen renovation quote",
      date: at(5, 15, 12),
      pinned: true,
      text: "Good afternoon, thanks for the quick reply. Attached is the revised quote with the island, and we have updated the timeline to start in January.",
      // An HTML reply in the shape Gmail writes it, with the whole history under the new text.
      html: `<div dir="ltr">Good afternoon, thanks for the quick reply. Attached is the revised quote with the island, and we have updated the timeline to start in January.</div><br><div class="gmail_quote gmail_quote_container"><div dir="ltr" class="gmail_attr">On Tue, Nov 24, 2026 at 6:40 PM ${ME_GMAIL.displayName} &lt;${ME_GMAIL.email}&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="ltr">Thanks Noor. The oak option looks right. Could you also price the island with a sink?</div><br><div class="gmail_quote"><div dir="ltr" class="gmail_attr">On Mon, Nov 23, 2026 at 10:05 AM Noor Haddad &lt;noor.haddad@gmail.com&gt; wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">Hi Alex, here is the first quote for the kitchen. Let me know what you think of the cabinet options.</blockquote></div></blockquote></div>`,
    },
    ...refundThread(),
    // The one message the demo "server" no longer has: opening it shows what happens to mail deleted elsewhere.
    {
      key: GONE_KEY,
      account: ME_GMAIL,
      from: person("Priya Raman", "priya.raman@gmail.com"),
      subject: "Open me: deleted on your phone",
      date: at(0, 8, 30),
      text: "This message was deleted in another app after the list was loaded.",
    },
    {
      key: "agenda",
      account: ME_ZOHO,
      from: person("Ravi Menon", "ravi.menon@outlook.com"),
      subject: "Draft agenda for Thursday's workshop",
      date: at(3, 14, 20),
      attachments: true,
      files: [["agenda-draft.pdf", "application/pdf", 218_330]],
      text: "Hi Alex and Priya, I'm attaching the draft agenda for Thursday's workshop, with the speaker list and the room plan. Could you check the timings?",
    },
    {
      key: "delayed",
      account: ME_GMAIL,
      from: person("Fabrikam Support", "help@fabrikam-support.example"),
      subject: "Order #77194 is delayed",
      date: at(5, 9, 41),
      text: "Hi Alex, thanks for your reply. Please note that we cannot find a tracking number for your order yet. We have asked the carrier and will write again as soon as we hear back.",
    },
    {
      key: "recruiter",
      account: ME_UNIVERSITY,
      from: person("Miguel Torres", "miguel.torres@tailspin-talent.example"),
      subject: "Staff engineer role on the platform team",
      date: at(6, 11, 5),
      text: "Hi Alex, your open source work caught my eye. We are hiring a staff engineer for the platform team and I would love to tell you more. Do you have a few minutes this week?",
    },
    {
      key: "workshop-1",
      thread: "workshop",
      account: ME_GMAIL,
      from: me(ME_GMAIL),
      to: [
        person("Jordan Ellis", "jordan.ellis@gmail.com"),
        person("Casey Ward", "casey.ward@outlook.com"),
        person("Riley Shaw", "riley.shaw@gmail.com"),
        person("Morgan Diaz", "morgan.diaz@yahoo.com"),
      ],
      subject: "Workshop logistics",
      date: at(7, 9, 0),
      text: "Hi all, a quick note on the room, the catering and the schedule for the workshop. Please reply if anything is missing.",
    },
    ...[
      ["Jordan Ellis", "jordan.ellis@gmail.com"],
      ["Casey Ward", "casey.ward@outlook.com"],
      ["Riley Shaw", "riley.shaw@gmail.com"],
    ].map(
      ([name, email], index): Seed => ({
        key: `workshop-${index + 2}`,
        thread: "workshop",
        account: ME_GMAIL,
        from: person(name, email),
        subject: "Automatic reply: Workshop logistics",
        date: at(7, 9, index + 1),
        text: "Hello, thank you for your email. I am out of the office until Monday, November 23rd and will reply when I am back. If it is urgent, please call the front desk.",
      }),
    ),
    {
      key: "billing-1",
      thread: "billing",
      account: ME_ZOHO,
      from: me(ME_ZOHO),
      to: [person("Taylor Brooks", "taylor.brooks@outlook.com")],
      subject: "Action needed: update your billing details",
      date: at(11, 9, 0),
      text: "Hi Taylor, the invoice bounced because of the old address. Could you tell me which one to use?",
    },
    {
      key: "billing-2",
      thread: "billing",
      account: ME_ZOHO,
      from: person("Taylor Brooks", "taylor.brooks@outlook.com"),
      subject: "Re: Action needed: update your billing details",
      date: at(10, 16, 2),
      text: "Hi Alex, good afternoon, I believe it's only a small update to the account record, so could you confirm the new billing address when you have a moment?",
    },
    {
      key: "photos-trip",
      account: ME_UNIVERSITY,
      from: person("Jamie Park", "jamie.park@gmail.com"),
      subject: "Photos for the newsletter",
      date: at(13, 12, 0),
      attachments: true,
      files: [["march-trip.zip", "application/zip", 6_220_114]],
      text: "Hi Alex, here are the photos from the March trip, resized and named by day. Tell me if you need other sizes or a different crop.",
    },
    {
      key: "survey-1",
      account: ME_GMAIL,
      from: person("Survey Team", "survey@fabrikam-research.example"),
      subject: "Reminder: tell us how we did",
      date: at(16, 8, 0),
      text: "Hello! We noticed you haven't told us how your experience was yet. It only takes a minute, and your answers help us improve.",
    },
    {
      key: "bank-survey",
      account: ME_ZOHO,
      from: person("Fabrikam Bank", "feedback@fabrikam-bank.example"),
      subject: "We'd love your feedback",
      date: at(18, 9, 30),
      text: "Your opinion matters to us. We would like to hear your thoughts on the new app, and it only takes two minutes to answer a few questions.",
    },
    {
      key: "rewards",
      account: ME_GMAIL,
      from: person("Contoso Rewards", "hello@contoso-rewards.example"),
      subject: "Tell us what you think",
      date: at(22, 10, 15),
      text: "Hi Alex, thank you for being a member. We would like to hear what you think of the new rewards, and it only takes a minute.",
    },
    {
      key: "survey-2",
      account: ME_GMAIL,
      from: person("Survey Team", "survey@fabrikam-research.example"),
      subject: "How was your experience with us?",
      date: at(26, 8, 0),
      text: "Hello! Thank you for choosing us. We would like to know how your experience was, and it only takes a minute to answer.",
    },
    {
      key: "thesis-1",
      thread: "thesis",
      account: ME_UNIVERSITY,
      from: me(ME_UNIVERSITY),
      to: [person("Elena Duarte", "elena.duarte@university.example")],
      subject: "Thesis outline feedback",
      date: at(31, 9, 12),
      text: "Dear Professor Duarte, attached is the revised outline. I restructured chapter 3 around your comments.",
      attachments: true,
      files: [
        ["outline-v2.pdf", "application/pdf", 482_113],
        ["references.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", 58_320],
        ["chapter-3-draft.docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", 214_902],
      ],
    },
    {
      key: "thesis-2",
      thread: "thesis",
      account: ME_UNIVERSITY,
      from: person("Elena Duarte", "elena.duarte@university.example"),
      subject: "Re: Thesis outline feedback",
      date: at(30, 16, 45),
      unread: true,
      text: paragraphs(
        "Alex,",
        "The new structure is much stronger. Two requests: tighten the literature review, and add a short section on limitations.",
        "Let's meet next Tuesday to go through it.",
        "Elena",
      ),
    },
    {
      key: "photos",
      answered: true,
      account: ME_GMAIL,
      from: person("Jordan Lee", "jordan.lee@example.com"),
      subject: "Photos from the weekend",
      date: at(34, 20, 3),
      attachments: true,
      files: [
        ["lake.jpg", "image/jpeg", 2_412_880],
        ["trail.png", "image/png", 1_104_221],
        ["all-photos.zip", "application/zip", 18_220_114],
      ],
      text: "Finally sorted through them, here are my favourites. The one at the lake is unreal.",
    },
    {
      key: "welcome",
      account: ME_ZOHO,
      from: person("Sam Okafor", "sam@acme.example"),
      subject: "Welcome to the team",
      date: at(40, 10, 0),
      text: "Welcome aboard! Your laptop is ready for pickup and I've added you to the engineering channel.",
    },

    // --- Notifications ------------------------------------------------------------
    {
      key: "gh-1",
      account: ME_GMAIL,
      from: person("GitHub", "notifications@github.com"),
      subject: "[acme/app] Run failed: ci - main (e8f2a1c)",
      date: at(1, 9, 41),
      unread: true,
      signal: "notification",
      html: NOTIFICATION_HTML("ci workflow run failed", "The ci workflow run on main failed in the test job."),
    },
    {
      key: "gh-2",
      account: ME_GMAIL,
      from: person("github-actions[bot]", "notifications@github.com"),
      subject: "[lucide-icons/lucide] feat(icons): add folder-plus-corner",
      date: at(3, 18, 2),
      unread: true,
      signal: "notification",
      html: NOTIFICATION_HTML("New comment on a pull request", "github-actions[bot] left a comment."),
    },
    {
      key: "amazon-1",
      account: ME_GMAIL,
      from: person("Amazon.com", "shipment-tracking@amazon.com"),
      subject: "Your package has shipped",
      date: at(0, 7, 12),
      unread: true,
      signal: "notification",
      html: NOTIFICATION_HTML("Shipped", "Arriving Thursday. Track your package with the button below."),
    },
    {
      key: "amazon-2",
      account: ME_GMAIL,
      from: person("Linear", "notifications@linear.example"),
      subject: "3 issues assigned to you",
      date: at(2, 15, 0),
      signal: "notification",
      html: NOTIFICATION_HTML("3 issues assigned to you", "Cycle 42 starts tomorrow."),
    },
    {
      key: "vercel",
      account: ME_ZOHO,
      from: person("Vercel", "notifications@vercel.com"),
      subject: "Deployment ready: minimail-web",
      date: at(1, 21, 15),
      signal: "notification",
      html: NOTIFICATION_HTML("Deployment ready", "Production deployment completed in 38s."),
    },
    {
      key: "bank",
      account: ME_GMAIL,
      from: person("Northwind Bank", "no-reply@northwind-bank.example"),
      subject: "Your statement is ready",
      date: at(9, 8, 0),
      signal: "notification",
      html: NOTIFICATION_HTML("Statement ready", "Your October statement is now available online."),
    },

    // --- Verification codes -------------------------------------------------------
    {
      key: "code-1",
      account: ME_GMAIL,
      from: person("Acme", "no-reply@acme.example"),
      subject: "Your Acme verification code",
      date: at(0, 9, 3),
      unread: true,
      signal: "notification",
      text: "Use this code to finish signing in: 482910. It expires in ten minutes. If you did not request it, ignore this email.",
    },
    {
      key: "code-2",
      account: ME_ZOHO,
      from: person("Notion", "notify@mail.notion.so"),
      subject: "Your login code for Notion",
      date: at(1, 14, 22),
      signal: "notification",
      text: "Enter this temporary login code to sign in: 731 204. Never share this code with anyone.",
    },

    {
      key: "code-3",
      account: ME_GMAIL,
      from: person("Contoso ID", "no-reply@contoso-id.example"),
      subject: "Your Contoso ID security code",
      date: at(1, 8, 12),
      signal: "notification",
      text: "Your security code is 305 118. It expires in ten minutes. If you did not ask for it, you can ignore this email.",
    },
    {
      key: "code-4",
      account: ME_GMAIL,
      from: person("Tailspin Login", "login@tailspin-login.example"),
      subject: "Your Tailspin login code",
      date: at(2, 19, 44),
      signal: "notification",
      text: "Enter 874 220 to log in to Tailspin. This code works once.",
    },
    {
      key: "code-5",
      account: ME_ZOHO,
      from: person("Globex Auth", "verify@globex-auth.example"),
      subject: "Globex verification code",
      date: at(3, 13, 6),
      signal: "notification",
      text: "Your Globex verification code is 612 907. Do not share it with anyone.",
    },

    // --- Receipts -----------------------------------------------------------------
    {
      key: "receipt-1",
      account: ME_GMAIL,
      from: person("Northwind Market", "orders@northwind-market.example"),
      subject: "Your receipt from Northwind Market",
      date: at(0, 12, 20),
      unread: true,
      signal: "notification",
      html: NOTIFICATION_HTML("Thanks for your order", "Total: $48.20, paid with the card ending 4242."),
    },
    {
      key: "receipt-2",
      account: ME_GMAIL,
      from: person("Cinema Orion", "tickets@cinema-orion.example"),
      subject: "Your tickets for Friday, 8:30 pm",
      date: at(1, 18, 5),
      signal: "notification",
      html: NOTIFICATION_HTML("Your tickets", "Two seats, row F. Show this email at the door."),
    },
    {
      key: "receipt-3",
      account: ME_ZOHO,
      from: person("Acme Billing", "billing@acme-billing.example"),
      subject: "Invoice 2041 is ready",
      date: at(2, 8, 30),
      signal: "notification",
      html: NOTIFICATION_HTML("Invoice 2041", "Amount due: $129.00. Payable within 30 days."),
    },
    {
      key: "receipt-4",
      account: ME_GMAIL,
      from: person("Tailspin Rides", "receipts@tailspin-rides.example"),
      subject: "Your receipt for Monday evening's ride",
      date: at(3, 21, 12),
      signal: "notification",
      html: NOTIFICATION_HTML("Your receipt", "Trip total: $17.45. Thanks for riding with Tailspin."),
    },
    {
      key: "receipt-5",
      account: ME_GMAIL,
      from: person("Globex Pay", "no-reply@globex-pay.example"),
      subject: "Payment confirmation",
      date: at(4, 10, 2),
      signal: "notification",
      html: NOTIFICATION_HTML("Payment received", "We received your payment of $64.00."),
    },

    // --- Newsletters --------------------------------------------------------------
    {
      key: "news-1",
      account: ME_GMAIL,
      from: person("Morning Brew", "crew@morningbrew.example"),
      subject: "Markets rally as inflation cools",
      date: at(0, 6, 30),
      unread: true,
      signal: "newsletter",
      html: NEWSLETTER_HTML("Markets rally as inflation cools", "Stocks climbed on Monday after a softer-than-expected reading on consumer prices."),
    },
    {
      key: "news-2",
      account: ME_GMAIL,
      from: person("The Pragmatic Engineer", "pragmaticengineer@substack.example"),
      subject: "How Spark-style inboxes actually work",
      date: at(2, 7, 45),
      unread: true,
      signal: "newsletter",
      html: NEWSLETTER_HTML("How smart inboxes actually work", "A deep dive into how modern mail clients group and rank your messages."),
    },
    {
      key: "news-3",
      account: ME_UNIVERSITY,
      from: person("Career Center", "careers@university.example"),
      subject: "Explore global career opportunities this November",
      date: at(4, 12, 0),
      signal: "newsletter",
      html: NEWSLETTER_HTML("Global career opportunities", "Join our fair next week and meet more than 80 employers."),
    },

    {
      key: "news-4",
      account: ME_GMAIL,
      from: person("Weekly Wrap", "hello@weeklywrap.example"),
      subject: "The week in five stories",
      date: at(1, 7, 10),
      signal: "newsletter",
      html: NEWSLETTER_HTML("The week in five stories", "Five stories worth your Sunday, from a quiet week for the markets to a loud one for chips."),
    },
    {
      key: "news-5",
      account: ME_GMAIL,
      from: person("Field Notes", "editor@fieldnotes.example"),
      subject: "Notes from a small garden",
      date: at(3, 6, 50),
      unread: true,
      signal: "newsletter",
      html: NEWSLETTER_HTML("Notes from a small garden", "What a balcony taught one writer about patience, light and tomatoes."),
    },

    // --- Ads ------------------------------------------------------------------------
    {
      key: "ad-1",
      account: ME_GMAIL,
      from: person("Fabrikam Outlet", "deals@fabrikam-outlet.example"),
      subject: "Black Friday week: 40% off everything",
      date: at(0, 8, 15),
      unread: true,
      signal: "newsletter",
      html: NEWSLETTER_HTML("40% off everything", "Our biggest sale of the year starts today. Shop jackets, boots and bags before they are gone."),
      text: "Our biggest sale of the year starts today. Shop jackets, boots and bags before they are gone.",
    },
    {
      key: "ad-2",
      account: ME_GMAIL,
      from: person("Contoso Travel", "offers@contoso-travel.example"),
      subject: "Flights to Lisbon from $89: offer ends Sunday",
      date: at(1, 11, 40),
      signal: "newsletter",
      html: NEWSLETTER_HTML("Lisbon from $89", "Sun, tiles and pastel de nata. Book by Sunday for our lowest fares of the season."),
      text: "Sun, tiles and pastel de nata. Book by Sunday for our lowest fares of the season.",
    },
    {
      key: "ad-3",
      account: ME_ZOHO,
      from: person("Wingtip Toys", "hello@wingtiptoys.example"),
      subject: "Last chance: free shipping ends tonight",
      date: at(1, 17, 5),
      unread: true,
      signal: "newsletter",
      html: NEWSLETTER_HTML("Free shipping ends tonight", "Order before midnight and your gifts ship free."),
      text: "Order before midnight and your gifts ship free.",
    },
    {
      key: "ad-4",
      account: ME_GMAIL,
      from: person("Litware Coffee", "news@litware-coffee.example"),
      subject: "Your cart misses you: 15% off inside",
      date: at(2, 10, 30),
      signal: "newsletter",
      html: NEWSLETTER_HTML("15% off your cart", "The beans you picked are still waiting. Use the code inside at checkout."),
      text: "The beans you picked are still waiting. Use the code inside at checkout.",
    },
    {
      key: "ad-5",
      account: ME_GMAIL,
      from: person("Adventure Works", "gear@adventure-works.example"),
      subject: "New arrivals for winter trails",
      date: at(3, 9, 0),
      signal: "newsletter",
      html: NEWSLETTER_HTML("New for winter trails", "Warm layers, grippy soles and a headlamp that lasts all night."),
      text: "Warm layers, grippy soles and a headlamp that lasts all night.",
    },

    // --- Invitations ---------------------------------------------------------------
    {
      key: "invite-4",
      account: ME_GMAIL,
      from: person("Harbor Meetup", "events@harbormeetup.example"),
      subject: "Invitation: Open source night @ Thu Nov 26, 6pm",
      date: at(0, 8, 40),
      unread: true,
      signal: "invitation",
      text: "You are invited to Open source night on Thursday, 6pm at the Harbor Lab.",
    },
    {
      key: "invite-5",
      account: ME_GMAIL,
      from: person("Pine Street Co-op", "hello@pinestreet.example"),
      subject: "Invitation: Member potluck @ Sat Nov 28",
      date: at(1, 12, 0),
      signal: "invitation",
      text: "Join us for the member potluck on Saturday. Bring a dish to share.",
    },
    {
      key: "invite-1",
      account: ME_UNIVERSITY,
      from: person("Priya Nair", "priya.nair@university.example"),
      subject: "Invitation: Project sync @ Tue Nov 10, 3pm",
      date: at(0, 9, 5),
      unread: true,
      signal: "invitation",
      text: "You have been invited to Project sync.\n\nWhen: Tue Nov 10, 3pm-3:30pm\nWhere: Google Meet",
      invitation: {
        uid: "invite-1@demo",
        method: "REQUEST",
        title: "Project sync",
        start: inDays(1, 15, 0),
        end: inDays(1, 15, 30),
        allDay: false,
        location: "Google Meet",
        organizer: person("Priya Nair", "priya.nair@university.example"),
        response: null,
      },
    },
    {
      key: "invite-2",
      account: ME_ZOHO,
      from: person("Dana Whitfield", "dana@clientco.example"),
      subject: "Invitation: Quarterly review @ Fri Nov 13, 11am",
      date: at(1, 16, 20),
      signal: "invitation",
      text: "Dana invited you to Quarterly review.",
      invitation: {
        uid: "invite-2@demo",
        method: "REQUEST",
        title: "Quarterly review",
        start: inDays(3, 11, 0),
        end: inDays(3, 12, 0),
        allDay: false,
        location: "ClientCo, 4th floor",
        organizer: person("Dana Whitfield", "dana@clientco.example"),
        response: "accepted",
      },
    },
    {
      key: "invite-3",
      account: ME_GMAIL,
      from: person("Marcus Chen", "marcus.chen@example.com"),
      subject: "Cancelled: Board game night @ Sat Nov 14",
      date: at(1, 18, 40),
      signal: "invitation",
      text: "Marcus cancelled Board game night.",
      invitation: {
        uid: "invite-3@demo",
        method: "CANCEL",
        title: "Board game night",
        start: inDays(2, 19, 0),
        end: inDays(2, 22, 0),
        allDay: false,
        location: null,
        organizer: person("Marcus Chen", "marcus.chen@example.com"),
        response: null,
      },
    },
    {
      key: "spam-1",
      folder: "spam",
      account: ME_GMAIL,
      from: person("Prize Desk", "winner@prizes-now.example"),
      subject: "You won a free cruise: claim today",
      date: at(1, 3, 12),
      attachments: true,
      files: [["claim-form.pdf", "application/pdf", 91_204]],
      text: "Congratulations! Open the attached form and send us your details to claim your prize.",
    },
    {
      key: "spam-2",
      folder: "spam",
      account: ME_GMAIL,
      from: person("Sam Okafor", "sam.okafor@fabrikam-talent.example"),
      subject: "Interview next week: does Tuesday work?",
      date: at(1, 15, 20),
      unread: true,
      text: "Hi Alex, thanks for applying for the product designer role. We would love to meet you next week. Does Tuesday at 10am work for you?",
    },
    {
      key: "spam-3",
      folder: "spam",
      account: ME_GMAIL,
      from: person("Account Security", "alert@acc0unt-verify.example"),
      subject: "Your account will be suspended in 24 hours",
      date: at(0, 4, 40),
      text: "We noticed unusual activity. Confirm your password at the link below or lose access to your account.",
    },
    {
      key: "spam-4",
      folder: "spam",
      account: ME_ZOHO,
      from: person("Quick Coin", "profit@quickcoin.example"),
      subject: "Turn $250 into $10,000 this month",
      date: at(2, 2, 5),
      text: "Our members doubled their savings in weeks. Reply now to reserve your spot.",
    },
    {
      key: "response-1",
      account: ME_UNIVERSITY,
      from: person("Marcus Chen", "marcus.chen@example.com"),
      subject: "Accepted: Design review @ Wed Nov 11",
      date: at(0, 10, 2),
      signal: "invitation-response",
      text: "Marcus Chen has accepted this invitation.",
    },

    // --- Sent ---------------------------------------------------------------------
    {
      key: "sent-1",
      folder: "sent",
      account: ME_GMAIL,
      from: me(ME_GMAIL),
      to: [person("Marcus Chen", "marcus.chen@example.com")],
      subject: "Re: Weekend plans",
      date: at(2, 19, 30),
      text: "Sounds good, count me in.",
    },
    ...categoryBacklog(),
    ...archiveHistory(),
  ];

  return seeds.map((seed) => {
    const folder = seed.folder ?? "inbox";
    const signal = seed.signal ?? "person";
    const summary: MessageSummary = {
      id: makeMessageId({ accountId: seed.account.id, folder, nativeId: seed.key }),
      accountId: seed.account.id,
      folder,
      threadId: seed.thread ?? seed.key,
      from: seed.from,
      to: seed.to ?? [person(seed.account.displayName, seed.account.email)],
      subject: seed.subject,
      snippet: (seed.text ?? seed.subject).replace(/\s+/g, " ").slice(0, 160),
      date: seed.date,
      unread: seed.unread ?? false,
      pinned: seed.pinned ?? false,
      answered: seed.answered ?? false,
      hasAttachments: seed.attachments ?? false,
      // One sender fails authentication so the demo shows that a forged brand gets no logo.
      authenticated: seed.key !== "bank",
      // Newsletters carry an unsubscribe address; Morning Brew only has a web page, to show that case too.
      unsubscribe:
        signal === "newsletter"
          ? { url: `https://${seed.from.email.split("@")[1]}/unsubscribe`, oneClick: !seed.from.email.includes("morningbrew") }
          : null,
      signal,
      categoryId: null,
    };
    return {
      ...summary,
      cc: [],
      replyTo: null,
      messageId: `<${seed.key}@demo.example>`,
      references: [],
      html: seed.html ?? null,
      text: seed.text ?? null,
      attachments: seed.attachments
        ? (seed.files ?? [["outline-v2.pdf", "application/pdf", 482_113]]).map(([filename, contentType, size], index) => ({
            id: String(index),
            filename,
            contentType,
            size,
          }))
        : [],
      invitation: seed.invitation ?? null,
    };
  });
}

const BUILT_IN_IDS = new Set(defaultCategories().map((category) => category.id));
const CODE_PATTERN = /(verification|security|login|sign[- ]?in|one[- ]time|confirmation) code|magic link/i;
const RECEIPT_PATTERN = /\b(receipt|invoice|payment confirmation|your tickets)\b/i;
/** Mail that sells: in the demo, bulk mail whose subject offers a sale, a deal or new stock. */
const AD_PATTERN = /% off|\bsale\b|\bdeals?\b|\boffers?\b|free shipping|new arrivals|your cart/i;

/**
 * Stand-in for the Jev classifier, which needs a real gateway key: verification wording, then a
 * word from a custom category's name, then receipt wording, then sales wording in bulk mail (Ads), then the header-based
 * guess. Good enough to show the UI.
 */
function demoCategoryId(message: MessageSummary, categories: readonly Category[]): string | null {
  if (message.folder === "sent" || message.folder === "drafts") return null;
  const text = `${message.subject} ${message.snippet} ${message.from.email}`.toLowerCase();
  for (const category of categories) {
    if (BUILT_IN_IDS.has(category.id)) continue;
    const words = category.name
      .toLowerCase()
      .split(/\W+/)
      .filter((word) => word.length > 3)
      .map((word) => word.replace(/s$/, ""));
    if (words.some((word) => text.includes(word))) return category.id;
  }
  if (CODE_PATTERN.test(text) && categories.some((category) => category.id === "verification-codes")) {
    return "verification-codes";
  }
  if (
    message.signal === "notification" &&
    RECEIPT_PATTERN.test(text) &&
    categories.some((category) => category.id === "receipts")
  ) {
    return "receipts";
  }
  if (
    message.signal === "newsletter" &&
    AD_PATTERN.test(message.subject) &&
    categories.some((category) => category.id === "ads")
  ) {
    return "ads";
  }
  return ruleBasedCategoryId(message.signal, categories);
}

const wait = (ms = 140) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Builds a fresh demo backend with three fictional accounts. */
/** The made-up content of an attachment in the demo: a short text file with the attachment's name. */
function demoFile(messages: MessageDetail[], messageId: string, attachmentId: string): { name: string; blob: Blob } {
  const attachment = messages.find((message) => message.id === messageId)?.attachments.find((file) => file.id === attachmentId);
  if (!attachment) throw new Error("This attachment is no longer in the message.");
  return {
    name: attachment.filename,
    blob: new Blob([`Demo attachment: ${attachment.filename}\n`], { type: "text/plain" }),
  };
}

/** The event journal without a main process: kept in memory, with a sample row to look at (no errors, so the demo's Log button shows none). */
function demoEvents(): MiniMailApi["events"] {
  const listeners = new Set<(events: AppEvent[]) => void>();
  const at = Date.now();
  let serial = at;
  const sample: AppEvent[] = [
    { id: at - 1, at: at - 180_000, lastAt: at - 180_000, repeats: 1, level: "action", area: "mail", title: "Archived a conversation", detail: "", context: "Your receipt from Acme" },
  ];
  let events = sample.sort((a, b) => b.id - a.id);
  const notify = (changed: AppEvent[]) => listeners.forEach((listener) => listener(changed));
  return {
    async list() {
      return [...events];
    },
    async markDone() {
      events = events.map((event) => (event.level === "error" ? { ...event, done: true } : event));
    },
    async openLog() {
      // The demo has no log file; a click on the button does nothing.
    },
    report(report) {
      const event: AppEvent = { id: ++serial, at: Date.now(), lastAt: Date.now(), repeats: 1, detail: "", ...report };
      events = [event, ...events];
      notify([event]);
    },
    onChanged(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

/**
 * ?history=6000 adds that many made-up old messages to the demo, most of them past the lists' window,
 * to try scrolling back. They come without a preview, like mail saved from its headers alone.
 */
function oldMail(count: number): MessageDetail[] {
  const day = 24 * 60 * 60 * 1000;
  const start = Date.now() - 200 * day;
  return Array.from({ length: count }, (_, index): MessageDetail => {
    const account = index % 5 === 0 ? ME_UNIVERSITY : ME_GMAIL;
    const folder: MailFolder = index % 3 === 0 ? "archive" : "inbox";
    const sender = index % 700;
    return {
      id: makeMessageId({ accountId: account.id, folder, nativeId: `old-${index}` }),
      accountId: account.id,
      folder,
      threadId: `old-${index}`,
      from: { name: `Old Sender ${sender}`, email: `news@old-${sender}.example` },
      to: [{ name: account.displayName, email: account.email }],
      cc: [],
      replyTo: null,
      html: null,
      subject: `Old message ${count - index}`,
      snippet: "",
      partial: true,
      date: new Date(start - index * (day / 4)).toISOString(),
      unread: false,
      pinned: false,
      answered: false,
      hasAttachments: false,
      authenticated: true,
      signal: index % 2 === 0 ? "person" : "newsletter",
      categoryId: null,
      messageId: `<old-${index}@demo.example>`,
      references: [],
      text: "The text of an old message.",
      attachments: [],
    };
  });
}

export function createDemoApi(): MiniMailApi {
  // ?mailto=mailto:a@x.com?subject=Hi (URL-encoded) hands the page that link, as if another app had opened it.
  let demoLink = parseMailto(new URLSearchParams(window.location.search).get("mailto") ?? "");
  let demoDefaultMail = false;
  // ?onboarding starts like a fresh install (no account, setup guide not seen) to try the first-run guide.
  const fresh = new URLSearchParams(window.location.search).has("onboarding");
  let accounts: Account[] = fresh ? [] : [ME_GMAIL, ME_UNIVERSITY, ME_ZOHO];
  let messages = seedMessages();
  const history = Number(new URLSearchParams(window.location.search).get("history")) || 0;
  if (history > 0) messages = [...messages, ...oldMail(history)];
  // ?getfail=N makes the first N message opens fail (the page opens each twice in dev, so use 2).
  let getFailures = Number(new URLSearchParams(window.location.search).get("getfail")) || 0;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  /** Conversations merged by hand; like the real backend, the rows keep the thread id the server gave and are rewritten on the way out. */
  const demoLinks = new ThreadLinkMap();

  const summarize = ({
    cc: _cc,
    replyTo: _replyTo,
    messageId: _messageId,
    references: _references,
    html: _html,
    text: _text,
    attachments: _attachments,
    invitation: _invitation,
    ...summary
  }: MessageDetail): MessageSummary => demoLinks.relink([summary])[0]!;

  // Snoozing as the main process does it, in memory. `?snoozed` starts with one that is back, one from Sent nobody answered and one put away.
  let snoozes: Snooze[] = [];
  const snoozeListeners = new Set<(snoozes: Snooze[]) => void>();
  const toastListeners = new Set<Parameters<MiniMailApi["notifications"]["onToast"]>[0]>();
  const mainTarget = ({ accountId, threadId }: SnoozeTarget): SnoozeTarget => ({ accountId, threadId: demoLinks.resolve(accountId, threadId) });
  const snoozeMessages = (target: SnoozeTarget): MessageSummary[] =>
    messages.map(summarize).filter((row) => SNOOZE_MAIL.includes(row.folder) && snoozeKey(row) === snoozeKey(target));
  const demoOwn = (): ReadonlySet<string> => new Set(accounts.map((account) => account.email.toLowerCase()));
  const writeSnoozes = (put: readonly Snooze[], remove: readonly SnoozeTarget[]): void => {
    const gone = new Set([...put, ...remove].map(snoozeKey));
    snoozes = [...snoozes.filter((snooze) => !gone.has(snoozeKey(snooze))), ...put];
    snoozeListeners.forEach((listener) => listener([...snoozes]));
  };
  const heldSnoozes = (targets: readonly SnoozeTarget[]): Snooze[] => {
    const wanted = new Set(targets.map((target) => snoozeKey(mainTarget(target))));
    return snoozes.filter((snooze) => wanted.has(snoozeKey(snooze)));
  };
  const setSnooze = (targets: readonly SnoozeTarget[], until: number): SnoozeChange => {
    const at = Date.now();
    const after = targets.map(mainTarget).map((target): Snooze => ({
      ...target, at, until, ...(snoozeFacts(snoozeMessages(target), demoOwn()) ?? { newest: at, awaiting: false }), firedAt: null, seenAt: null,
    }));
    const before = heldSnoozes(targets);
    writeSnoozes(after, before);
    return { before, after };
  };
  const checkSnoozes = (): void => {
    const answered = snoozes.filter((snooze) => endsOnAnswer(snooze) && wasAnswered(snooze, snoozeMessages(snooze), demoOwn()));
    if (answered.length > 0) writeSnoozes([], answered);
    const due = snoozes.filter((snooze) => snooze.firedAt === null && snooze.until <= Date.now());
    if (due.length === 0) return;
    writeSnoozes(due.map((snooze) => ({ ...snooze, firedAt: Date.now() })), []);
    const row = snoozeMessages(due[0]!)[0];
    if (!row) return;
    const open = { accountId: row.accountId, threadId: row.threadId, folder: "inbox" as const };
    toastListeners.forEach((listener) =>
      listener(due.length === 1
        ? { title: due[0]!.awaiting ? "No reply yet" : "Back from snooze", body: row.subject, open }
        : { title: `${due.length} conversations are back from snooze`, body: "" }),
    );
  };
  setInterval(checkSnoozes, 1000);
  if (new URLSearchParams(window.location.search).has("snoozed")) {
    const seeds = [...new Map(messages.filter((message) => message.folder === "inbox" && !message.pinned).map((message) => [snoozeKey(message), message])).values()];
    const sent = messages.find((message) => message.folder === "sent" && snoozeMessages(message).every((row) => row.folder === "sent"));
    setSnooze([seeds[3], sent].flatMap((message) => (message ? [message] : [])), Date.now() - 60_000);
    snoozes = snoozes.map((snooze) => ({ ...snooze, firedAt: Date.now() }));
    setSnooze([seeds[5]!, seeds[7]!], Date.now() + 20 * 60 * 60_000);
  }

  const capabilities: AccountCapabilities = { googleOAuth: true, microsoftOAuth: true };

  let logoSettings: LogoSettings = { ...DEFAULT_LOGO_SETTINGS };
  /** A made-up logo: the first letter of the site on a colored square. The real app fetches the site's own. */
  const demoLogo = (request: LogoRequest): string | null => {
    if (request.kind === "person") {
      if (!logoSettings.personPhotos) return null;
      const hue = [...request.email].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360;
      return `data:image/svg+xml;utf8,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" fill="hsl(${hue} 40% 60%)"/><circle cx="24" cy="19" r="9" fill="#fff" fill-opacity=".85"/><ellipse cx="24" cy="44" rx="16" ry="13" fill="#fff" fill-opacity=".85"/></svg>`,
      )}`;
    }
    if (request.kind === "brand" && !logoSettings.companyLogos) return null;
    if (isFreemail(request.domain)) return null;
    const hue = [...request.domain].reduce((sum, char) => sum + char.charCodeAt(0) * 7, 0) % 360;
    const letter = request.domain[0].toUpperCase();
    return `data:image/svg+xml;utf8,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" ${hue % 2 === 0 ? "" : 'rx="10" '}fill="hsl(${hue} 65% 45%)"/><text x="24" y="33" font-family="Arial" font-size="28" font-weight="700" text-anchor="middle" fill="#fff">${letter}</text></svg>`,
    )}`;
  };

  let categories: Category[] = defaultCategories();
  /** Conversations the user filed by hand (`accountId:threadId`); null is "no category". */
  const manualCategories = new Map<string, string | null>();
  const trustedSenders = new Set<string>();
  // Like everything else in the demo, drafts and the saved view and filters last until the page is reloaded.
  let demoLibrary: Awaited<ReturnType<MiniMailApi["composeLibrary"]["get"]>> = { signatures: [], defaults: {}, addTo: { replies: false, forwards: false } };
  let demoDrafts: SavedDraft[] = [];
  const demoVersions = new Map<string, DraftVersion[]>();
  const keepDemoVersion = (draft: SavedDraft, reason: DraftVersion["reason"], at: string) => {
    const known = demoVersions.get(draft.id) ?? [];
    const same = known.find((version) => sameDraftContent(version.draft, draft));
    demoVersions.set(draft.id, [{ id: same?.id ?? `v${known.length + 1}`, reason, at, draft }, ...known.filter((version) => version !== same)]);
  };
  const demoVersionInfos = () =>
    Object.fromEntries(
      demoDrafts.flatMap((draft) => {
        const versions = (demoVersions.get(draft.id) ?? []).filter((version) => !sameDraftContent(version.draft, draft));
        return versions.length > 0 ? [[draft.id, versions.map(draftVersionInfo)]] : [];
      }),
    );
  let demoNotifications: NotificationSettings = structuredClone(DEFAULT_NOTIFICATION_SETTINGS);
  let demoOffline: OfflineSettings = { ...DEFAULT_OFFLINE_SETTINGS };
  let demoUpdates: UpdateSettings = { ...DEFAULT_UPDATE_SETTINGS };
  let demoCli: CliSettings = structuredClone(DEFAULT_CLI_SETTINGS);
  const demoCliState = (): CliState => ({
    settings: structuredClone(demoCli),
    launcher: demoCli.enabled ? "/Users/you/Library/Application Support/MiniMail/cli/minimail" : null,
    running: demoCli.enabled,
    skills: SKILL_TARGETS.map((target) => ({
      id: target.id,
      label: target.label,
      folder: target.folder,
      detected: target.id === "claude",
      installed: demoCli.enabled && demoCli.skillTargets.includes(target.id),
    })),
    pathLink: { path: "~/.local/bin/minimail", installed: demoCli.enabled && demoCli.pathLink },
  });
  // Kept in memory only: the demo has no settings file, and its page shares an address with the real app while developing.
  let demoPrefs: UiPrefs = defaultUiPrefs();
  const aiKeys = noKeys();
  let sortProvider: AiProvider = "vercel";
  let codeProvider: ChatProvider = "vercel";
  // A pretend "sort again" so the progress toast can be seen without a key.
  let sortStartedAt: number | null = null;
  let sortJob: SortRange | null = null;
  /** The demo's stored mail that a sort of `range` would go through, in one folder. */
  const inSortRange = (folder: SortFolder, range: SortRange): MessageSummary[] =>
    accounts.flatMap((account) => {
      const rows = messages
        .filter((message) => message.folder === folder && message.accountId === account.id)
        .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
      if (range.kind === "recent") return rows.slice(0, range.count);
      return rows.filter((message) => Date.parse(message.date) >= rangeStart(range));
    });
  const sortProgress = (): CategoryState["ai"]["sorting"] => {
    if (sortStartedAt === null) return null;
    // Accounts are sorted side by side at different speeds, so each bar moves on its own.
    const elapsed = Date.now() - sortStartedAt;
    const perAccount = accounts.map((account, index) => {
      const total = 12 + index * 8;
      return { accountId: account.id, total, done: Math.min(total, Math.floor(elapsed / (220 + index * 60))) };
    });
    const total = perAccount.reduce((sum, account) => sum + account.total, 0);
    const done = perAccount.reduce((sum, account) => sum + account.done, 0);
    return { done, total, accounts: perAccount, finished: done >= total, error: null };
  };
  let codeModel: string = DEFAULT_CODE_MODELS.vercel;
  let sortModel: string = DEFAULT_SORT_MODELS.vercel;
  let sortFolders: SortFolder[] = [...SORT_FOLDERS];
  let completion: CompletionSettings = { ...DEFAULT_COMPLETION };
  let sortingHeld = false;
  const categoryState = (): CategoryState => ({
    categories: categories.map((category) => ({ ...category })),
    ai: {
      configured: aiKeys[sortProvider],
      sortProvider,
      codeProvider,
      codeConfigured: aiKeys[codeProvider],
      keys: { ...aiKeys },
      model: sortModel,
      codeModel,
      sortFolders: [...sortFolders],
      held: sortingHeld,
      completion: { ...completion },
      lastError: null,
      pending: 0,
      sorting: sortProgress(),
      job: sortProgress()?.finished === false ? sortJob : null,
    },
  });

  return {
    accounts: {
      async list() {
        await wait(60);
        return accounts;
      },
      async discover(email) {
        return providerForEmailDomain(email);
      },
      async discoverImap(email) {
        return providerForEmailDomain(email) === "zoho" ? zohoSettings(email, "com", false) : null;
      },
      async add(input: AddAccountInput) {
        await wait(900);
        const provider = input.provider;
        const email =
          "email" in input && input.email ? input.email : `new-${accounts.length}@demo.example`;
        const account: Account = {
          id: `demo-${accounts.length + 1}-${Date.now()}`,
          provider,
          email,
          displayName: email.split("@")[0],
          alias: normalizeAlias(input.alias),
          auth: input.kind === "password" ? "password" : "oauth",
          hue: (accounts.length * 67 + 210) % 360,
          outlookKind: input.provider === "outlook" ? input.outlookKind : undefined,
        };
        accounts = [...accounts, account];
        return account;
      },
      async reconnect(accountId) {
        await wait(900);
        if (!accounts.some((account) => account.id === accountId)) {
          throw new Error("That account no longer exists.");
        }
      },
      async setAvatar(accountId, avatar) {
        await wait(60);
        const existing = accounts.find((account) => account.id === accountId);
        if (!existing) throw new Error("That account no longer exists.");
        const { avatar: _old, ...rest } = existing;
        const updated: Account = avatar ? { ...rest, avatar } : rest;
        accounts = accounts.map((account) => (account.id === accountId ? updated : account));
        return updated;
      },
      async setAlias(accountId, alias) {
        await wait(60);
        const existing = accounts.find((account) => account.id === accountId);
        if (!existing) throw new Error("That account no longer exists.");
        const { alias: _old, ...rest } = existing;
        const normalized = normalizeAlias(alias);
        const updated: Account = normalized ? { ...rest, alias: normalized } : rest;
        accounts = accounts.map((account) => (account.id === accountId ? updated : account));
        return updated;
      },
      async remove(accountId) {
        await wait(60);
        accounts = accounts.filter((account) => account.id !== accountId);
        messages = messages.filter((message) => message.accountId !== accountId);
        notify();
      },
      async capabilities() {
        return capabilities;
      },
    },
    mail: {
      async list(query) {
        // The demo keeps no copy between launches, so there is nothing to paint ahead of the real answer.
        if (query.cacheOnly) return { messages: [], errors: [] };
        await wait();
        const wanted = query.accountIds ?? [];
        const rows = messages.filter((message) => {
          if (wanted.length > 0 && !wanted.includes(message.accountId)) return false;
          if (query.folder === "pinned") return message.folder === "inbox" && message.pinned;
          return message.folder === query.folder;
        });
        // Like the real backend: each account answers with its own newest, and the lists are merged.
        const perAccount = new Map<string, number>();
        const newest = [...rows]
          .sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
          .filter((message) => {
            const taken = perAccount.get(message.accountId) ?? 0;
            perAccount.set(message.accountId, taken + 1);
            return taken < (query.limit ?? 200);
          });
        return {
          messages: newest
            .map(summarize)
            .map((message) => {
              const key = `${message.accountId}:${message.threadId}`;
              const manual = manualCategories.get(key);
              return {
                ...message,
                categoryId: manual !== undefined ? manual : demoCategoryId(message, categories),
              };
            }),
          errors: [],
        };
      },
      async get(ids) {
        // Dev switches to see the slow and failing states: ?slow=8000 delays opening a message,
        // ?getfail=N fails the first N opens (a retry after that works).
        const slow = Number(new URLSearchParams(window.location.search).get("slow")) || 0;
        await wait(100 + slow);
        if (getFailures > 0) {
          getFailures -= 1;
          throw new Error("Simulated server error.");
        }
        // Like a real server: asking for a message deleted elsewhere returns nothing, and it is not listed again.
        const gone = new Set(messages.filter((message) => ids.includes(message.id) && message.id.endsWith(GONE_KEY)).map((message) => message.id));
        if (gone.size > 0) messages = messages.filter((message) => !gone.has(message.id));
        return ids.flatMap((id) => messages.filter((message) => message.id === id));
      },
      async search({ query, folders, accountIds = [] }) {
        await wait(60);
        const search = parseSearch(query);
        if (isEmptySearch(search)) return { messages: [], related: [], capped: false };
        // `category:` and `is:priority` are the page's to apply, as with the real search.
        const filters = search.filters.filter((filter) => filter.field !== "category" && !(filter.field === "is" && filter.values.includes("priority")));
        const rows = messages
          .filter((message) => folders.includes(message.folder) && (accountIds.length === 0 || accountIds.includes(message.accountId)))
          .filter((message) =>
            matchesSearch(message, { words: search.words, filters }, {
              accountNames: (id) => accounts.find((account) => account.id === id)?.email ?? "",
              textOf: () => (message.text ?? htmlToText(message.html ?? "")).toLowerCase(),
              isSnoozed: (row) => heldSnoozes([row]).some((snooze) => snoozeState(snooze) !== "seen"),
            }),
          )
          .map((message) => ({ ...summarize(message), categoryId: demoCategoryId(message, categories) }))
          .sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
        return { messages: rows, related: [], capped: false };
      },
      async older({ folders, accountIds = [], reached, extend }) {
        await wait(150);
        const stored = messages.filter((message) => folders.includes(message.folder) && (accountIds.length === 0 || accountIds.includes(message.accountId)));
        const sources = new Map<string, MessageDetail[]>();
        for (const message of stored) {
          const key = `${message.accountId}|${message.folder}`;
          sources.set(key, [...(sources.get(key) ?? []), message]);
        }
        const newestFirst = [...sources.values()].map((rows) => [...rows].sort((a, b) => Date.parse(b.date) - Date.parse(a.date)));
        const step = olderStep(
          newestFirst.map((rows) => ({
            newest: (before: number, limit: number) => rows.map((row) => Date.parse(row.date)).filter((date) => date < before).slice(0, limit),
          })),
          reached,
          extend,
        );
        // The lists hold each folder's newest; the rest is what no list holds.
        const rows = newestFirst
          .flatMap((list) => list.slice(MAIL_WINDOW))
          .filter((message) => Date.parse(message.date) >= step.from && Date.parse(message.date) < step.to)
          .map((message) => ({ ...summarize(message), categoryId: demoCategoryId(message, categories), unlisted: true }));
        return { messages: rows, horizon: step.horizon, more: step.more };
      },
      async conversation(id) {
        await wait(60);
        const asked = messages.find((message) => message.id === id);
        if (!asked) return [];
        const folders = new Set<MailFolder>(["inbox", "sent", "archive", asked.folder]);
        return messages
          .filter(
            (message) =>
              message.accountId === asked.accountId &&
              demoLinks.resolve(message.accountId, message.threadId) === demoLinks.resolve(asked.accountId, asked.threadId) &&
              folders.has(message.folder),
          )
          .map((message) => ({ ...summarize(message), categoryId: demoCategoryId(message, categories) }));
      },
      async stored(ids) {
        await wait(60);
        const wanted = new Set(ids);
        // The lists hold the newest of each account's folder, as in `older`.
        const places = new Map<string, MessageDetail[]>();
        for (const message of messages) {
          const key = `${message.accountId}|${message.folder}`;
          places.set(key, [...(places.get(key) ?? []), message]);
        }
        return [...places.values()]
          .flatMap((rows) => rows.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(MAIL_WINDOW))
          .filter((message) => wanted.has(message.id))
          .map((message) => ({ ...summarize(message), categoryId: demoCategoryId(message, categories), unlisted: true }));
      },
      async previews(ids) {
        await wait(150);
        const wanted = new Set(ids);
        messages = messages.map((message) =>
          wanted.has(message.id) && message.partial ? { ...message, snippet: message.text ?? "", partial: false } : message,
        );
        return messages.filter((message) => wanted.has(message.id)).map(summarize);
      },
      async history() {
        return { accounts: [] };
      },
      onHistory() {
        return () => {};
      },
      async openAttachment(messageId, attachmentId) {
        const file = demoFile(messages, messageId, attachmentId);
        await wait(150);
        window.open(URL.createObjectURL(file.blob), "_blank", "noopener");
      },
      async saveAttachment(messageId, attachmentId) {
        const file = demoFile(messages, messageId, attachmentId);
        await wait(150);
        const link = document.createElement("a");
        link.href = URL.createObjectURL(file.blob);
        link.download = file.name;
        link.click();
        return true;
      },
      async attachmentContent(messageId, attachmentId) {
        const file = demoFile(messages, messageId, attachmentId);
        await wait(150);
        return { filename: file.name, contentType: "text/plain", contentBase64: btoa(`Demo attachment: ${file.name}\n`) };
      },
      async respondToInvitation(messageId, response: InvitationResponse) {
        await wait(500);
        const target = messages.find((message) => message.id === messageId);
        if (!target?.invitation) throw new Error("This message has no invitation to answer.");
        const { uid } = target.invitation;
        // The answer belongs to the meeting, so every message about it shows it.
        messages = messages.map((message) =>
          message.invitation?.uid === uid ? { ...message, invitation: { ...message.invitation, response } } : message,
        );
      },
      async verificationCodes(ids) {
        // The demo reads with the same rules as the app and has no model to fall back on.
        await wait(60);
        const found: Record<string, string | null> = {};
        for (const message of messages) {
          if (!ids.includes(message.id)) continue;
          const text = message.text?.trim() ? message.text : htmlToText(message.html ?? "");
          found[message.id] = extractVerificationCode({ subject: message.subject, text });
        }
        return found;
      },
      async unsubscribe(ids) {
        await wait(300);
        return ids.map((id) => {
          const info = messages.find((message) => message.id === id)?.unsubscribe;
          if (!info) return { id, status: "failed" as const, error: "This message cannot be unsubscribed from." };
          // The university Career Center refuses, so the demo shows how a failed unsubscribe reaches the Log popover.
          if (info.url.includes("university.example")) {
            return { id, status: "failed" as const, error: "The sender refused the request (status 403)." };
          }
          return info.oneClick ? { id, status: "done" as const } : { id, status: "manual" as const, url: info.url };
        });
      },
      async act(action: MailAction, ids) {
        await wait(80);
        const target = new Set(ids);
        const results: Awaited<ReturnType<MiniMailApi["mail"]["act"]>> = [];
        const moveTo = { archive: "archive", unarchive: "inbox", trash: "trash", spam: "spam" } as const;
        messages = messages.flatMap((message): MessageDetail[] => {
          if (!target.has(message.id)) return [message];
          if (action in moveTo) {
            const folder = moveTo[action as keyof typeof moveTo];
            const nextId = makeMessageId({ ...parseMessageId(message.id)!, folder });
            results.push({ id: message.id, status: "applied", nextId });
            return [{ ...message, id: nextId, folder }];
          }
          results.push({ id: message.id, status: "applied" });
          switch (action) {
            case "markRead":
              return [{ ...message, unread: false }];
            case "markUnread":
              return [{ ...message, unread: true }];
            case "pin":
              return [{ ...message, pinned: true }];
            case "unpin":
              return [{ ...message, pinned: false }];
            case "deleteForever":
              return [];
            default:
              return [message];
          }
        });
        const found = new Set(results.map(({ id }) => id));
        for (const id of ids) if (!found.has(id)) results.push({ id, status: "failed", error: "Message not found." });
        return results;
      },
      async send(draft: Draft) {
        await wait(400);
        const account = accounts.find((candidate) => candidate.id === draft.accountId);
        if (!account) throw new Error("Pick an account to send from.");
        const nativeId = `sent-${Date.now()}`;
        const repliedTo = draft.inReplyTo && draft.inReplyTo.mode !== "forward" ? draft.inReplyTo.messageId : null;
        // A reply joins the conversation it answers, as on a real server.
        const original = repliedTo ? messages.find((message) => message.messageId === repliedTo) : undefined;
        messages = [
          ...messages.map((message) =>
            repliedTo && message.messageId === repliedTo ? { ...message, answered: true } : message,
          ),
          {
            id: makeMessageId({ accountId: account.id, folder: "sent", nativeId }),
            accountId: account.id,
            folder: "sent",
            threadId: original?.threadId ?? nativeId,
            from: { name: account.displayName, email: account.email },
            to: draft.to,
            subject: draft.subject,
            snippet: draft.text.slice(0, 160),
            date: new Date().toISOString(),
            unread: false,
            pinned: false,
            answered: false,
            hasAttachments: false,
            signal: "person",
            categoryId: null,
            cc: draft.cc,
            replyTo: null,
            messageId: `<${nativeId}@demo.example>`,
            references: [],
            html: draft.html?.replace(/cid:([a-z0-9-]+@minimail\.local)/g, (src, cid: string) => {
              const file = draft.attachments?.find((attachment) => attachment.contentId === cid);
              return file ? `data:${file.contentType};base64,${file.contentBase64}` : src;
            }) ?? null,
            text: draft.text,
            attachments: [],
          },
        ];
        listeners.forEach((listener) => listener());
      },
      async contacts() {
        await wait(60);
        return buildContactIndex(messages, new Set(accounts.map((account) => account.email.toLowerCase())));
      },
      onChanged(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      onOpenConversation() { return () => {}; },
      onOpenView() { return () => {}; },
    },
    aiRequest: {
      // The demo sends no requests, so there is nothing to add to them.
      async apply() {
        return {};
      },
    },
    completion: {
      // A canned answer after a short wait, so the dimmed text can be tried without a key.
      async suggest(request) {
        await wait(350);
        if (!completion.enabled || !aiKeys[codeProvider] || !completion.model) return "";
        const sentence = "Thanks for sending this over, I will take a look and come back to you tomorrow.";
        const paragraph = `${sentence} If anything is urgent in the meantime, just let me know.`;
        const answer = completion.length === "sentence" ? sentence : paragraph;
        const spaced = request.before.length > 0 && !/\s$/.test(request.before) ? ` ${answer}` : answer;
        return completion.length === "full" ? `${spaced}\n\nBest regards` : spaced;
      },
    },
    senders: {
      async trusted() {
        return [...trustedSenders];
      },
      async trust(email) {
        trustedSenders.add(trustKey(email));
        return [...trustedSenders];
      },
      async untrust(email) {
        trustedSenders.delete(trustKey(email));
        return [...trustedSenders];
      },
    },
    composeLibrary: {
      async get() { return demoLibrary; },
      async set(value) { demoLibrary = value; return value; },
    },
    delivery: {
      async list() { return []; },
      async schedule() { throw new Error("Send Later is available in the desktop app."); },
      async cancel() {},
    },
    composerWindow: {
      async open() { throw new Error("Separate windows are available in the desktop app."); },
      async focus() { return false; },
      async initialDraft() { return null; },
      async finish() {},
      onCloseRequested() { return () => {}; },
    },
    drafts: {
      onChanged() { return () => {}; },
      async list() {
        return demoDrafts;
      },
      async save(draft, _expected, by) {
        const current = demoDrafts.find((existing) => existing.id === draft.id);
        if (current && by === "cli") keepDemoVersion(current, "before-cli", draft.savedAt);
        demoDrafts = [draft, ...demoDrafts.filter((existing) => existing.id !== draft.id)];
        return demoDrafts;
      },
      async versions() {
        return demoVersionInfos();
      },
      async restore(id, versionId) {
        const previous = demoDrafts.find((existing) => existing.id === id);
        const version = demoVersions.get(id)?.find((candidate) => candidate.id === versionId);
        if (!previous || !version) throw new Error("That version of the draft is gone.");
        const draft = { ...version.draft, savedAt: new Date().toISOString() };
        keepDemoVersion(previous, "before-restore", draft.savedAt);
        demoDrafts = [draft, ...demoDrafts.filter((existing) => existing.id !== id)];
        return { drafts: demoDrafts, previous, draft };
      },
      async remove(id) {
        demoDrafts = demoDrafts.filter((existing) => existing.id !== id);
        return demoDrafts;
      },
    },
    prefs: {
      async get() {
        return structuredClone(demoPrefs);
      },
      async set(patch) {
        demoPrefs = { ...demoPrefs, ...patch };
      },
      async importLegacy() {
        return structuredClone(demoPrefs);
      },
      onChanged: () => () => undefined,
    },
    logos: {
      async get(requests) {
        await wait(80);
        return Object.fromEntries(requests.map((request) => [logoKey(request), demoLogo(request)]));
      },
      async settings() {
        return { ...logoSettings };
      },
      async setSettings(next) {
        logoSettings = { ...next };
        return { ...logoSettings };
      },
    },
    categories: {
      async get() {
        await wait(40);
        return categoryState();
      },
      async save(next, _options) {
        await wait(80);
        const problems = categoryProblems(next);
        if (problems.length > 0) throw new Error(problems[0]);
        categories = next.map((category) => ({
          ...category,
          name: category.name.trim(),
          criteria: category.criteria.trim(),
        }));
        notify();
        return categoryState();
      },
      async setAiKey(provider, key) {
        await wait(80);
        if (key.trim().length < 8) throw new Error("That does not look like an API key.");
        aiKeys[provider] = true;
        return categoryState();
      },
      async clearAiKey(provider) {
        await wait(40);
        aiKeys[provider] = false;
        return categoryState();
      },
      async setSortProvider(provider) {
        await wait(40);
        if (provider !== sortProvider) {
          sortProvider = provider;
          sortModel = DEFAULT_SORT_MODELS[provider];
        }
        return categoryState();
      },
      async setCodeProvider(provider) {
        await wait(40);
        if (provider !== codeProvider) {
          codeProvider = provider;
          if (codeModel !== "") codeModel = DEFAULT_CODE_MODELS[provider];
          if (completion.model !== "") completion = { ...completion, model: DEFAULT_COMPLETION_MODELS[provider] };
        }
        return categoryState();
      },
      async setCodeModel(model) {
        await wait(40);
        if (!CODE_MODEL_PATTERN.test(model.trim())) throw new Error('Use a model id like "openai/gpt-4.1-nano".');
        codeModel = model.trim();
        return categoryState();
      },
      async setSortModel(model) {
        await wait(40);
        if (!SORT_MODEL_PATTERN.test(model.trim())) throw new Error('Use a model id like "typesafe-ai/jev".');
        sortModel = model.trim();
        return categoryState();
      },
      async setSortFolders(folders) {
        await wait(40);
        sortFolders = [...folders];
        return categoryState();
      },
      async setSortingHeld(held, range) {
        await wait(40);
        sortingHeld = held;
        if (!held && range && reachesBack(range)) {
          sortJob = range;
          sortStartedAt = Date.now();
        }
        return categoryState();
      },
      async sortEstimate(request) {
        await wait(120);
        const range = request?.range ?? DEFAULT_RANGE;
        const folders = request?.folders ?? sortFolders;
        const byFolder: Partial<Record<SortFolder, number>> = {};
        // An account added in the demo has no made-up mail: count it as the app does a folder not downloaded yet.
        const empty = accounts.filter((account) => !messages.some((message) => message.accountId === account.id)).length;
        const unread = empty * (range.kind === "recent" ? Math.min(range.count, 2_400) : 2_400);
        for (const folder of folders) {
          byFolder[folder] = unread + new Set(inSortRange(folder, range).map((message) => `${message.accountId}:${message.threadId}`)).size;
        }
        // A fixed price and a rough request size: the demo reaches no price list.
        return buildSortEstimate({
          count: { accounts: accounts.length, byFolder },
          range,
          folders,
          categories: categories.length,
          requestChars: 1250 + categories.reduce((sum, category) => sum + 2 * category.name.length + category.criteria.length, 0),
          provider: sortProvider,
          model: sortModel,
          pricePerMillion: 0.042,
        });
      },
      async setCompletion(settings) {
        await wait(40);
        completion = { ...settings, model: settings.model.trim() };
        return categoryState();
      },
      async testModel(purpose, model) {
        await wait(600);
        const provider = purpose === "features" ? codeProvider : sortProvider;
        if (!aiKeys[provider]) throw new Error(`No ${PROVIDER_LABELS[provider]} key is set.`);
        if (purpose === "features" && !model.trim()) throw new Error("No model is set: AI-enabled features are off.");
      },
      async reclassify(options) {
        await wait(40);
        sortJob = options?.range ?? DEFAULT_RANGE;
        sortStartedAt = Date.now();
        notify();
      },
      async stopSorting() {
        await wait(40);
        sortJob = null;
        sortStartedAt = null;
        notify();
        return categoryState();
      },
      async assign(threads, categoryId) {
        await wait(40);
        for (const key of threads) manualCategories.set(key, categoryId);
        notify();
      },
    },
    threads: {
      async merge({ accountId, main, joining }) {
        await wait(40);
        const change = demoLinks.merge(accountId, main, joining);
        if (!change) return null;
        // Like the real backend: a category chosen by hand for a joined conversation goes to the main one when it has none.
        const target = `${accountId}:${demoLinks.resolve(accountId, main)}`;
        if (!manualCategories.has(target)) {
          const picked = change.after.map((entry) => `${accountId}:${entry.thread}`).find((key) => manualCategories.has(key));
          if (picked) {
            manualCategories.set(target, manualCategories.get(picked) ?? null);
            return { ...change, adopted: { key: target, categoryId: manualCategories.get(target) ?? null } };
          }
        }
        return change;
      },
      async split({ accountId, main, which }) {
        await wait(40);
        return demoLinks.split(accountId, main, which);
      },
      async revert(change) {
        await wait(40);
        demoLinks.revert(change);
        if (change.adopted && manualCategories.get(change.adopted.key) === change.adopted.categoryId) manualCategories.delete(change.adopted.key);
      },
    },
    snooze: {
      async list() {
        return [...snoozes];
      },
      async rows() {
        await wait(40);
        return snoozes.flatMap(snoozeMessages).map((row) => {
          const key = snoozeKey(row);
          const message = messages.find((entry) => entry.id === row.id)!;
          return { ...row, categoryId: manualCategories.has(key) ? manualCategories.get(key)! : demoCategoryId(message, categories) };
        });
      },
      async set(targets, until) {
        await wait(40);
        return setSnooze(targets, until);
      },
      async clear(targets) {
        await wait(40);
        const before = heldSnoozes(targets);
        writeSnoozes([], before);
        return { before, after: [] };
      },
      async seen(targets) {
        writeSnoozes(heldSnoozes(targets).filter((snooze) => snoozeState(snooze) === "back").map((snooze) => ({ ...snooze, seenAt: Date.now() })), []);
      },
      async revert(change) {
        await wait(40);
        writeSnoozes(change.before, heldSnoozes([...change.after, ...change.before]));
      },
      onChanged(listener) {
        snoozeListeners.add(listener);
        return () => void snoozeListeners.delete(listener);
      },
    },
    cli: {
      async get() {
        return demoCliState();
      },
      async set(next) {
        demoCli = structuredClone(next);
        return demoCliState();
      },
      // The demo has no main process to ask the page for anything.
      onPageRequest: () => () => undefined,
      pageReply: () => undefined,
      pageReady: () => undefined,
    },
    offline: {
      async settings() {
        return { ...demoOffline };
      },
      async setSettings(next) {
        demoOffline = { ...next };
        return { ...demoOffline };
      },
    },
    // The demo is not an installed app, so there is nothing to update.
    updates: {
      async state() {
        return { status: "unsupported", currentVersion: "demo" };
      },
      async check() {
        return { status: "unsupported", currentVersion: "demo" };
      },
      async download() {
        return { status: "unsupported", currentVersion: "demo" };
      },
      async install() {
        return { status: "unsupported", currentVersion: "demo" };
      },
      async dismiss() {},
      onCheckRequested() {
        return () => {};
      },
      async settings() {
        return { ...demoUpdates };
      },
      async setSettings(next) {
        demoUpdates = { ...next };
        return { ...demoUpdates };
      },
      onChanged: () => () => undefined,
    },
    notifications: {
      async settings() {
        return structuredClone(demoNotifications);
      },
      async setSettings(next) {
        demoNotifications = structuredClone(next);
        return structuredClone(demoNotifications);
      },
      async openSystemSettings() {
        // Browser demo: there is no system settings app to open.
      },
      async test() {
        if (typeof Notification !== "undefined" && Notification.permission === "default") {
          await Notification.requestPermission();
        }
        if (typeof Notification !== "undefined" && Notification.permission === "granted") {
          new Notification("MiniMail", { body: "This is how a notification will look." });
        }
        return { status: "shown" };
      },
      onToast(listener) {
        toastListeners.add(listener);
        return () => void toastListeners.delete(listener);
      },
    },
    events: demoEvents(),
    // The demo has no coding agents to open: it offers them all, and opening one does nothing.
    mention: {
      async apps() {
        return MENTION_APPS.map(({ id, label }) => ({ id, label }));
      },
      async open() {
        return undefined;
      },
      async search() {
        return undefined;
      },
      async quote() {
        return undefined;
      },
    },
    defaultMail: {
      async get() {
        return { available: true, isDefault: demoDefaultMail, appName: demoDefaultMail ? "MiniMail" : "Mail" };
      },
      async set(isDefault) {
        demoDefaultMail = isDefault;
        return { available: true, isDefault, appName: isDefault ? "MiniMail" : "Mail" };
      },
      async takeLinks() {
        const links = demoLink ? [demoLink] : [];
        demoLink = null;
        return links;
      },
      onLink() { return () => {}; },
    },
    system: {
      async openExternal(url) {
        window.open(url, "_blank", "noopener,noreferrer");
      },
      // A browser has no such signal; the swipe falls back to pauses between wheel events.
      onScrollGesture() { return () => {}; },
      platform: "darwin",
      demo: true,
    },
  };
}
