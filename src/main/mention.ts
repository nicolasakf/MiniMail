import {
  MENTION_APPS,
  mentionAppLabel,
  mentionFit,
  mentionLink,
  mentionPrompt,
  mentionSearchFits,
  mentionSearchPrompt,
  type MentionApp,
  type MentionAppId,
} from "@shared/mention";

export interface MentionDeps {
  /** Whether an app on this computer opens `scheme://` links. */
  installed(scheme: string): boolean;
  /** Opens a link in the app that handles it. Only ever given a link built here from `MENTION_APPS`. */
  open(url: string): Promise<void>;
}

/**
 * "Mention to AI": finds which coding agents are installed and opens one with a prompt typed in. The page names the
 * app and the messages; the link is built here, so the page cannot ask for any other kind of link to be opened.
 */
export class Mention {
  constructor(private readonly deps: MentionDeps) {}

  /** The supported apps installed on this computer, in the order of `MENTION_APPS`. */
  async apps(): Promise<MentionApp[]> {
    return MENTION_APPS.filter((app) => this.deps.installed(app.scheme)).map(({ id, label }) => ({ id, label }));
  }

  /** Opens the app with the conversations of these messages mentioned. Rejects, saying why, when it cannot. */
  async open(app: MentionAppId, messageIds: readonly string[]): Promise<void> {
    const label = mentionAppLabel(app);
    if (!(await this.apps()).some((installed) => installed.id === app)) throw new Error(`${label} is not installed on this computer.`);
    const ids = [...new Set(messageIds)];
    const fit = mentionFit(ids);
    // Never cut the list: a conversation left out without a word would look like one the agent had read.
    if (fit < ids.length) {
      throw new Error(
        fit === 0
          ? `That conversation is too long to mention in ${label}.`
          : `Too many conversations for one mention: ${fit} fit in a link to ${label}, ${ids.length} were selected.`,
      );
    }
    await this.deps.open(mentionLink(app, mentionPrompt(ids)));
  }

  /** Opens the app with a prompt asking it to search for the person's typed query and show results via `minimail view`. */
  async search(app: MentionAppId, query: string): Promise<void> {
    const label = mentionAppLabel(app);
    if (!(await this.apps()).some((installed) => installed.id === app)) throw new Error(`${label} is not installed on this computer.`);
    if (!mentionSearchFits(query)) throw new Error(`That search is too long to open in ${label}.`);
    await this.deps.open(mentionLink(app, mentionSearchPrompt(query)));
  }
}
