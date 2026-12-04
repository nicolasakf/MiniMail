/**
 * Temporary views: a list of conversations the CLI asks the window to show (`minimail view`). A view is the search
 * `view:"<name>"`, so it is listed, searched and acted on like any search result, old mail included, and it ends when
 * the search is cleared. It names conversations (`accountId:threadId`, as the page sees them), not messages, so mail
 * moved out of a folder stays in it. Held in memory only, by the main process (for the stored mail's search) and by the
 * page (for the rows it lists); it is gone when MiniMail quits.
 */
export class SearchViews {
  /** Conversations by view, the name in lower case (a search value is). */
  private readonly views = new Map<string, ReadonlySet<string>>();

  /** Keeps a list under a name that no other view has: the title, or the title and a number. Returns the name. */
  add(title: string, conversations: Iterable<string>): string {
    const base = viewTitle(title);
    let name = base;
    for (let n = 2; this.views.has(name.toLowerCase()); n += 1) name = `${base} ${n}`;
    this.views.set(name.toLowerCase(), new Set(conversations));
    return name;
  }

  /** Keeps a list under exactly this name, replacing one of the same name. For the page, which is told the name. */
  set(name: string, conversations: Iterable<string>): void {
    this.views.set(name.toLowerCase(), new Set(conversations));
  }

  /** Whether the view holds this conversation. A view that does not exist holds nothing. */
  has(name: string, conversation: string): boolean {
    return this.views.get(name.toLowerCase())?.has(conversation) ?? false;
  }
}

/** The title a view has when none is given. */
export const DEFAULT_VIEW_TITLE = "From the CLI";

/** A title as it is written in the search box: no quotes (they end a value), spaces collapsed, never empty. */
export function viewTitle(title: string | undefined): string {
  const text = (title ?? "").replace(/["“”]/g, "'").replace(/\s+/g, " ").trim();
  return text === "" ? DEFAULT_VIEW_TITLE : text;
}

/** What the main process tells the page when a view opens: the name it is searched by and its conversations. */
export interface OpenViewRequest {
  name: string;
  conversations: string[];
}
