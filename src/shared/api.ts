import type { DraftVersionInfo } from "./draft-versions";
import type { AiRequestPatch } from "./ai-request";
import type { ModelPurpose } from "./ai-models";
import type { CliSettings, CliState } from "./cli";
import type { PageReply, PageRequest } from "./cli-page";
import type { AiProvider, ChatProvider } from "./ai-providers";
import type { ComposeLibrary } from "./compose-library";
import type { SortEstimate } from "./sort-estimate";
import type { MergeThreadsRequest, SplitThreadsRequest, ThreadLinkChange } from "./thread-links";
import type { SortRange } from "./sort-range";
import type { Snooze, SnoozeChange, SnoozeTarget } from "./snooze";
import type { CompletionRequest, CompletionSettings } from "./completion";
import type { ImapSettings } from "./imap-settings";
import type { MentionApp, MentionAppId } from "./mention";
import type { DefaultMailState, MailLink } from "./mailto";
import type {
  Account,
  AddAccountInput,
  Category,
  CategoryState,
  Draft,
  DraftAttachment,
  HistoryState,
  InvitationResponse,
  ListQuery,
  ListResult,
  MailAction,
  MailActionResult,
  MessageDetail,
  SavedDraft,
  ScheduledMessage,
  UiPrefs,
  SearchRequest,
  SearchResponse,
  SortFolder,
  SaveCategoriesOptions,
  SortEstimateRequest,
  SortAgainOptions,
  UnsubscribeResult,
  MessageSummary,
  OlderRequest,
  OlderResponse,
} from "./types";
import type { ContactEntry } from "./contacts";
import type { AppEvent, EventReport } from "./events";
import type { LogoRequest, LogoSettings } from "./logos";
import type { NotificationSettings, NotificationTestResult, NotificationToast, OpenConversationRequest } from "./notifications";
import type { OpenViewRequest } from "./search-views";
import type { OfflineSettings } from "./offline";
import type { UpdateSettings, UpdateState } from "./updates";
import type { LegacyPrefs } from "./prefs";

/** Which sign-in methods this build can offer (OAuth needs client ids at build time). */
export interface AccountCapabilities {
  googleOAuth: boolean;
  microsoftOAuth: boolean;
}

/**
 * Everything the renderer may ask of the main process. The preload script exposes
 * exactly this object as `window.minimail`; in a plain browser (dev:web) the
 * renderer swaps in a demo implementation with the same shape.
 */
export interface MiniMailApi {
  accounts: {
    list(): Promise<Account[]>;
    discover(email: string): Promise<Account["provider"] | null>;
    discoverImap(email: string): Promise<ImapSettings | null>;
    add(input: AddAccountInput): Promise<Account>;
    reconnect(accountId: string, calendarAccess?: boolean): Promise<void>;
    remove(accountId: string): Promise<void>;
    /** Names the account in MiniMail only. A blank alias clears it. Returns the updated account. */
    setAlias(accountId: string, alias: string): Promise<Account>;
    /** Sets (a small image `data:` URL) or removes (null) the picture shown for the account. */
    setAvatar(accountId: string, avatar: string | null): Promise<Account>;
    capabilities(): Promise<AccountCapabilities>;
  };
  mail: {
    list(query: ListQuery): Promise<ListResult>;
    get(ids: string[]): Promise<MessageDetail[]>;
    act(action: MailAction, ids: string[]): Promise<MailActionResult[]>;
    /** Searches every message stored on this computer, however old. No network. */
    search(request: SearchRequest): Promise<SearchResponse>;
    /** Stored mail older than the lists' window, a page at a time. No network. */
    older(request: OlderRequest): Promise<OlderResponse>;
    /** Which of these messages are still stored and no folder list holds. No network. */
    stored(ids: string[]): Promise<MessageSummary[]>;
    /** The rest of the conversation a message belongs to, from what is stored, however old. */
    conversation(id: string): Promise<MessageSummary[]>;
    /** Downloads the preview of rows saved from headers alone, and answers with the rows. */
    previews(ids: string[]): Promise<MessageSummary[]>;
    /** The download of older mail now under way (no accounts when there is none). */
    history(): Promise<HistoryState>;
    /** Fires as that download moves, and when search results may have changed (previews arrived). */
    onHistory(listener: (state: HistoryState) => void): () => void;
    /**
     * Unsubscribes from the list behind each message (one per sender): a one-click sender is told
     * right away; one that only has a web page comes back as `manual` with the page to open.
     */
    unsubscribe(ids: string[]): Promise<UnsubscribeResult[]>;
    send(draft: Draft, source?: { id: string; serverMessageId?: string }): Promise<void>;
    /**
     * One-time codes in verification mail, by message id: the code, or null when there is none.
     * An id is missing when the lookup failed and may be tried again later.
     */
    verificationCodes(ids: string[]): Promise<Record<string, string | null>>;
    /** Downloads one attachment and opens it with the app the system picks (risky types are shown in their folder instead). */
    openAttachment(messageId: string, attachmentId: string): Promise<void>;
    /** Downloads one attachment to a place the user chooses; false when they cancel. */
    saveAttachment(messageId: string, attachmentId: string, filename: string): Promise<boolean>;
    /** Downloads one attachment into the form a message being written carries (used to continue a server draft). */
    attachmentContent(messageId: string, attachmentId: string): Promise<DraftAttachment>;
    /** Answers the calendar invitation in a message; the organizer is told. */
    respondToInvitation(messageId: string, response: InvitationResponse): Promise<void>;
    /** Everyone we have sent mail to or received mail from, for recipient suggestions. */
    contacts(): Promise<ContactEntry[]>;
    /** Fires when the main process thinks the mailbox changed (server push, poll tick, window focus). */
    onChanged(listener: () => void): () => void;
    /** Fires when the user clicks a notification about one message: the page should open that conversation. */
    onOpenConversation(listener: (request: OpenConversationRequest) => void): () => void;
    /** The CLI opened a temporary list (`minimail view`): the page shows it as a search. */
    onOpenView(listener: (request: OpenViewRequest) => void): () => void;
  };
  categories: {
    /** Categories plus the state of the AI classifier. */
    get(): Promise<CategoryState>;
    /** Replaces the whole list. Rejects invalid or duplicate names and empty criteria. */
    save(categories: Category[], options?: SaveCategoriesOptions): Promise<CategoryState>;
    /** Stores a provider's API key (encrypted); AI sorting and features run once the chosen provider has one. */
    setAiKey(provider: AiProvider, key: string): Promise<CategoryState>;
    clearAiKey(provider: AiProvider): Promise<CategoryState>;
    /** Chooses where mail is sorted; the sorting model goes back to that provider's default. */
    setSortProvider(provider: AiProvider): Promise<CategoryState>;
    /** Chooses where the AI-enabled features run; their model goes back to that provider's default. */
    setCodeProvider(provider: ChatProvider): Promise<CategoryState>;
    /** Sets the model for the AI-enabled features, such as reading codes the rules cannot ("" turns them off). */
    setCodeModel(model: string): Promise<CategoryState>;
    /** Sets the model that sorts mail into categories. */
    setSortModel(model: string): Promise<CategoryState>;
    /** Chooses which folders' newly arrived mail is sorted automatically (none turns automatic sorting off). */
    setSortFolders(folders: SortFolder[]): Promise<CategoryState>;
    /**
     * Holds back the first sort (the setup guide, on a fresh install), or starts it. `range` is how far
     * back the person chose to go.
     */
    setSortingHeld(held: boolean, range?: SortRange): Promise<CategoryState>;
    /** What a sort with these choices costs at most, with the current categories and model. */
    sortEstimate(request?: SortEstimateRequest): Promise<SortEstimate>;
    /** Turns the composer's text completion on or off and sets how much it may write at once. */
    setCompletion(settings: CompletionSettings): Promise<CategoryState>;
    /**
     * Makes one tiny call to `model` (saved or not) for that purpose, so a bad key, a wrong model id
     * or a network problem shows up now. Rejects with what went wrong.
     */
    testModel(purpose: ModelPurpose, model: string): Promise<void>;
    /**
     * "Sort mail again": the stored mail in this range and these folders is sorted once more with the
     * current criteria. An old answer stays until the new one replaces it; hand-chosen ones stay.
     * With `unsortedOnly`, only conversations with no answer are sent.
     */
    reclassify(options?: SortAgainOptions): Promise<void>;
    /** Gives up a sort that has not finished; what it answered stays. */
    stopSorting(): Promise<CategoryState>;
    /**
     * Files conversations (`accountId:threadId`) under a category by hand, or under none (null).
     * Sorting again leaves such conversations where the user put them.
     */
    /** `ref` goes on the Log event, so the page can offer an Undo on it. */
    assign(threads: string[], categoryId: string | null, ref?: string, via?: "cli"): Promise<void>;
  };
  threads: {
    /**
     * Shows conversations as one: the messages of `joining` appear under the thread id `main`. The mail itself
     * is not touched. Answers what changed (to take it back), or null when they were one already.
     */
    merge(request: MergeThreadsRequest): Promise<ThreadLinkChange | null>;
    /** Takes conversations out of a merged one. Answers what changed, or null when none of them was in it. */
    split(request: SplitThreadsRequest): Promise<ThreadLinkChange | null>;
    /** Puts the links as they were before `change` (the Undo of a merge or a split). */
    revert(change: ThreadLinkChange): Promise<void>;
  };
  snooze: {
    /** Every snoozed conversation, those that came back and are still marked included. */
    list(): Promise<Snooze[]>;
    /** The stored messages of those conversations, since the lists may not hold them. No network. */
    rows(): Promise<MessageSummary[]>;
    /** Puts conversations away until a moment (ms). One already snoozed gets the new time. Answers what changed. */
    set(targets: SnoozeTarget[], until: number): Promise<SnoozeChange>;
    /** Forgets the snoozes of these conversations. Answers what changed. */
    clear(targets: SnoozeTarget[]): Promise<SnoozeChange>;
    /** The person looked at conversations that came back. */
    seen(targets: SnoozeTarget[]): Promise<void>;
    /** Puts the snoozes as they were before `change` (its Undo). */
    revert(change: SnoozeChange): Promise<void>;
    /** Fires with every record when one changed: snoozed, answered, back. */
    onChanged(listener: (snoozes: Snooze[]) => void): () => void;
  };
  aiRequest: {
    /** Changes the extra fields of the AI requests (`settings.json`) and answers with the change that takes it back. */
    apply(patch: AiRequestPatch): Promise<AiRequestPatch>;
  };
  completion: {
    /**
     * What the model suggests after the cursor, or "" when it has nothing to add (or a newer request
     * from the same composer replaced this one). Rejects with what went wrong.
     */
    suggest(request: CompletionRequest): Promise<string>;
  };
  senders: {
    /** Addresses whose remote images load without asking (lowercase). */
    trusted(): Promise<string[]>;
    /** Remembers a sender; returns the updated list. */
    trust(email: string): Promise<string[]>;
    untrust(email: string): Promise<string[]>;
  };
  composeLibrary: {
    get(): Promise<ComposeLibrary>;
    set(value: ComposeLibrary): Promise<ComposeLibrary>;
  };
  delivery: {
    list(): Promise<ScheduledMessage[]>;
    schedule(record: SavedDraft, draft: Draft, sendAt: number): Promise<void>;
    cancel(id: string): Promise<void>;
  };
  composerWindow: {
    open(draft: SavedDraft): Promise<void>;
    focus(draftId: string): Promise<boolean>;
    initialDraft(): Promise<SavedDraft | null>;
    finish(): Promise<void>;
    onCloseRequested(listener: () => void): () => void;
  };
  drafts: {
    onChanged(listener: () => void): () => void;
    /** Drafts kept on this computer, most recently saved first. */
    list(): Promise<SavedDraft[]>;
    /** Writes the draft to disk (replacing the one with the same id); rejects if it could not be saved. */
    /** An edit `by` the CLI first keeps the draft as it was, as an earlier version. */
    save(draft: SavedDraft, expected?: string | null, by?: "cli"): Promise<SavedDraft[]>;
    remove(id: string, expected?: string | null): Promise<SavedDraft[]>;
    /** The earlier versions of each draft that has any, newest first. */
    versions(): Promise<Record<string, DraftVersionInfo[]>>;
    /** Brings an earlier version back, keeping what was there as a version. */
    restore(id: string, versionId: string, expected?: string): Promise<{ drafts: SavedDraft[]; previous: SavedDraft; draft: SavedDraft }>;
  };
  prefs: {
    /** The view tab and list filters the app reopens with. */
    get(): Promise<UiPrefs>;
    /** Remembers the given choices (the others keep their value). */
    set(patch: Partial<UiPrefs>): Promise<void>;
    /**
     * Adds what the page kept in its own storage before the choices lived in `settings.json`, and answers
     * with all the choices. Rejects when it could not be saved; the page then leaves what it found where it is.
     */
    importLegacy(legacy: LegacyPrefs): Promise<UiPrefs>;
    /** Another window of the app changed a choice (the window that made a change is not told of it). */
    onChanged(listener: (prefs: UiPrefs) => void): () => void;
  };
  logos: {
    /**
     * Logos and photos for the given requests, as `data:` URLs keyed by `logoKey`; null where
     * there is none or the setting is off. Never fails: a lookup that errors answers null.
     */
    get(requests: LogoRequest[]): Promise<Record<string, string | null>>;
    settings(): Promise<LogoSettings>;
    setSettings(settings: LogoSettings): Promise<LogoSettings>;
  };
  notifications: {
    settings(): Promise<NotificationSettings>;
    /** Replaces the settings; answers with what was stored. Rejects invalid values. */
    setSettings(settings: NotificationSettings): Promise<NotificationSettings>;
    /** Shows a sample notification and answers how it ended, so the page can say when the system does not let MiniMail show them. */
    test(): Promise<NotificationTestResult>;
    /** Opens the system's notification settings, at MiniMail's entry when the system allows it. macOS only; nothing elsewhere. */
    openSystemSettings(): Promise<void>;
    /** Fires when new mail arrives while the window is in front and the choice is a toast instead of a system notification. */
    onToast(listener: (toast: NotificationToast) => void): () => void;
  };
  offline: {
    settings(): Promise<OfflineSettings>;
    /** Replaces the settings; answers with what was stored. Rejects invalid values. */
    setSettings(settings: OfflineSettings): Promise<OfflineSettings>;
  };
  updates: {
    /** Where updating MiniMail itself stands. `unsupported` in a development run. */
    state(): Promise<UpdateState>;
    /** Looks for a new version now, even with the automatic check off. Never rejects for a failed look: the state's `error` says why. */
    check(): Promise<UpdateState>;
    /** Downloads the new version found; it installs when MiniMail restarts or quits. */
    download(): Promise<UpdateState>;
    /** Quits MiniMail, installs the downloaded version and opens it again. */
    install(): Promise<UpdateState>;
    /** The notice about this version was closed: it is not shown again. */
    dismiss(version: string): Promise<void>;
    settings(): Promise<UpdateSettings>;
    /** Replaces the settings; answers with what was stored. Rejects invalid values. */
    setSettings(settings: UpdateSettings): Promise<UpdateSettings>;
    /** The state changed (found a version, progress, done). Returns the way to stop listening. */
    onChanged(listener: (state: UpdateState) => void): () => void;
    /** "Check for Updates…" in the app menu was chosen: the page runs the check and shows how it ended. */
    onCheckRequested(listener: () => void): () => void;
  };
  cli: {
    /** What the CLI may do, whether it is running, and where its skill is installed. */
    get(): Promise<CliState>;
    /**
     * Replaces the settings and brings the computer in line with them (the socket, the `minimail`
     * command and the skill for each agent ticked). Rejects when they could not be saved.
     */
    set(settings: CliSettings): Promise<CliState>;
    /** The main process asks the page to do something for the CLI (see `PageRequest`). Answer with `pageReply`. */
    onPageRequest(listener: (id: number, request: PageRequest) => void): () => void;
    pageReply(reply: PageReply): void;
    /** Tells the main process the page is listening, so it can send requests (the page announces it again after a reload). */
    pageReady(): void;
  };
  events: {
    /** The journal: every error and the newest other events from the last 30 days, newest first. */
    list(): Promise<AppEvent[]>;
    /** Marks every error so far as done: "Errors only" stops showing them; they stay listed until they age out. */
    markDone(): Promise<void>;
    /** Opens main.log with the computer's default app for it. Rejects when there is no log file to open. */
    openLog(): Promise<void>;
    /** Tells the journal something happened in the page. Fire and forget: never waits, never throws. */
    report(report: EventReport): void;
    /** New or changed events, batched; returns the way to stop listening. */
    onChanged(listener: (events: AppEvent[]) => void): () => void;
  };
  extensions?: {
    request(request: import("./extensions").ExtensionRequest): Promise<import("./extensions").ExtensionReply>;
    onChanged(listener: () => void): () => void;
  };
  mention: {
    /** The supported coding agents installed on this computer (those of `MENTION_APPS`). */
    apps(): Promise<MentionApp[]>;
    /**
     * Opens the app with a prompt typed in that points at the conversations of these messages; the person adds what
     * they want and sends it. Rejects, saying why, when the app is missing or too many conversations were given.
     */
    open(app: MentionAppId, messageIds: string[]): Promise<void>;
    /**
     * Opens the app with a prompt typed in that asks the agent to search mail for the person's typed query and
     * show matching conversations in MiniMail with `minimail view`.
     */
    search(app: MentionAppId, query: string): Promise<void>;
    /**
     * Opens the app with text the person highlighted in the composer, quoted in its prompt, with the command that
     * reads its draft when `draftId` is given. Rejects, saying why, when the app is missing or the text is too long
     * for a link.
     */
    quote(app: MentionAppId, text: string, draftId?: string): Promise<void>;
  };
  /** MiniMail as the app macOS opens email (`mailto:`) links with. */
  defaultMail: {
    get(): Promise<DefaultMailState>;
    /**
     * Asks macOS to make MiniMail the default, or to hand email links to another mail app. macOS may ask the
     * person first, so the answer can still be the old state.
     */
    set(isDefault: boolean): Promise<DefaultMailState>;
    /** The links other apps opened since the last call, each handed over once. */
    takeLinks(): Promise<MailLink[]>;
    /** Fires when a link is waiting to be taken; returns the way to stop listening. */
    onLink(listener: () => void): () => void;
  };
  system: {
    openExternal(url: string): Promise<void>;
    /** Fingers began a scroll on the trackpad, or it ended, momentum included. `at` is `Date.now()` when it happened. */
    onScrollGesture(listener: (phase: "begin" | "end", at: number) => void): () => void;
    platform: string;
    /** True when running the demo backend instead of real accounts. */
    demo: boolean;
  };
}

declare global {
  interface Window {
    minimail?: MiniMailApi;
  }
}
