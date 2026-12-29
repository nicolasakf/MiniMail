/**
 * "Mention to AI": opens a coding agent on this computer with a prompt that points at conversations, so the
 * person can add what they want done. The prompt is the shortest thing that works, `/minimail thread '<id>'` (the skill's slash command): it
 * holds ids only, never a subject, a sender or any text of the mail. The agent reads the conversation through the
 * CLI, which screens it (links, sign-in codes) and obeys what the person allowed. The exception is quoting: text the
 * person highlights in the composer goes into the prompt as a quote, after the draft's id (`mentionQuotePrompt`).
 */

export const MENTION_LABEL = "Mention to AI";
export const MENTION_SEARCH_LABEL = "Search with AI";

/** The apps that open with a prompt already typed in, each by the link its own code reads (nothing is typed into them). */
export const MENTION_APPS = [
  { id: "claude", label: "Claude", scheme: "claude" },
  { id: "codex", label: "ChatGPT", scheme: "codex" },
  { id: "cursor", label: "Grok Build", scheme: "cursor" },
  { id: "antigravity", label: "Antigravity", scheme: "antigravity" },
] as const;

export type MentionAppId = (typeof MENTION_APPS)[number]["id"];

/** The apps by name, for the places that say which to install: "A, B or C". */
export const MENTION_APP_CHOICES = `${MENTION_APPS.slice(0, -1)
  .map((app) => app.label)
  .join(", ")} or ${MENTION_APPS[MENTION_APPS.length - 1].label}`;

export const MENTION_APP_IDS = MENTION_APPS.map((app) => app.id) as unknown as readonly [MentionAppId, ...MentionAppId[]];

/** An app that is installed on this computer, as the page lists it. */
export interface MentionApp {
  id: MentionAppId;
  label: string;
}

export function parseMentionApp(value: unknown): MentionAppId | null {
  return MENTION_APP_IDS.find((id) => id === value) ?? null;
}

/** What the tooltip and the menu items of an app say: "Open in Grok Build". */
export function openInLabel(appLabel: string): string {
  return `Open in ${appLabel}`;
}

/** What the search button and its menu items say: "Search with Grok Build". */
export function searchInLabel(appLabel: string): string {
  return `Search with ${appLabel}`;
}

export function mentionAppLabel(id: MentionAppId): string {
  return MENTION_APPS.find((app) => app.id === id)?.label ?? id;
}

/** Single-quoted for a shell: the ids hold `|`, which a shell would take for a pipe. */
function quoted(id: string): string {
  return `'${id.replaceAll("'", `'\\''`)}'`;
}

const COMMAND = "/minimail thread";

/** What is typed into the app: one command naming the conversations by the id of a message in each. */
export function mentionPrompt(messageIds: readonly string[]): string {
  return `${COMMAND} ${messageIds.map(quoted).join(" ")}`;
}

/**
 * What is typed into the app for an AI search: the person's own typed query (never mail text), asking the agent
 * to search through the CLI and open the matching conversations back in MiniMail via `minimail view`.
 */
export function mentionSearchPrompt(query: string): string {
  const clean = query.trim().replace(/\s+/g, " ");
  return `/minimail Search my mail for: ${clean}. Show the matching conversations in MiniMail with \`minimail view\`.`;
}

/** What the quote button of the composer and its menu items say: "Quote in Claude". */
export function quoteInLabel(appLabel: string): string {
  return `Quote in ${appLabel}`;
}

/** Most characters of highlighted text a quote request may carry; the link's budget is what refuses first. */
export const MENTION_QUOTE_MAX = 20_000;

/**
 * What is typed into the app when the person quotes text they highlighted in the composer: the command that reads the
 * draft it is in (so the agent knows what the message is and what it answers), the text as a Markdown quote, then an
 * empty line where they write what they want. The one place mail text goes into a prompt, because the person picked
 * exactly it; every line is marked as quoted, so none reads as their own words or as a slash command. `draftId` is left
 * out when the agent could not read the draft.
 */
export function mentionQuotePrompt(text: string, draftId?: string): string {
  const lines = text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .replace(/^\s*\n|\s+$/g, "")
    .split("\n");
  const quote = lines.map((line) => (line.trim() ? `> ${line}` : ">")).join("\n");
  const context = draftId ? `/minimail draft show ${quoted(draftId)}\n\nHighlighted in this draft:\n` : "";
  return `${context}${quote}\n\n`;
}

/** Whether a quote fits in one link without being cut off by the receiving app. */
export function mentionQuoteFits(text: string, draftId?: string): boolean {
  return encodeURIComponent(mentionQuotePrompt(text, draftId)).length <= MENTION_LINK_BUDGET;
}

/** The link that opens `app` with `prompt` typed in (it waits for the person; nothing is sent). */
export function mentionLink(app: MentionAppId, prompt: string): string {
  const text = encodeURIComponent(prompt);
  switch (app) {
    case "claude":
      return `claude://code/new?q=${text}`;
    case "codex":
      return `codex://threads/new?prompt=${text}`;
    case "cursor":
      return `cursor://anysphere.cursor-deeplink/prompt?text=${text}`;
    case "antigravity":
      return `antigravity://open?prompt=${text}`;
  }
}

/**
 * The most the encoded prompt may take. The apps read their links up to a limit of their own, and past it the prompt
 * is refused (Grok Build: 10,000 characters with its fixed part) or cut (Claude: 14,336), which would leave conversations
 * out without a word. This is under both.
 */
export const MENTION_LINK_BUDGET = 9000;

/** How many of these conversations (the first ones) fit in one link. */
export function mentionFit(messageIds: readonly string[]): number {
  let used = encodeURIComponent(COMMAND).length;
  let fit = 0;
  for (const id of messageIds) {
    used += encodeURIComponent(` ${quoted(id)}`).length;
    if (used > MENTION_LINK_BUDGET) break;
    fit += 1;
  }
  return fit;
}

/** Whether a search prompt fits in one link without being cut off by the receiving app. */
export function mentionSearchFits(query: string): boolean {
  return encodeURIComponent(mentionSearchPrompt(query)).length <= MENTION_LINK_BUDGET;
}
