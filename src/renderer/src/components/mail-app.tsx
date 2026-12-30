import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { AlarmClock, Archive, ArrowUpRight, Ban, BellOff, FolderInput, History, Inbox, ListX, Mail, MailOpen, Merge, MessagesSquare, PanelRightClose, PanelRightOpen, Pencil, Pin, PinOff, ShieldAlert, ShieldBan, Split, Trash2, User, Zap, type LucideIcon } from "lucide-react";
import { publishOwnAddresses } from "@/lib/own-addresses";
import { toast } from "@/lib/toast";

import { iconFor, senderDomain as domainOf } from "@shared/categories";
import type { AppEvent } from "@shared/events";
import {
  buildFlatList,
  buildFocusedList,
  groupDefs,
  MINIMIZED_SECTION,
  SNOOZED_SECTION,
  PINNED_SECTION,
  threadsInGroup,
  type GroupKind,
  type GroupListItem,
  type ListItem,
} from "@shared/focus-list";
import { isBlockedEntry, isBlockListEmpty, mailToTrash, type BlockKind } from "@shared/blocklist";
import { planUnsubscribe, unsubscribeCommand } from "@shared/unsubscribe";
import { drillFilter, receivedMail, type DashboardRange } from "@shared/dashboard";
import { isPriorityEntry, isPriorityMessage, isPriorityThread, priorityInbox, PRIORITY_GROUP, PRIORITY_GROUP_DEF } from "@shared/priority";
import { filterText, isEmptySearch, parseSearch, searchPredicate } from "@shared/search-query";
import { commandForPress, DEFAULT_SHORTCUTS, matchesShortcut, shortcutHint, shortcutOfPress, type ShortcutId } from "@shared/shortcuts";
import { topThreads } from "@shared/search-rank";
import { buildSenders, threadsFromDomain, threadsFromSender } from "@shared/sender-list";
import { canSnooze, listedAt, snoozeKey, snoozeState } from "@shared/snooze";
import { conversationFolder, groupThreads, MOVE_DESTINATION, withRelatedMessages, type Thread } from "@shared/threads";
import type { OpenConversationRequest } from "@shared/notifications";
import { canMerge, isMerged, MAX_MERGE_AT_ONCE, mergeLabel, originalConversations, SPLIT_LABEL } from "@shared/thread-links";
import type { Contact, MailAction, MailFolder, MessageSummary, ShownFolder, UiPrefs } from "@shared/types";

import { Composer } from "@/components/mail/composer";
import { pageViews } from "@/lib/search-views";
import { Dashboard, type DashboardSelection, type VolumeGrouping } from "@/components/mail/dashboard";
import { FocusedList } from "@/components/mail/focused-list";
import type { DragFiling } from "@/hooks/use-drag-select";
import { draggedConversations } from "@/lib/category-drag";
import { ScheduledMail, useScheduledMail } from "@/components/mail/scheduled-mail";
import { categoryMenuIcon } from "@/components/mail/category-icon";
import { ItemMenu, type MenuEntry } from "@/components/mail/item-menu";
import { MentionButton, mentionEntry } from "@/components/mail/mention-button";
import { mentionThreads } from "@/lib/mention";
import { useMention } from "@/hooks/use-mention";
import { PriorityChip } from "@/components/mail/priority-card";
import { DrillHeader, FOCUS_SEARCH_EVENT, GroupHeader, ListHeader, VIEWS, type MailView } from "@/components/mail/list-header";
import type { SelectModifiers } from "@/components/mail/thread-row";
import { Rail } from "@/components/mail/rail";
import { SNOOZE_ANCHOR, SnoozeMenuButton, SnoozePicker, type SnoozeActions } from "@/components/mail/snooze-controls";
import { SplitHandle } from "@/components/mail/split-handle";
import {
  SenderHeading,
  GroupByDomainButton,
  SenderPanel,
  useSenderPanelState,
  type SenderHeadingActions,
  type SenderNavRow,
  type SenderPanelState,
  type SenderTarget,
} from "@/components/mail/sender-panel";
import { AccountErrorToasts, EmptyList, ListSkeleton, NoAccounts } from "@/components/mail/states";
import { BlockMenuButton, CategoryMenuButton, MuteMenuButton, PrioritySelectionMenuButton, ThreadView } from "@/components/mail/thread-view";
import { useIsMac } from "@/hooks/use-platform";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { SettingsDialog, type SettingsTab } from "@/components/settings/settings-dialog";
import { CliConfirmDialog } from "@/components/mail/cli-confirm-dialog";
import { DefaultMailDialog, useDefaultMailOffer } from "@/components/mail/default-mail-dialog";
import { OnboardingDialog } from "@/components/mail/onboarding-dialog";
import { useOnboarding } from "@/hooks/use-onboarding";
import { useMailLinks } from "@/hooks/use-mail-links";
import { useHistoryNotice } from "@/hooks/use-history-notice";
import { ConfirmPopover } from "@/components/ui/confirm-popover";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useCategories } from "@/hooks/use-categories";
import { ExtensionPanel, useExtensionTabs, type ExtensionScreen } from "@/components/mail/extension-tabs";
import { dashboardData } from "@/lib/dashboard-data";
import { useDashboardMail } from "@/hooks/use-dashboard-mail";
import { useConversationMail, useStoredConversation } from "@/hooks/use-conversation-mail";
import { useMinimizedCategories } from "@/hooks/use-minimized-categories";
import { useHiddenFolderMatches } from "@/hooks/use-hidden-folder-matches";
import { useCliPage } from "@/hooks/use-cli-page";
import { askPerson, takeBackRequest, useCliDialogOpen, useRequestsAside } from "@/lib/cli-confirm";
import { unsubscribeForCli } from "@/lib/cli-unsubscribe";
import { SHOWN_FOLDERS, searchLookupsFor, useMailbox } from "@/hooks/use-mailbox";
import { api } from "@/lib/api";
import { effectiveCategoryLayout, setAppearance, useAppearance } from "@/lib/appearance";
import { mailLinkSeed, newMessageSeed, type ComposeSeed } from "@/lib/compose";
import { signedBody } from "@/lib/signatures";
import { draftText } from "@/lib/editor-html";
import { conversationRequest, hostOf, minimizeOthers, popIn, popOut, popOutAway, repliesIn, setMinimized, showExisting, type ComposeOptions } from "@/lib/composer-host";
import { refreshContacts } from "@/lib/contact-cache";
import { deleteDraft, listDrafts, newDraftId, removeDraft, removeServerDraft, restoreDraft, saveDraft, seedFromDraft, seedFromServerDraft, useDrafts, useDraftVersions } from "@/lib/drafts";
import { setDraftsPinned, usePinnedDrafts } from "@/lib/pinned-drafts";
import { draftVersionEntries, restoreFromMenu } from "@/components/mail/draft-versions";
import { DRAFT_VERSIONS_LABEL } from "@shared/draft-versions";
import { draftIdOf, draftMessage, draftThreads, isLocalDraftId, isLocalDraftThread, threadBehindDraft } from "@/lib/local-drafts";
import { contactLabel, FOLDER_TITLES, historyLabel } from "@/lib/format";
import { isTypingTarget } from "@/lib/keyboard";
import { DELETE_FOREVER_CONFIRM } from "@/lib/delete-confirm";
import { unsubscribeButton, unsubscribeConfirm } from "@/lib/unsubscribe-confirm";
import { recordUnsubscribed, useUnsubscribed } from "@/lib/unsubscribed";
import { blockSections, blockTargets, emailTargets, muteMenuLabel, muteSections, priorityChoiceSections, useBlockList, type MuteKind } from "@/lib/blocklist";
import { mutedCheck, withMute } from "@/lib/mute";
import { useNotificationSettings } from "@/hooks/use-notification-settings";
import { SwipeArea } from "@/components/mail/swipe-area";
import { backStep, canReturnTo, type MailLocation } from "@/lib/mail-navigation";
import { TargetsDialog } from "@/components/mail/targets-dialog";
import { targetsAsk, type TargetsAsk } from "@/lib/targets-confirm";
import { prioritySections, setBlockedClearingPriority, setPriority, togglePriority, usePriority } from "@/lib/priority";
import { actionsForThread, DELETE_DRAFT } from "@/lib/row-actions";
import { cn } from "@/lib/utils";
import { countedTargets, recordAction, reportError } from "@/lib/events";
import { mergeConversations, splitConversations, type LinkDeps } from "@/lib/thread-links";
import { markSnoozeSeen, snoozeConversations, stopSnoozing, useSnoozes, useSnoozeSync } from "@/lib/snooze";
import { layOutSnoozed, withSnoozeSections } from "@/lib/snooze-list";
import { SNOOZE_LABEL, snoozeChoices, snoozeTimeLabel } from "@/lib/snooze-times";
import { useSnoozedThreads } from "@/hooks/use-snoozed-mail";
import { newUndoRef, undoStack } from "@/lib/undo-stack";

/** The sidebar's tabs and the command of each; the Dashboard comes first. */
const RAIL_SHORTCUTS: readonly { id: ShortcutId; folder: MailFolder | null }[] = [
  { id: "dashboard", folder: null },
  { id: "inboxFolder", folder: "inbox" },
  { id: "draftsFolder", folder: "drafts" },
  { id: "sentFolder", folder: "sent" },
];

/** What the fixed keys stand for in a list, beside the shortcuts the person can change. */
const FIXED_KEY_COMMANDS: Readonly<Record<string, ShortcutId>> = {
  ArrowDown: "next",
  ArrowUp: "previous",
  Enter: "open",
  Backspace: "trash",
  Delete: "trash",
};

/** Keys that are only held while another is pressed. */
const MODIFIER_KEYS: ReadonlySet<string> = new Set(["Shift", "Control", "Meta", "Alt", "CapsLock"]);

/** What the split view's pane shows for a selected row: its conversation, or nothing for a category row. */
function paneIdFor(item: ListItem | undefined): string | null {
  return item?.type === "thread" ? item.thread.id : null;
}

/** Actions that take a conversation out of the current view. */
function removesFromView(action: MailAction, folder: MailFolder): boolean {
  return (
    action === "archive" ||
    action === "unarchive" ||
    action === "trash" ||
    action === "spam" ||
    action === "deleteForever" ||
    (action === "unpin" && folder === "pinned")
  );
}

/** Actions that move a conversation to another folder. */
const MOVE_ACTIONS: ReadonlySet<MailAction> = new Set(["archive", "unarchive", "trash", "spam", "deleteForever"]);

/**
 * The messages of a conversation in a mixed list an action applies to: a move takes the messages
 * in the folder the conversation is shown in (see `conversationFolder`); flags take them all.
 */
function idsForAction(action: MailAction, thread: Thread): string[] {
  const from = conversationFolder(thread);
  return thread.messages
    .filter((message) => !MOVE_ACTIONS.has(action) || message.folder === from)
    .map((message) => message.id);
}

const PINNED_COLLAPSED_KEY = "minimail.pinnedCollapsed";
const MINIMIZED_EXPANDED_KEY = "minimail.minimizedExpanded";
const COLLAPSED_DATES_KEY = "minimail.collapsedDateSections";
const SNOOZED_EXPANDED_KEY = "minimail.snoozedExpanded";

/** The date headings (Today, This Week, October, ...) the user folded last time; never throws. */
function readCollapsedDates(): Set<string> {
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_DATES_KEY) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((key): key is string => typeof key === "string") : []);
  } catch (error) {
    reportError("storage", "Could not read the folded sections", error);
    return new Set();
  }
}

/** Whether the user unfolded the Snoozed heading last time (it starts folded); never throws. */
function readSnoozedExpanded(): boolean {
  try {
    return window.localStorage.getItem(SNOOZED_EXPANDED_KEY) === "1";
  } catch (error) {
    reportError("storage", "Could not read the folded sections", error);
    return false;
  }
}

/** Whether the user unfolded the Minimized heading last time (it starts folded); never throws. */
function readMinimizedExpanded(): boolean {
  try {
    return window.localStorage.getItem(MINIMIZED_EXPANDED_KEY) === "1";
  } catch (error) {
    reportError("storage", "Could not read the folded sections", error);
    return false;
  }
}

/** Whether the user folded the Pinned heading last time; storage may be unavailable, so never throw. */
function readPinnedCollapsed(): boolean {
  try {
    return window.localStorage.getItem(PINNED_COLLAPSED_KEY) === "1";
  } catch (error) {
    reportError("storage", "Could not read the folded sections", error);
    return false;
  }
}

/** How long a first press of a destructive shortcut waits for its confirming second press. */
const CONFIRM_WINDOW_MS = 3000;

/** A destructive shortcut that has been pressed once and is waiting for the same key again. */
interface PendingConfirm {
  key: string;
  action: MailAction;
  threadId: string;
  timer: ReturnType<typeof setTimeout>;
}

/** An open item menu: where it is, and which list row (or the open conversation) it is for. */
interface ItemMenuState {
  x: number;
  y: number;
  /** A row key, or null for the conversation on screen. */
  key: string | null;
}

interface ComposeState {
  seed: ComposeSeed;
  /** The draft it was saved under while open, when its seed had none (quoting saves it). */
  draftId?: string;
  /** Remounts the composer so each opening starts from a fresh seed. */
  id: number;
  /** Folded into the tray at the bottom right; its editor stays mounted. */
  minimized: boolean;
  /**
   * The conversation (the slot of its `ThreadView`) this composer is written in, as the last card of it; null when
   * it floats. Leaving the conversation, minimizing or expanding sets it back to null: see `lib/composer-host.ts`.
   */
  inlineIn: number | null;
}

/** The end of the conversation on screen, where a reply is written. `id` is new for every view that mounts. */
interface InlineSlot {
  id: number;
  element: HTMLElement;
}

/** The "Top results" block: how many conversations it holds, and how long the list must be to have one. */
const TOP_RESULTS = 3;
const TOP_RESULTS_ABOVE = 8;
const NO_THREADS: Thread[] = [];

/**
 * The whole client: rail, the list in the chosen view (by category, by sender, or plain),
 * conversation view and dialogs.
 */
export function MailApp() {
  /** The folders whose mail the Inbox list shows: only the inbox until others are checked. */
  const [shownFolders, setShownFolders] = useState<readonly ShownFolder[]>(["inbox"]);
  /** Choices the user has made since launch; the saved ones arriving late must not override them. */
  const touchedPrefs = useRef(new Set<keyof UiPrefs>());
  /** Remembers a choice on disk so the app reopens the same way. */
  const savePrefs = useCallback((patch: Partial<UiPrefs>) => {
    for (const key of Object.keys(patch)) touchedPrefs.current.add(key as keyof UiPrefs);
    api.prefs.set(patch).catch(() => undefined); // expected: recorded by the main process; only the memory of the choice is lost.
  }, []);
  const shownFoldersRef = useRef(shownFolders);
  shownFoldersRef.current = shownFolders;
  const toggleShownFolder = useCallback(
    (name: ShownFolder) => {
      const current = shownFoldersRef.current;
      const next = current.includes(name) ? current.filter((entry) => entry !== name) : [...current, name];
      shownFoldersRef.current = next;
      setShownFolders(next);
      savePrefs({ shownFolders: [...next] });
    },
    [savePrefs],
  );
  const { categories, ai, setState: setCategoryState } = useCategories();
  const priority = usePriority();
  useSnoozeSync();
  const snoozes = useSnoozes();
  /** What the search box's `category:`, `is:priority` and `is:snoozed` filters look at. */
  const searchLookups = useMemo(
    () => ({
      categoryName: (id: string) => categories.find((category) => category.id === id)?.name ?? "",
      isPriority: (message: MessageSummary) => isPriorityMessage(priority, message),
      // As in the main process: put away, or back and not looked at yet.
      isSnoozed: (message: MessageSummary) => {
        const snooze = snoozes.get(snoozeKey(message));
        return snooze !== undefined && snoozeState(snooze) !== "seen";
      },
    }),
    [categories, priority, snoozes],
  );
  const {
    accounts,
    accountsLoaded,
    reloadAccounts,
    scope,
    setScope,
    folder,
    setFolder,
    threads: allThreads,
    loading,
    syncing,
    pendingAccounts,
    errors,
    query,
    setQuery,
    refresh,
    act: mailboxAct,
    perform: mailboxPerform,
    assignCategory,
    undo,
    actions,
    actionVersion,
    dashboardChanged,
    foundRows,
    searchCapped,
    related,
    older,
    reviseElsewhere,
    applyElsewhere,
    fillPreviews,
    forget,
    history,
  } = useMailbox(shownFolders, searchLookups);
  /** Files conversations under a category (or none) and says so; the menu and the open conversation share it. */
  /** The mail of the Dashboard list on screen, which can reach further back than the lists do. */
  const dashboardRows = useRef<readonly MessageSummary[]>([]);
  const fileUnderCategory = useCallback(
    (targets: string[], categoryId: string | null) => {
      void assignCategory(targets, categoryId, { elsewhere: dashboardRows.current });
      const where = categoryId === null ? "no category" : (categories.find((c) => c.id === categoryId)?.name ?? "category");
      toast(`${targets.length > 1 ? `${targets.length} conversations` : "Conversation"} moved to ${where}`);
    },
    [assignCategory, categories],
  );
  /** The toolbar's unread filter: lists show only conversations with unread mail, in every view and folder. */
  const [unreadOnly, setUnreadOnlyState] = useState(false);
  /** While the priority list is open its unread filter starts on; `prev` is what to go back to when it closes. */
  const priorityFilter = useRef<{ prev: boolean; touched: boolean } | null>(null);
  const setUnreadOnly = useCallback(
    (on: boolean) => {
      if (priorityFilter.current) priorityFilter.current.touched = true;
      setUnreadOnlyState(on);
      savePrefs({ unreadOnly: on });
    },
    [savePrefs],
  );

  // --- Dashboard: statistics over Inbox, Archive, Spam and Trash, and the mail behind them -------
  const [screen, setScreen] = useState<"mail" | "dashboard" | ExtensionScreen>("mail");
  const onDashboard = screen === "dashboard";
  const onExtension = typeof screen === "object";
  const [dashboardRange, setDashboardRange] = useState<DashboardRange>("30d");
  const [volumeBy, setVolumeBy] = useState<VolumeGrouping>("read");
  /** What a Dashboard click picked; its mail is listed instead of the charts. */
  const [drill, setDrill] = useState<DashboardSelection | null>(null);
  /** The mail behind a Dashboard click is on screen, as a list like the Inbox's. */
  const inDrill = onDashboard && drill !== null;
  /** The folders a Dashboard list shows: all of them until the user turns some off. */
  const [drillShown, setDrillShown] = useState<readonly ShownFolder[]>(SHOWN_FOLDERS);
  const toggleDrillFolder = useCallback((name: ShownFolder) => {
    setDrillShown((previous) =>
      previous.includes(name) ? previous.filter((entry) => entry !== name) : [...previous, name],
    );
  }, []);
  /**
   * The open conversation after an action moved it out of the list (archived, trashed, ...): it stays
   * on screen, filed under its new folder, instead of closing.
   */
  const [held, setHeld] = useState<{ thread: Thread; folder: MailFolder; gone?: boolean } | null>(null);
  /** The folder the list on screen belongs to: a Dashboard list mixes folders, like the Inbox list. */
  const listFolder: MailFolder = inDrill ? "inbox" : folder;
  /** The folder a conversation is in; in a list that mixes folders that can be Archive, Trash or Spam. */
  const threadFolder = useCallback(
    (thread: Thread): MailFolder =>
      held && held.thread.id === thread.id
        ? held.folder
        : listFolder === "inbox"
          ? conversationFolder(thread)
          : listFolder,
    [listFolder, held],
  );
  const dashboardMail = useDashboardMail(
    accounts,
    onDashboard,
    actions,
    actionVersion,
  );
  const { reload: reloadDashboard } = dashboardMail;
  // A command or category change on old mail reaches the Dashboard's copy of it too.
  reviseElsewhere.current = dashboardMail.revise;
  applyElsewhere.current = dashboardMail.apply;
  // Old mail is read once. It is read again when the categories change (its labels do), when a
  // download of older mail ends and when a sort of stored mail does.
  const categoryKey = categories.map((category) => category.id).join(",");
  const downloadingHistory = history.accounts.length > 0;
  const sortingStored = ai !== null && ai.job !== null;
  const readWith = useRef({ categoryKey, downloadingHistory, sortingStored });
  const { reread: rereadList } = older;
  const { reread: rereadDashboard } = dashboardMail;
  useEffect(() => {
    const was = readWith.current;
    readWith.current = { categoryKey, downloadingHistory, sortingStored };
    const recategorized = was.categoryKey !== "" && was.categoryKey !== categoryKey;
    const ended = (was.downloadingHistory && !downloadingHistory) || (was.sortingStored && !sortingStored);
    if (!recategorized && !ended) return;
    rereadList();
    rereadDashboard();
  }, [categoryKey, downloadingHistory, sortingStored, rereadList, rereadDashboard]);
  dashboardChanged.current = dashboardMail.changed;

  /** Whether a message of a Dashboard list is in the account and folders the toolbar shows. */
  const inDrillView = useCallback(
    (message: MessageSummary) =>
      (scope === "all" || message.accountId === scope) &&
      (!SHOWN_FOLDERS.includes(message.folder as ShownFolder) || drillShown.includes(message.folder as ShownFolder)),
    [scope, drillShown],
  );

  const dashboard = useMemo(
    () => dashboardData(dashboardMail.project, inDrillView, accounts.map((account) => account.email)),
    [dashboardMail.project, inDrillView, accounts],
  );
  const dashboardMessages = useMemo(() => drill ? dashboard.messages() : [], [dashboard, drill]);

  const drillMatches = useMemo(() => {
    if (!drill) return [];
    const matches = drillFilter(drill, Date.now());
    return receivedMail(dashboardMessages, accounts.map((account) => account.email)).filter(matches);
  }, [drill, dashboardMessages, accounts]);

  /** Whole conversations of the matching mail (the user's own replies included), newest first. */
  const drillKept = useRef<{ drill: DashboardSelection | null; keys: Set<string> }>({ drill: null, keys: new Set() });
  const drillThreads = useMemo(() => {
    // A conversation stays in the list for as long as this Dashboard list is open, even when it
    // stops matching: opening an unread one marks it read, and it must not vanish from under the reader.
    if (drillKept.current.drill !== drill) drillKept.current = { drill, keys: new Set() };
    if (!drill) return [];
    const keys = drillKept.current.keys;
    for (const message of drillMatches) keys.add(`${message.accountId}:${message.threadId}`);
    return groupThreads(
      dashboardMessages.filter((message) => keys.has(`${message.accountId}:${message.threadId}`)),
    );
  }, [drill, drillMatches, dashboardMessages]);

  const drillRows = useMemo(() => drillThreads.flatMap((thread) => thread.messages), [drillThreads]);
  dashboardRows.current = drillRows;

  /** The conversations of a Dashboard list after the toolbar's account, folders, search and unread filter. */
  const drillListThreads = useMemo(() => {
    if (!drillRows.length) return [];
    const matches = searchPredicate(parseSearch(query), searchLookupsFor(accounts, searchLookups));
    const messages = drillRows.filter((message) => inDrillView(message) && matches(message));
    const shown = messages.length === drillRows.length ? drillThreads : groupThreads(messages);
    return unreadOnly ? shown.filter((thread) => thread.unread) : shown;
  }, [accounts, drillRows, drillThreads, inDrillView, query, searchLookups, unreadOnly]);

  const savedDrafts = useDrafts();
  // A server draft that was opened here and kept lives on as a local draft; list only that one.
  const keptServerDrafts = useMemo(
    () => new Set(savedDrafts.flatMap((draft) => (draft.serverMessageId ? [draft.serverMessageId] : []))),
    [savedDrafts],
  );
  /** The drafts written here, as conversations beside the server's (same rows, selection and menus). */
  const localDraftThreads = useMemo(() => {
    if (folder !== "drafts" || inDrill) return [];
    const matches = searchPredicate(parseSearch(query), searchLookupsFor(accounts, searchLookups));
    const messages = savedDrafts
      .filter((draft) => scope === "all" || draft.accountId === scope)
      .map((draft) => {
        const account = accounts.find((item) => item.id === draft.accountId);
        return draftMessage(draft, { name: "", email: account?.email ?? "" });
      })
      .filter(matches);
    return draftThreads(messages);
  }, [accounts, folder, inDrill, query, savedDrafts, scope, searchLookups]);
  const pinnedDrafts = usePinnedDrafts();
  /** The stored mail of the snoozed conversations, for the Inbox list's two sections. */
  const snoozedMail = useSnoozedThreads(actions, actionVersion, scope);
  /** The Inbox list without a search: what is snoozed leaves it, what came back goes on top. */
  const snoozeLayout = useMemo(
    () =>
      inDrill || folder !== "inbox" || query.trim() !== "" || snoozes.size === 0
        ? null
        : layOutSnoozed(allThreads, snoozedMail, snoozes, {
            shown: (name) => shownFolders.includes(name as ShownFolder),
            keep: (thread) => !unreadOnly || thread.unread,
          }),
    [allThreads, folder, inDrill, query, shownFolders, snoozedMail, snoozes, unreadOnly],
  );
  const threads = useMemo(() => {
    if (inDrill) return drillListThreads;
    if (snoozeLayout) return snoozeLayout.listed;
    const shown = unreadOnly ? allThreads.filter((thread) => thread.unread) : allThreads;
    if (folder !== "drafts") return shown;
    const server =
      keptServerDrafts.size === 0
        ? shown
        : shown.filter((thread) => !thread.messages.some((message) => keptServerDrafts.has(message.id)));
    const local = unreadOnly ? [] : localDraftThreads;
    const all =
      local.length === 0
        ? server
        : [...local, ...server].sort((a, b) => Date.parse(b.latest.date) - Date.parse(a.latest.date));
    // Pins on drafts are this app's own: the server's flag is ignored, so a draft pinned or starred elsewhere is not.
    return all.map((thread) => (thread.pinned === pinnedDrafts.has(thread.latest.id) ? thread : { ...thread, pinned: pinnedDrafts.has(thread.latest.id) }));
  }, [allThreads, drillListThreads, folder, inDrill, keptServerDrafts, localDraftThreads, pinnedDrafts, snoozeLayout, unreadOnly]);
  /** Everything on the list that can be selected: `threads` and the snoozed ones in their own sections. */
  const selectable = useMemo(() => (snoozeLayout ? [...threads, ...snoozeLayout.back, ...snoozeLayout.waiting] : threads), [snoozeLayout, threads]);

  /**
   * Every action goes through here. A draft written here is on this computer only: deleting it
   * removes the file entry (and the server draft it was opened from); the other actions have no
   * meaning for it and are left out. Everything else goes on to the mailbox.
   */
  const act = useCallback<typeof mailboxAct>(
    (action, ids, source) => {
      if (folder === "drafts" && !inDrill) {
        // Drafts can be pinned (on this computer only) or deleted; archive, read and the rest mean nothing for them.
        if (action === "pin" || action === "unpin") return setDraftsPinned(ids, action === "pin");
        if (action !== "trash" && action !== "deleteForever") return;
        setDraftsPinned(ids, false);
      }
      const local = ids.filter(isLocalDraftId);
      if (local.length === 0) return mailboxAct(action, ids, source);
      const rest = ids.filter((id) => !isLocalDraftId(id));
      if (rest.length > 0) mailboxAct(action, rest, source);
      if (action !== "trash" && action !== "deleteForever") return;
      const removed = local.flatMap((id) => savedDrafts.filter((draft) => draft.id === draftIdOf(id)));
      if (removed.length === 0) return;
      for (const draft of removed) {
        void deleteDraft(draft.id);
        void removeServerDraft(draft.serverMessageId, "discarded");
      }
      const ref = newUndoRef("draft");
      // The server copy is in its Trash by now, so the restored draft stands on its own.
      const restore = () => removed.forEach((draft) => void saveDraft({ ...draft, serverMessageId: undefined }).catch((error) => reportError("drafts", "Could not restore a draft", error)));
      undoStack.push({ ref, label: removed.length === 1 ? "Deleted a draft" : `Deleted ${removed.length} drafts`, run: restore });
      toast(removed.length === 1 ? "Draft deleted" : `${removed.length} drafts deleted`, {
        duration: 6000,
        action: { label: "Undo", onClick: () => undoStack.undo(ref) },
      });
    },
    [folder, inDrill, mailboxAct, savedDrafts],
  );
  /** Conversations in the list with unread priority mail: what the card beside the view tabs counts. */
  const priorityThreads = useMemo(
    () =>
      folder === "inbox" && !onDashboard
        ? priorityInbox(
            priority,
            // The ones put away or on top as reminders are not in the priority list, so they are not counted either.
            snoozeLayout ? allThreads.filter((thread) => !snoozes.has(thread.id) || snoozeState(snoozes.get(thread.id)!) === "seen") : allThreads,
            accounts.map((account) => account.email),
          )
        : [],
    [priority, allThreads, accounts, folder, onDashboard, snoozeLayout, snoozes],
  );
  const [view, setView] = useState<MailView>("category");
  /** Drafts and Sent are always a plain list: the Smart and Sender views make no sense there. */
  const listOnly = !inDrill && (folder === "drafts" || folder === "sent");
  const activeView: MailView = listOnly ? "list" : view;
  // Reopen with the view tab and list filters that were last chosen.
  useEffect(() => {
    api.prefs
      .get()
      .then((saved) => {
        const touched = touchedPrefs.current;
        if (!touched.has("view")) setView(saved.view);
        if (!touched.has("unreadOnly")) setUnreadOnlyState(saved.unreadOnly);
        if (!touched.has("shownFolders")) setShownFolders(saved.shownFolders);
      })
      .catch(() => undefined); // expected: recorded by the main process; the defaults are fine if the saved choices cannot be read.
  }, []);

  const [openThreadId, setOpenThreadId] = useState<string | null>(null);
  /** Split view only: the open conversation fills the window (Enter or a double click), as without the split view. */
  const [readFull, setReadFull] = useState(false);
  /** The group whose own list is showing (Category view). */
  const [openGroupKind, setOpenGroupKind] = useState<GroupKind | null>(null);
  /** The sender picked in the Sender view's panel; the first one stands in until one is picked. */
  const [senderKey, setSenderKey] = useState<string | null>(null);
  /** A domain picked in the panel (grouped by domain); it lists the mail of all its senders. */
  const [senderDomain, setSenderDomain] = useState<string | null>(null);
  /** Sender view: the arrow keys walk the senders panel instead of the mail list. */
  const [senderPanelFocus, setSenderPanelFocus] = useState(false);
  /** The panel's rows as it shows them (filled by the panel), and its state, for the keyboard. */
  const senderNavRows = useRef<readonly SenderNavRow[]>([]);
  const senderPanelRef = useRef<SenderPanelState | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  /** Where a shift-click or shift+arrow range starts; follows plain clicks and plain arrows. */
  const anchorKey = useRef<string | null>(null);
  /** The vertical card Down left from, so Up from the list below returns to that card. */
  const cardBelowKey = useRef<string | null>(null);
  const [checked, setChecked] = useState<ReadonlySet<string>>(new Set());
  const [searchOpen, setSearchOpen] = useState(false);
  // Any number of composers can be open; at most one is out of the tray, the rest are minimized.
  const [composes, setComposes] = useState<readonly ComposeState[]>([]);
  const [composerTray, setComposerTray] = useState<HTMLElement | null>(null);
  const activeComposer = composes.some((item) => !item.minimized);
  const cliRequestsAside = useRequestsAside();
  const setComposeMinimized = useCallback((id: number, minimized: boolean) => {
    setComposes((previous) => setMinimized(previous, id, minimized));
  }, []);
  // The end of the conversation on screen, where a reply opens (see `lib/composer-host.ts`). One view is on screen at
  // a time; the slot is new each time one mounts, so a composer written in one never follows into another.
  const [inlineSlot, setInlineSlot] = useState<InlineSlot | null>(null);
  const inlineSlotRef = useRef(inlineSlot);
  inlineSlotRef.current = inlineSlot;
  const slotCount = useRef(0);
  const registerInlineSlot = useCallback(
    (element: HTMLElement | null) => setInlineSlot(element ? { id: ++slotCount.current, element } : null),
    [],
  );
  // Leaving the conversation (Back, Esc, another conversation or folder, the pane closing) pops what was written in it
  // out into the floating composer: the same session moved, never closed, so nothing is lost or made twice.
  const shownSlotId = inlineSlot?.id ?? null;
  useEffect(() => {
    setComposes((previous) => popOutAway(previous, shownSlotId));
  }, [shownSlotId]);
  /** The composer written at the end of the conversation on screen, if any, and the saved drafts it stands for. */
  const inlineCompose = composes.find((item) => hostOf(item, shownSlotId) === "inline");
  const inlineDraftIds = useMemo(
    () => {
      const id = inlineCompose?.seed.draftId ?? inlineCompose?.draftId;
      return new Set(id ? [id] : []);
    },
    [inlineCompose?.seed.draftId, inlineCompose?.draftId],
  );
  const popOutCompose = useCallback((id: number) => setComposes((previous) => popOut(previous, id)), []);

  const closeCompose = useCallback((id: number) => {
    setComposes((previous) => previous.filter((item) => item.id !== id));
  }, []);
  const scheduled = useScheduledMail();
  const scopedScheduled = scheduled.filter((item) => scope === "all" || item.accountId === scope);
  const [itemMenu, setItemMenu] = useState<ItemMenuState | null>(null);
  /** The menu of a sender or domain in the Sender view's panel, opened by a right-click on its row. */
  const [senderMenu, setSenderMenu] = useState<{ x: number; y: number; target: SenderTarget } | null>(null);
  // The card that asks before a conversation chosen in the menu is deleted for good.
  const [deleteConfirm, setDeleteConfirm] = useState<{ x: number; y: number; thread: Thread } | null>(null);
  /** The card asking before an unsubscribe started from a row or its menu, anchored at the point it was asked from. */
  const [unsubscribeAsk, setUnsubscribeAsk] = useState<{ x: number; y: number; threads: Thread[] } | null>(null);
  /** Block, Mute or Priority on several senders or domains from a context menu: asks which first (see `TargetsDialog`). */
  const [targetsAskState, setTargetsAsk] = useState<TargetsAsk | null>(null);
  // Learn who the user writes to as soon as accounts are known, so the composer can suggest at once.
  useEffect(() => {
    if (accountsLoaded && accounts.length > 0) void refreshContacts();
  }, [accountsLoaded, accounts.length]);

  const clearListState = useCallback(() => {
    setOpenThreadId(null);
    setOpenGroupKind(null);
    setChecked(new Set());
    anchorKey.current = null;
    setSenderPanelFocus(false);
    setQuery("");
    setSearchOpen(false);
  }, [setQuery]);

  const extensions = useExtensionTabs((next) => {
    setScreen(next);
    setDrill(null);
    clearListState();
  });

  const openDashboard = useCallback(() => {
    setScreen("dashboard");
    setDrill(null);
    clearListState();
  }, [clearListState]);

  const navigateFolder = useCallback(
    (next: MailFolder) => {
      setScreen("mail");
      setDrill(null);
      setOpenThreadId(null);
      setFolder(next);
    },
    [setFolder],
  );

  const openDrill = useCallback(
    (selection: DashboardSelection) => {
      setDrill(selection);
      setDrillShown(SHOWN_FOLDERS);
      clearListState();
    },
    [clearListState],
  );

  /** Back from a Dashboard list to the charts. */
  const closeDrill = useCallback(() => {
    setDrill(null);
    clearListState();
  }, [clearListState]);

  const [pinnedCollapsed, setPinnedCollapsed] = useState(readPinnedCollapsed);
  const [minimizedExpanded, setMinimizedExpanded] = useState(readMinimizedExpanded);
  const [snoozedExpanded, setSnoozedExpanded] = useState(readSnoozedExpanded);
  const [collapsedDates, setCollapsedDates] = useState(readCollapsedDates);
  const isMac = useIsMac();
  const shortcuts = useShortcuts();
  const mentionState = useMention();
  /** The settings dialog: open or not, the page it opens on, and whether Accounts opens on the add picker. */
  const [settingsDialog, setSettingsDialog] = useState<{ open: boolean; tab: SettingsTab; adding: boolean }>({
    open: false,
    tab: "appearance",
    adding: false,
  });
  /** The first-run setup guide. While it is up, the keys belong to it, as they do for Settings. */
  const onboarding = useOnboarding(accountsLoaded, accounts.length);
  const onboardingOpen = onboarding.open;
  /** Offered when the setup guide is finished or skipped. */
  const defaultMailOffer = useDefaultMailOffer();
  // A request from the CLI waiting on screen is a dialog too: Enter on its buttons must not also open mail behind it.
  const cliDialogOpen = useCliDialogOpen();
  const dialogOpen = settingsDialog.open || onboardingOpen || defaultMailOffer.open || cliDialogOpen;
  useHistoryNotice(accounts, accountsLoaded, dialogOpen);

  // Section boundaries (Today / Yesterday / This Week) are recomputed whenever the data or the day changes.
  const today = new Date().toDateString();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const now = useMemo(() => new Date(), [threads, today]);

  // Categories collapse into group rows on the Inbox only; other folders list by date.
  const focused = activeView === "category" && (inDrill || folder === "inbox");

  // The group stays open while the unread filter hides all its mail (it then shows the empty state);
  // it only closes once it has no mail at all.
  const groupFor = useCallback((kind: GroupKind | null) => {
    if (kind === PRIORITY_GROUP) {
      // The priority list is not a category: it works from every view tab and holds the conversations
      // of marked senders and domains too. It opens with the unread filter on (see `priorityOpen`).
      const isPriority = (thread: Thread) => isPriorityThread(priority, thread);
      if (folder !== "inbox" || onDashboard || !allThreads.some(isPriority)) return null;
      return { def: PRIORITY_GROUP_DEF, threads: threads.filter(isPriority) };
    }
    if (!focused || kind === null) return null;
    const def = groupDefs(categories).find((candidate) => candidate.kind === kind);
    if (!def || threadsInGroup(inDrill ? drillThreads : allThreads, kind).length === 0) return null;
    return { def, threads: threadsInGroup(threads, kind) };
  }, [focused, categories, allThreads, drillThreads, inDrill, threads, priority, folder, onDashboard]);
  const openGroup = useMemo(() => groupFor(openGroupKind), [groupFor, openGroupKind]);

  const senderView = activeView === "sender";
  const senders = useMemo(() => (senderView ? buildSenders(threads) : []), [senderView, threads]);
  const activeSender =
    senderView
      ? (senders.find((sender) => sender.key === senderKey) ?? senders[0] ?? null)
      : null;
  const activeDomain = senderView ? senderDomain : null;
  const activeSenderKey = activeDomain ? null : (activeSender?.key ?? null);

  /** The conversations the list on screen is made of. */
  const listThreads = useMemo(() => {
    if (openGroup) return openGroup.threads;
    if (!senderView) return threads;
    if (activeDomain) return threadsFromDomain(threads, activeDomain);
    return activeSenderKey ? threadsFromSender(threads, activeSenderKey) : [];
  }, [openGroup, senderView, threads, activeDomain, activeSenderKey]);

  const appearance = useAppearance();
  const categoryLayout = effectiveCategoryLayout(appearance);
  const { minimized, setCategoryMinimized } = useMinimizedCategories();
  /** With text in the search box, minimized categories are listed in their usual places; the saved choice is kept. */
  const searching = query.trim() !== "";
  /** The Dashboard's lists are made from its own mail, which is not paged. */
  const olderSince = inDrill ? undefined : older.since;
  /** More of the list to read from this computer, for the list on screen. */
  const olderList =
    olderSince === undefined
      ? undefined
      : {
          loading: older.loading,
          onLoad: older.loadMore,
          // Only the plain list fills the window by itself; a filtered one is short for good.
          fill: !searching && !unreadOnly && !activeSender && !activeDomain && !openGroup && !senderView,
        };
  /** With words in the box and a long list of results, the likeliest few are put on top of the dated list. */
  const searchWords = useMemo(() => parseSearch(query).words, [query]);
  const best = useMemo(
    () =>
      searchWords.length > 0 && !openGroup && !senderView && !inDrill && folder !== "drafts" && listThreads.length > TOP_RESULTS_ABOVE
        ? topThreads(listThreads, searchWords, TOP_RESULTS, { isPriority: (thread) => isPriorityThread(priority, thread) })
        : NO_THREADS,
    [searchWords, openGroup, senderView, inDrill, folder, listThreads, priority],
  );
  const { items: mailItems, dockGroups } = useMemo(() => {
    // One that came back and was looked at is listed where its reminder is, in every list of the Inbox.
    const dateOf = snoozeLayout ? (thread: Thread) => listedAt(thread, snoozes.get(thread.id)) : undefined;
    const top = new Set(best.map((thread) => thread.id));
    const others = (list: Thread[]) => (top.size === 0 ? list : list.filter((thread) => !top.has(thread.id)));
    const withTop = (rest: ListItem[]): ListItem[] =>
      best.length === 0
        ? rest
        : [
            { type: "section", key: "section:top", label: "Top results" },
            ...best.map((thread): ListItem => ({ type: "thread", key: thread.id, thread })),
            // The category rows carry no heading of their own.
            ...(rest[0]?.type === "section" ? [] : [{ type: "section", key: "section:rest", label: "All results" } as const]),
            ...rest,
          ];
    if (!focused || openGroup) {
      // Drafts keep their pinned ones at the top, under a heading, as the Inbox does.
      const pinnedSection = folder === "drafts" && !inDrill ? { collapsed: pinnedCollapsed } : undefined;
      return { items: withTop(buildFlatList(others(listThreads), now, { pinnedSection, collapsedSections: collapsedDates, since: olderSince, dateOf })), dockGroups: [] };
    }
    const all = buildFocusedList(others(threads), { now, categories, pinnedCollapsed, collapsedSections: collapsedDates, since: olderSince, dateOf });
    // Minimized categories leave the category rows (and their place in the keyboard navigation).
    const isDocked = (item: ListItem): item is GroupListItem => item.type === "group" && !searching && minimized.has(item.kind);
    const rest: ListItem[] = all.filter((item) => !isDocked(item));
    const docked = all.filter(isDocked);
    // Cards keep their dock at the list's right edge. Rows get a foldable "Minimized" heading right
    // after the category rows: folded it shows the categories as icons, unfolded as slim rows.
    if (categoryLayout === "vertical" || docked.length === 0) return { items: withTop(rest), dockGroups: docked };
    const at = rest.findIndex((item) => item.type !== "group");
    const heading: ListItem = {
      type: "section",
      key: MINIMIZED_SECTION,
      label: "Minimized",
      collapsible: { collapsed: !minimizedExpanded, count: docked.length },
      docked,
    };
    const slim = minimizedExpanded ? docked.map((group): ListItem => ({ ...group, slim: true })) : [];
    rest.splice(at < 0 ? rest.length : at, 0, heading, ...slim);
    return { items: withTop(rest), dockGroups: docked };
  }, [best, focused, openGroup, folder, inDrill, threads, listThreads, now, categories, pinnedCollapsed, collapsedDates, searching, minimized, categoryLayout, minimizedExpanded, olderSince, snoozeLayout, snoozes]);
  // Not inside a category, whose list is only its own. The Sender view shows one sender's mail, so there only the reminders.
  const items = useMemo(
    () =>
      snoozeLayout && !openGroup
        ? withSnoozeSections(mailItems, { back: snoozeLayout.back, waiting: senderView ? NO_THREADS : snoozeLayout.waiting }, snoozes, snoozedExpanded)
        : mailItems,
    [mailItems, openGroup, senderView, snoozeLayout, snoozes, snoozedExpanded],
  );
  /** Rows to show although the list has no mail of its own. */
  const hasSnoozed = items.length > 0 && snoozeLayout !== null && snoozeLayout.back.length + snoozeLayout.waiting.length > 0;
  const navigable = useMemo(() => items.filter((item) => item.type !== "section"), [items]);
  /**
   * Split view: the selected conversation is read beside the list instead of replacing it. The Drafts
   * tab always has it, whatever the setting says, so a draft looks the same everywhere (the
   * conversation it answers, ending with the draft) and the setting only changes the other folders.
   */
  const split =
    (appearance.splitView || (folder === "drafts" && !inDrill)) &&
    !onExtension && !(onDashboard && !drill) &&
    !(accountsLoaded && accounts.length === 0);
  const threadFor = useCallback(
    // Looked up unfiltered: reading a conversation must not make it vanish from under the reader.
    (id: string | null) =>
      id
        ? // A conversation the server no longer has stays as it was while it is open, to say what happened.
          ((held?.gone && held.thread.id === id ? held.thread : undefined) ??
          (inDrill ? drillThreads : allThreads).find((thread) => thread.id === id) ??
          // A snoozed one can be from Sent, from a folder that is not shown, or older than what was read.
          (inDrill || folder !== "inbox" ? undefined : snoozedMail.find((thread) => thread.id === id)) ??
          // A draft written here is not in the server's list: it is found among the Drafts rows.
          localDraftThreads.find((thread) => thread.id === id) ??
          (held?.thread.id === id ? held.thread : undefined))
        : undefined,
    [inDrill, drillThreads, allThreads, folder, snoozedMail, localDraftThreads, held],
  );
  const openThread = useMemo(() => threadFor(openThreadId), [threadFor, openThreadId]);
  useEffect(() => {
    if (held && held.thread.id !== openThreadId) setHeld(null);
  }, [held, openThreadId]);
  // A folder list loads only its own folder, so the rest of a conversation (the user's replies in
  // Sent, what they received in the Inbox or Archive) is added when a conversation opens.
  /** The draft written here that the split view's pane shows, if that is what is open. */
  const paneDraftId = openThread && isLocalDraftThread(openThread) ? draftIdOf(openThread.latest.id) : null;
  const paneDraft = paneDraftId ? savedDrafts.find((draft) => draft.id === paneDraftId) : undefined;
  // Bumped when conversations are merged or split, so the open conversation is read again with the new thread ids.
  const [linksVersion, setLinksVersion] = useState(0);
  const conversationMail = useConversationMail(openThread !== undefined && (folder !== "drafts" || paneDraft !== undefined), linksVersion);
  const storedConversation = useStoredConversation(openThread && !isLocalDraftThread(openThread) ? openThread.latest.id : undefined, linksVersion);
  /**
   * The open conversation with all its messages; actions still use `openThread` itself. A draft
   * written here is shown as the conversation it answers, ending with the draft, as in the email view.
   */
  const viewedThread = useMemo(() => {
    if (!openThread) return undefined;
    // The stored mail and the search bring the rest of an old conversation, which the recent lists no longer hold.
    if (!paneDraft) return withRelatedMessages(openThread, [...conversationMail, ...related, ...storedConversation]);
    const original = paneDraft.inReplyTo ? conversationMail.find((message) => message.id === paneDraft.inReplyTo?.nativeId) : undefined;
    const conversation = original ? groupThreads([original])[0] : undefined;
    if (!conversation) return openThread;
    // The toolbar acts on the draft (pin, delete), so the pin is the draft's and reading it marks nothing.
    return { ...withRelatedMessages(conversation, conversationMail), pinned: openThread.pinned, unread: false };
  }, [openThread, paneDraft, conversationMail, related, storedConversation]);

  // The conversation on screen (the one whose slot is registered): a floating reply to one of its messages can move into it.
  const shownMessageIds = useMemo(
    () => (inlineSlot ? (viewedThread ?? openThread)?.messages.map((message) => message.id) ?? [] : []),
    [inlineSlot, viewedThread, openThread],
  );

  // Keep a valid keyboard selection as the list changes underneath it.
  useEffect(() => {
    if (!navigable.some((item) => item.key === selectedKey)) {
      setSelectedKey(navigable[0]?.key ?? null);
    }
  }, [navigable, selectedKey]);

  // Leaving a folder resets transient list state; a trashed open thread closes itself.
  useEffect(() => {
    setOpenThreadId(null);
    setOpenGroupKind(null);
    setChecked(new Set());
    anchorKey.current = null;
  }, [folder, scope]);

  // A group that emptied out (all trashed) or is gone hands the screen back to the folder's list.
  useEffect(() => {
    if (openGroupKind !== null && !openGroup) setOpenGroupKind(null);
  }, [openGroupKind, openGroup]);

  // The priority list opens with the unread filter on (turn it off in the toolbar to see read mail too).
  // The filter goes back to what it was when the list closes, unless the user changed it meanwhile.
  const priorityOpen = openGroupKind === PRIORITY_GROUP;
  useEffect(() => {
    if (priorityOpen && !priorityFilter.current) {
      priorityFilter.current = { prev: unreadOnly, touched: false };
      setUnreadOnlyState(true);
    } else if (!priorityOpen && priorityFilter.current) {
      const { prev, touched } = priorityFilter.current;
      priorityFilter.current = null;
      if (!touched) setUnreadOnlyState(prev);
    }
    // Only opening and closing matter; the filter's own changes are tracked through `touched`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [priorityOpen]);

  useEffect(() => {
    if (openThreadId && !openThread) setOpenThreadId(null);
  }, [openThreadId, openThread]);

  // Conversations that left the list (archived, trashed, refreshed away) leave the selection too.
  useEffect(() => {
    setChecked((previous) => {
      if (previous.size === 0) return previous;
      const present = new Set<string>();
      for (const item of navigable) if (item.type === "thread") present.add(item.thread.id);
      const kept = [...previous].filter((id) => present.has(id));
      return kept.length === previous.size ? previous : new Set(kept);
    });
  }, [navigable]);

  const selectedItem = navigable.find((item) => item.key === selectedKey);
  /** The conversation that replaces the list, full screen; in the split view it sits beside it instead. */
  const fullOpen = openThread !== undefined && (!split || readFull);
  // The full screen reading ends with the conversation, and with the split view.
  useEffect(() => {
    if (readFull && (!split || !openThread)) setReadFull(false);
  }, [readFull, split, openThread]);
  /**
   * Back from a conversation read full screen: the list returns, and the conversation leaves the
   * split view's pane too (`keepPane`: the pane already moved on to a neighbor, after deleting it).
   */
  const leaveFull = useCallback(
    (keepPane = false) => {
      setReadFull(false);
      if (!keepPane) setOpenThreadId(null);
    },
    [],
  );
  /** The conversation beside the list (split view), if one is shown. */
  const paneThread = split ? openThread : undefined;
  /** Several conversations are selected: the pane shows how many instead of one of them. */
  const paneSelection = split && checked.size > 0;
  /** The senders panel has the keyboard: only in the Sender view with its list on screen. */
  const senderPanelFocused = !onExtension && senderPanelFocus && senderView && !fullOpen && !(onDashboard && !drill);

  /** Shows a conversation (or nothing) beside the list. Arrowing waits a beat so a run of presses loads one. */
  /** The list's width while it is being resized; it is saved once the drag ends. */
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const paneTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showInPane = useCallback((threadId: string | null, delayed = false) => {
    clearTimeout(paneTimer.current);
    if (delayed && threadId !== null) paneTimer.current = setTimeout(() => setOpenThreadId(threadId), 150);
    else setOpenThreadId(threadId);
  }, []);
  useEffect(() => () => clearTimeout(paneTimer.current), []);

  // A clicked notification opens the conversation it was about: leave whatever is on screen for
  // that folder, then open the conversation as soon as the list holds it (a new message may still be loading).
  const [pendingOpen, setPendingOpen] = useState<OpenConversationRequest | null>(null);
  /** A conversation a sidebar tab opened (`thread` once it is on screen): Back returns to that tab. */
  const [fromTab, setFromTab] = useState<{ tab: string; thread: string | null } | null>(null);
  const openRequested = useCallback(
    (request: OpenConversationRequest) => {
      setScreen("mail");
      setDrill(null);
      setOpenGroupKind(null);
      setChecked(new Set());
      setQuery("");
      setSearchOpen(false);
      setScope("all");
      setFolder(request.folder);
      setOpenThreadId(null);
      setPendingOpen(request);
      setFromTab(request.tab ? { tab: request.tab, thread: null } : null);
      void refresh(true);
    },
    [refresh, setFolder, setQuery, setScope],
  );
  useEffect(() => api.mail.onOpenConversation(openRequested), [openRequested]);
  /** From Drafts: goes to the thread the open draft belongs to. Undefined for a draft on its own. */
  const openDraftThread = useMemo(() => {
    if (folder !== "drafts" || inDrill || !viewedThread) return undefined;
    const shown = threadBehindDraft(viewedThread.messages);
    if (shown) return () => openRequested(conversationRequest(shown));
    // An old conversation is not shown with its draft (the recent lists no longer hold it): the stored mail has it.
    const repliedTo = paneDraft?.inReplyTo?.nativeId;
    if (!repliedTo) return undefined;
    return () => {
      api.mail
        .conversation(repliedTo)
        .then((messages) => {
          const original = messages.find((message) => message.id === repliedTo);
          if (original) openRequested(conversationRequest(original));
          else toast("The conversation this replies to is no longer on this computer.");
        })
        // expected: recorded by the main process (the IPC wrapper), nothing was opened.
        .catch(() => undefined);
    };
  }, [folder, inDrill, viewedThread, paneDraft, openRequested]);
  // The CLI's temporary list (`minimail view`) is a search over the conversations it named: leave what is on screen
  // and search them, in every account and in the folders the search box covers.
  useEffect(
    () =>
      api.mail.onOpenView(({ name, conversations }) => {
        pageViews.set(name, conversations);
        setScreen("mail");
        setDrill(null);
        setOpenGroupKind(null);
        setChecked(new Set());
        setSearchOpen(true);
        setScope("all");
        setFolder("inbox");
        setOpenThreadId(null);
        setQuery(filterText("view", name, true));
      }),
    [setFolder, setQuery, setScope],
  );
  // New mail while the window is in front, for an account that asked for a toast instead of a system notification.
  useEffect(
    () =>
      api.notifications.onToast(({ title, body, open, code }) => {
        if (code) {
          toast(title, {
            className: "mail-toast mail-toast-code",
            description: body || undefined,
            action: {
              label: `Copy ${code}`,
              onClick: () => {
                navigator.clipboard.writeText(code).then(
                  () => toast.success("Code copied"),
                  () => toast.error("Could not copy the code."),
                );
              },
            },
            ...(open ? { cancel: { label: "Open", onClick: () => openRequested(open) } } : {}),
          });
          return;
        }
        toast(title, {
          className: "mail-toast",
          description: body || undefined,
          ...(open ? { action: { label: "Open", onClick: () => openRequested(open) } } : {}),
        });
      }),
    [openRequested],
  );
  useEffect(() => {
    if (!pendingOpen) return;
    const id = `${pendingOpen.accountId}:${pendingOpen.threadId}`;
    const listed = allThreads.some((thread) => thread.id === id) || (folder === "inbox" && snoozedMail.some((thread) => thread.id === id));
    if (folder === pendingOpen.folder && !inDrill && listed) {
      const row = navigable.find((item) => item.type === "thread" && item.thread.id === id);
      if (row) setSelectedKey(row.key);
      showInPane(id);
      // A tab's mail is read full screen, so there is a Back that leads to the tab.
      if (pendingOpen.tab) {
        setFromTab({ tab: pendingOpen.tab, thread: id });
        setReadFull(true);
      }
      setPendingOpen(null);
      return;
    }
    // An old message is in no folder list (they hold only the newest mail): read its conversation from the
    // stored mail and show it as it is, the way a search result is. A list that later holds it takes over.
    let cancelled = false;
    const { messageId } = pendingOpen;
    if (messageId && folder === pendingOpen.folder && !inDrill) {
      api.mail
        .conversation(messageId)
        .then((messages) => {
          if (cancelled) return;
          const thread = groupThreads(messages).find((candidate) => candidate.messages.some((message) => message.id === messageId));
          if (!thread) return;
          setHeld({ thread, folder: pendingOpen.folder });
          showInPane(thread.id);
          if (pendingOpen.tab) {
            setFromTab({ tab: pendingOpen.tab, thread: thread.id });
            setReadFull(true);
          }
          setPendingOpen(null);
        })
        // expected: recorded by the main process; the request then waits for the list like a notification's.
        .catch(() => undefined);
    }
    // The conversation may be gone (moved or deleted since the notification): stop waiting for it.
    const giveUp = setTimeout(() => setPendingOpen(null), 15_000);
    return () => {
      cancelled = true;
      clearTimeout(giveUp);
    };
  }, [pendingOpen, folder, inDrill, allThreads, snoozedMail, navigable, showInPane]);
  // Once the conversation on screen is another one (or none), Back is the list's again.
  useEffect(() => {
    if (fromTab?.thread && openThreadId !== fromTab.thread) setFromTab(null);
  }, [fromTab, openThreadId]);
  // The move-into-the-conversation key of a floating reply: from wherever the person is. When the conversation it
  // replies to is on screen the composer moves in at once; otherwise the conversation is opened first (like a clicked
  // notification, or from the stored mail when the lists no longer hold it) and the composer moves in when it shows.
  const [pendingPopIn, setPendingPopIn] = useState<{ id: number; messageId: string } | null>(null);
  const composesRef = useRef(composes);
  composesRef.current = composes;
  const shownMessageIdsRef = useRef<readonly string[]>([]);
  shownMessageIdsRef.current = shownMessageIds;
  const popInCompose = useCallback(
    (id: number) => {
      const repliedTo = composesRef.current.find((item) => item.id === id)?.seed.inReplyTo?.nativeId;
      if (!repliedTo) return;
      const slot = inlineSlotRef.current?.id;
      if (slot !== undefined && repliesIn(repliedTo, shownMessageIdsRef.current)) {
        setComposes((previous) => popIn(previous, id, slot));
        return;
      }
      api.mail
        .conversation(repliedTo)
        .then((messages) => {
          const original = messages.find((message) => message.id === repliedTo);
          if (!original) {
            toast("The conversation this replies to is no longer on this computer.");
            return;
          }
          openRequested(conversationRequest(original));
          setPendingPopIn({ id, messageId: repliedTo });
        })
        // expected: recorded by the main process (the IPC wrapper), nothing was opened.
        .catch(() => undefined);
    },
    [openRequested],
  );
  useEffect(() => {
    if (!pendingPopIn) return;
    if (inlineSlot && repliesIn(pendingPopIn.messageId, shownMessageIds)) {
      const slot = inlineSlot.id;
      setComposes((previous) => popIn(previous, pendingPopIn.id, slot));
      setPendingPopIn(null);
      return;
    }
    // The conversation may be gone, or the person went elsewhere meanwhile: stop waiting for it.
    const giveUp = setTimeout(() => setPendingPopIn(null), 15_000);
    return () => clearTimeout(giveUp);
  }, [pendingPopIn, inlineSlot, shownMessageIds]);
  const selectedThread = selectedItem?.type === "thread" ? selectedItem.thread : undefined;
  /** Snoozing takes a row out of the list on screen: in the Inbox list, not in a search, in Sent or in a Dashboard list. */
  const snoozesLeave = !inDrill && folder === "inbox" && query.trim() === "";
  // A reminder counts as looked at when the person leaves its conversation, so the row does not move while they read.
  const readingId = openThreadId && !paneSelection && !onExtension ? openThreadId : null;
  const wasReading = useRef<string | null>(null);
  useEffect(() => {
    const left = wasReading.current;
    wasReading.current = readingId;
    if (left && left !== readingId) markSnoozeSeen(left);
  }, [readingId]);

  /** Moves the selection to the nearest row that is not part of `thread`, before it disappears. */
  const selectNeighbor = useCallback(
    (thread: Thread, keepPane = false) => {
      const index = navigable.findIndex(
        (item) => item.type === "thread" && item.thread.id === thread.id,
      );
      if (index < 0) return;
      const isOther = (item: ListItem | undefined) =>
        item !== undefined && !(item.type === "thread" && item.thread.id === thread.id);
      const next = [navigable[index + 1], navigable[index - 1]].find(isOther);
      if (!next) return;
      setSelectedKey(next.key);
      // The conversation being read leaves with its row: the pane moves on to the neighbor.
      if (split && !keepPane && openThreadId === thread.id) showInPane(paneIdFor(next));
    },
    [navigable, split, openThreadId, showInPane],
  );

  /** Opening found that the server no longer has these messages: they leave the list, the reader says why. */
  const forgetGone = useCallback(
    (thread: Thread, ids: string[]) => {
      setHeld({ thread, folder: threadFolder(thread), gone: true });
      forget(ids);
    },
    [forget, threadFolder],
  );

  const actOnThread = useCallback(
    (action: MailAction, thread: Thread) => {
      // A move to a folder the list shows only changes the row's folder mark: it stays put.
      const destination = MOVE_DESTINATION[action];
      const staysListed = inDrill
        ? destination !== undefined
        : folder === "inbox" && destination !== undefined && shownFolders.includes(destination as ShownFolder);
      const stays = inDrill ? staysListed && drillShown.includes(destination as ShownFolder) : staysListed;
      const ids =
        listFolder === "inbox" ? idsForAction(action, thread) : thread.messages.map((message) => message.id);
      if (ids.length === 0) return;
      // The conversation being read stays open, filed under its new folder; only deleting it forever ends it.
      const keepOpen = openThreadId === thread.id && removesFromView(action, listFolder) && action !== "deleteForever";
      if (keepOpen) {
        const to = MOVE_DESTINATION[action];
        setHeld({
          thread: {
            ...thread,
            messages: thread.messages.map((message) => ({
              ...message,
              ...(to ? { folder: to } : {}),
              ...(action === "unpin" ? { pinned: false } : {}),
            })),
          },
          folder: to ?? threadFolder(thread),
        });
      }
      if (removesFromView(action, listFolder) && !stays) selectNeighbor(thread, keepOpen);
      act(action, ids, thread.messages);
    },
    [act, drillShown, folder, inDrill, listFolder, openThreadId, selectNeighbor, shownFolders, threadFolder],
  );

  const actOnChecked = useCallback(
    (action: MailAction) => {
      const targets = selectable.filter((thread) => checked.has(thread.id));
      const ids = targets.flatMap((thread) =>
        listFolder === "inbox" ? idsForAction(action, thread) : thread.messages.map((message) => message.id),
      );
      act(action, ids, targets.flatMap((thread) => thread.messages));
      setChecked(new Set());
    },
    [act, checked, listFolder, selectable],
  );

  const blocklist = useBlockList();
  const ownAddresses = useMemo(() => accounts.map((account) => account.email), [accounts]);
  useEffect(() => publishOwnAddresses(ownAddresses), [ownAddresses]);

  /**
   * Blocks (or, when all of them already are, unblocks) the sender or domain of these conversations.
   * Blocking sends the conversations on screen to the Trash at once; mail that arrives later or sits
   * in other lists is swept there by the effect below.
   */
  const blockThreads = useCallback(
    (kind: BlockKind, targets: readonly Thread[], only?: readonly string[]) => {
      const { senders, domains } = blockTargets(targets, ownAddresses);
      // `only` names the people picked from a conversation's menu; without it, the newest senders.
      const values = only ?? (kind === "senders" ? senders : domains);
      if (values.length === 0) return;
      const unblock = values.every((value) => isBlockedEntry(blocklist, kind, value));
      setBlockedClearingPriority(kind, values, !unblock);
      const what = values.length === 1 ? (kind === "domains" ? `@${values[0]}` : values[0]) : `${values.length} ${kind}`;
      const title = `${unblock ? "Unblocked" : "Blocked"} ${countedTargets(kind, values.length)}`;
      const ref = newUndoRef("block");
      recordAction("mail", title, "", { context: values.join(", "), ref });
      const entry = { ref, label: title, context: values.join(", "), run: () => setBlockedClearingPriority(kind, values, unblock) };
      if (unblock) {
        toast(`Unblocked ${what}`);
        undoStack.push(entry);
        return;
      }
      toast(`Blocked ${what}`, {
        description: "Their mail goes to the Trash.",
        action: { label: "Unblock", onClick: () => setBlockedClearingPriority(kind, values, false) },
      });
      const wanted = new Set(values.map((value) => value.trim().toLowerCase()));
      const fromBlocked = (thread: Thread) =>
        thread.messages.some((message) => wanted.has(kind === "senders" ? message.from.email.trim().toLowerCase() : domainOf(message.from.email)));
      // Only the conversations of the ones blocked: a sender left unticked in the dialog keeps its mail.
      const moving = targets.filter((thread) => threadFolder(thread) !== "trash" && fromBlocked(thread));
      // One ⌘Z takes back the block and the move to the Trash it caused (unblocking first, or the sweep would undo the restore).
      undoStack.group(entry, () => {
        if (moving.length === 1) actOnThread("trash", moving[0]!);
        else if (moving.length > 1) {
          act("trash", moving.flatMap((thread) => thread.messages.map((message) => message.id)), moving.flatMap((thread) => thread.messages));
          setChecked(new Set());
        }
      });
    },
    [act, actOnThread, blocklist, ownAddresses, threadFolder],
  );

  const { settings: notifySettings, update: updateNotify } = useNotificationSettings();

  /**
   * Merging or splitting changes which thread id the main process gives the rows, so the stored mail held here
   * (older rows, the Dashboard's copy) is read again and the lists refresh.
   */
  const linkDeps = useMemo<LinkDeps>(
    () => ({
      notifySettings: () => notifySettings,
      updateNotify,
      changed: () => {
        setLinksVersion((version) => version + 1);
        rereadList();
        rereadDashboard();
        void refresh(true);
      },
    }),
    [notifySettings, updateNotify, rereadList, rereadDashboard, refresh],
  );

  // The CLI acts through this page, so what an agent does has an Undo and a Log row like a click.
  useCliPage({
    perform: mailboxPerform,
    settle: (batch, timeoutMs) => actions.whenSettled(batch, timeoutMs),
    assignCategory,
    saveCategories: async (categories, options) => setCategoryState(await api.categories.save(categories, options)),
    notifySettings: () => notifySettings,
    updateNotify: (change) => updateNotify(change, true),
    applyAiRequest: (patch) => api.aiRequest.apply(patch),
    links: linkDeps,
    ask: askPerson,
    withdraw: takeBackRequest,
    unsubscribe: (rows) => unsubscribeForCli(rows, unsubscribedLists, { unsubscribe: api.mail.unsubscribe, remember: recordUnsubscribed }),
    accounts: () => accounts,
    signedBody,
    draftText,
    attachmentContent: api.mail.attachmentContent,
    drafts: {
      list: api.drafts.list,
      save: saveDraft,
      restore: restoreDraft,
      remove: removeDraft,
      trashServer: async (id) => {
        const [result] = await api.mail.act("trash", [id]);
        if (result?.status !== "applied") throw new Error(result?.error ?? "The server did not confirm the change.");
      },
      newId: newDraftId,
    },
  });

  /**
   * Mutes (or, when all of them already are, unmutes) these conversations, or their sender or domain.
   * Only notifications stop: the mail is filed where it always was.
   */
  const muteThreads = useCallback(
    (kind: MuteKind, targets: readonly Thread[], only?: readonly string[]) => {
      if (!notifySettings) return;
      const { senders, domains } = blockTargets(targets, ownAddresses);
      const values = only ?? (kind === "threads" ? targets.map((thread) => thread.id) : kind === "senders" ? senders : domains);
      if (values.length === 0) return;
      const accountIds = [...new Set(targets.map((thread) => thread.accountId))];
      const isMuted = mutedCheck(notifySettings, accountIds);
      const unmute = values.every((value) => isMuted(kind, value));
      void updateNotify((current) => withMute(current, accountIds, kind, values, !unmute));
      const what =
        kind === "threads"
          ? values.length === 1 ? "this conversation" : `${values.length} conversations`
          : values.length === 1 ? (kind === "domains" ? `@${values[0]}` : values[0]) : `${values.length} ${kind}`;
      const title = `${unmute ? "Unmuted" : "Muted"} ${countedTargets(kind, values.length)}`;
      const ref = newUndoRef("mute");
      recordAction("notifications", title, "", { context: values.join(", "), ref });
      undoStack.push({
        ref,
        label: title,
        context: values.join(", "),
        run: () => void updateNotify((current) => withMute(current, accountIds, kind, values, unmute)),
      });
      if (unmute) {
        toast(`Unmuted ${what}`);
        return;
      }
      toast(`Muted ${what}`, {
        description: kind === "threads" ? "You won't be notified about its new messages." : "You won't be notified about their new mail.",
        action: { label: "Unmute", onClick: () => void updateNotify((current) => withMute(current, accountIds, kind, values, false)) },
      });
    },
    [notifySettings, ownAddresses, updateNotify],
  );

  /** Shows these conversations as one (see `mergeConversations`). */
  const mergeThreads = useCallback(
    async (targets: readonly Thread[]) => {
      if (!canMerge(targets)) return;
      if (targets.length > MAX_MERGE_AT_ONCE) {
        toast.error(`Merge at most ${MAX_MERGE_AT_ONCE} conversations at a time.`);
        return;
      }
      try {
        const outcome = await mergeConversations(targets, linkDeps);
        if (outcome.status === "nothing") toast("These conversations are already one");
        else toast(outcome.title, { action: { label: "Undo", onClick: () => undoStack.undo(outcome.ref) } });
      } catch (error) {
        toast.error(`Could not merge the conversations: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [linkDeps],
  );

  /** Takes merged conversations apart: all of each, or for one conversation only the ones named (see `splitConversations`). */
  const splitThreads = useCallback(
    async (targets: readonly Thread[], which?: string[]) => {
      try {
        const outcome = await splitConversations(targets, which, linkDeps);
        if (outcome.status === "done") toast(outcome.title, { action: { label: "Undo", onClick: () => undoStack.undo(outcome.ref) } });
      } catch (error) {
        toast.error(`Could not split the conversation: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [linkDeps],
  );

  /**
   * Unsubscribes from the lists behind these conversations: one request per sender. Conversations
   * whose mail offers no way to unsubscribe are left alone and counted in the answer.
   */
  /** The Retry button of an event in the Log, while the page can still retry it. */
  const retryEvent = useCallback((event: AppEvent) => actions.retryFor(event), [actions]);
  const unsubscribedLists = useUnsubscribed();
  const unsubscribeThreads = useCallback(
    async (targets: readonly Thread[]) => {
      const plan = planUnsubscribe(targets, unsubscribedLists);
      if (plan.entries.length === 0) {
        toast("Nothing to unsubscribe from", {
          description: plan.alreadyDone > 0 ? "You have already unsubscribed from these lists." : "These conversations have no unsubscribe option.",
        });
        return;
      }
      const toastId = toast.loading(plan.entries.length === 1 ? "Unsubscribing…" : `Unsubscribing from ${plan.entries.length} lists…`);
      let results: Awaited<ReturnType<typeof api.mail.unsubscribe>>;
      try {
        results = await api.mail.unsubscribe(plan.entries.map((entry) => entry.messageId));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        toast.error("Couldn't unsubscribe", { id: toastId, description: reason });
        // The request failed as a whole, which the main process recorded; only the Retry is kept here.
        actions.reportEvent("Could not unsubscribe", reason, () => void unsubscribeThreads(targets), { journal: false, area: "mail" });
        return;
      }
      const outcomes = plan.entries.map((entry) => ({
        entry,
        name: contactLabel(entry.sender),
        result: results.find((result) => result.id === entry.messageId),
      }));
      const done = outcomes.filter(({ result }) => result?.status === "done");
      const pages = outcomes.flatMap(({ result }) => (result?.status === "manual" ? [result.url] : []));
      const failed = outcomes.filter(({ result }) => !result || result.status === "failed");
      // A request the sender accepted is remembered, so the buttons for that list grey out.
      recordUnsubscribed(done.map(({ entry }) => entry.key));
      // Every failure is also kept in the Log, with the reason and a way to try again.
      for (const { entry, name, result } of failed) {
        actions.reportEvent(
          `Could not unsubscribe from ${name}`,
          result?.status === "failed" ? result.error : "The mail server did not answer.",
          () => void unsubscribeThreads(entry.threads),
          {
            // The main process recorded this failure (with the host and the reason); this keeps its Retry.
            journal: false,
            area: "unsubscribe",
            subject: entry.threads.flatMap((thread) => thread.messages).find((message) => message.id === entry.messageId)?.subject,
          },
        );
      }

      if (outcomes.length === 1) {
        const [only] = outcomes;
        if (pages.length === 1) {
          // A sender that only has a web page: the user finishes there.
          void api.system.openExternal(pages[0]!).catch(() => undefined); // expected: recorded by the main process
          toast.success(`Opened the unsubscribe page of ${only!.name}`, {
            id: toastId,
            description: `Finish unsubscribing there.${plan.skipped + plan.alreadyDone > 0 ? ` ${plan.skipped + plan.alreadyDone} skipped.` : ""}`,
          });
          return;
        }
        if (failed.length === 1) {
          const result = only!.result;
          toast.error(`Couldn't unsubscribe from ${only!.name}`, {
            id: toastId,
            description: result?.status === "failed" ? result.error : "No answer from the mail server.",
          });
          return;
        }
      }

      const archive = () => {
        const moving = done.flatMap(({ entry }) => entry.threads);
        act("archive", moving.flatMap((thread) => thread.messages.map((message) => message.id)), moving.flatMap((thread) => thread.messages));
      };
      const notes = [
        pages.length > 0 ? `${pages.length} only offer${pages.length === 1 ? "s" : ""} a web page` : "",
        failed.length > 0 ? `${failed.length} failed (see the Log)` : "",
        plan.alreadyDone > 0 ? `${plan.alreadyDone} already unsubscribed` : "",
        plan.skipped > 0 ? `${plan.skipped} had no unsubscribe option` : "",
      ].filter(Boolean);
      const title =
        done.length === 0
          ? "Nothing was sent"
          : done.length === 1
            ? `Unsubscribed from ${done[0]!.name}`
            : `Unsubscribed from ${done.length} lists`;
      (done.length > 0 ? toast.success : toast.warning)(title, {
        id: toastId,
        description: notes.length > 0 ? `${notes.join(", ")}.` : "Archive their mail too?",
        action:
          pages.length > 0
            ? {
                label: pages.length === 1 ? "Open page" : `Open ${Math.min(pages.length, 5)} pages`,
                // A handful at most: each page is a browser tab the user has to finish.
                onClick: () => pages.slice(0, 5).forEach((url) => void api.system.openExternal(url).catch(() => undefined /* expected: recorded by the main process */)),
              }
            : done.length > 0
              ? { label: "Archive", onClick: archive }
              : undefined,
      });
    },
    [act, actions, unsubscribedLists],
  );

  /** Searches the list for one person's address, leaving a conversation that is open full screen. */
  const searchFrom = useCallback(
    (contact: Contact) => {
      if (fullOpen) leaveFull();
      setQuery(contact.email);
      setSearchOpen(true);
    },
    [fullOpen, leaveFull, setQuery],
  );

  /** Blocked mail in the Inbox or Archive goes to the Trash, new arrivals included; each message is sent once. */
  const trashedForBlock = useRef(new Set<string>());
  useEffect(() => {
    if (isBlockListEmpty(blocklist)) return;
    const rows = mailToTrash(blocklist, allThreads.flatMap((thread) => thread.messages), ownAddresses).filter(
      (message) => !trashedForBlock.current.has(message.id),
    );
    if (rows.length === 0) return;
    for (const row of rows) trashedForBlock.current.add(row.id);
    actions.enqueue("trash", rows, false);
  }, [actions, allThreads, blocklist, ownAddresses]);

  const toggleGroupRead = useCallback(
    (kind: GroupKind, unread: boolean) => {
      // Only the messages that would change: a category holds hundreds of read ones that need no round trip.
      const changing = threadsInGroup(threads, kind)
        .flatMap((thread) => thread.messages)
        .filter((message) => message.unread === unread);
      if (changing.length === 0) return;
      void act(
        unread ? "markRead" : "markUnread",
        changing.map((message) => message.id),
        changing,
      );
    },
    [act, threads],
  );

  /**
   * Every unread message of the conversations on screen goes to read: the open category card, sender or
   * domain, a Dashboard card's list, or the whole folder when none is open (the toolbar's filters applied).
   */
  const unreadInList = useMemo(
    () => listThreads.flatMap((thread) => thread.messages).filter((message) => message.unread),
    [listThreads],
  );
  const markAllRead = useCallback(() => {
    if (unreadInList.length === 0) return;
    void act(
      "markRead",
      unreadInList.map((message) => message.id),
      unreadInList,
    );
  }, [act, unreadInList]);

  const toggleSection = useCallback((key: string) => {
    if (key === MINIMIZED_SECTION) {
      setMinimizedExpanded((previous) => {
        const next = !previous;
        try {
          window.localStorage.setItem(MINIMIZED_EXPANDED_KEY, next ? "1" : "0");
        } catch (error) {
          reportError("storage", "Could not remember the folded sections", error);
          // Storage is a convenience; the fold still works for this session.
        }
        return next;
      });
      return;
    }
    if (key === SNOOZED_SECTION) {
      setSnoozedExpanded((previous) => {
        const next = !previous;
        try {
          window.localStorage.setItem(SNOOZED_EXPANDED_KEY, next ? "1" : "0");
        } catch (error) {
          reportError("storage", "Could not remember the folded sections", error);
          // Storage is a convenience; the fold still works for this session.
        }
        return next;
      });
      return;
    }
    if (key !== PINNED_SECTION) {
      // Any other heading is a date section: fold or unfold it, and remember that.
      setCollapsedDates((previous) => {
        const next = new Set(previous);
        if (!next.delete(key)) next.add(key);
        try {
          window.localStorage.setItem(COLLAPSED_DATES_KEY, JSON.stringify([...next]));
        } catch (error) {
          reportError("storage", "Could not remember the folded sections", error);
          // Storage is a convenience; the fold still works for this session.
        }
        return next;
      });
      return;
    }
    setPinnedCollapsed((previous) => {
      const next = !previous;
      try {
        window.localStorage.setItem(PINNED_COLLAPSED_KEY, next ? "1" : "0");
      } catch (error) {
        reportError("storage", "Could not remember the folded sections", error);
        // Storage is a convenience; the fold still works for this session.
      }
      return next;
    });
  }, []);

  /** Set when a category was just entered: in the split view its first conversation opens beside the list. */
  const openFirstInPane = useRef(false);
  const showGroup = useCallback((kind: GroupKind) => {
    setOpenGroupKind(kind);
    setSenderPanelFocus(false);
    setChecked(new Set());
    openFirstInPane.current = true;
  }, []);

  /** Back from a group's list to the folder, with the group's row selected again. */
  const closeGroup = useCallback(() => {
    if (openGroupKind !== null) setSelectedKey(`group:${openGroupKind}`);
    setOpenGroupKind(null);
    // The conversation the category opened beside the list goes with it.
    setOpenThreadId(null);
    setChecked(new Set());
    openFirstInPane.current = false;
  }, [openGroupKind]);

  // The split view's pane shows something as soon as a category is entered: its first conversation.
  useEffect(() => {
    if (!openFirstInPane.current || openGroupKind === null) return;
    if (!split) {
      openFirstInPane.current = false;
      return;
    }
    // The priority list turns the unread filter on right after it opens; its first row is the one left then.
    if (openGroupKind === PRIORITY_GROUP && !unreadOnly) return;
    const first = navigable.find((item) => item.type === "thread");
    if (!first) return;
    openFirstInPane.current = false;
    setSelectedKey(first.key);
    anchorKey.current = first.key;
    showInPane(paneIdFor(first));
  }, [openGroupKind, split, unreadOnly, navigable, showInPane]);

  const changeView = useCallback((next: MailView) => {
    setView(next);
    savePrefs({ view: next });
    setOpenGroupKind(null);
    setChecked(new Set());
    setSenderPanelFocus(false);
  }, [savePrefs]);

  const pickSender = useCallback((key: string) => {
    setSenderKey(key);
    setSenderDomain(null);
    setOpenThreadId(null);
    setChecked(new Set());
    setSenderPanelFocus(true);
  }, []);

  const pickDomain = useCallback((domain: string | null) => {
    setSenderDomain(domain);
    setOpenThreadId(null);
    setChecked(new Set());
    setSenderPanelFocus(true);
  }, []);

  /** Up/down in the senders panel: the next or previous row (a domain, or a sender) is picked. */
  const moveSenderSelection = useCallback(
    (delta: number) => {
      const rows = senderNavRows.current;
      if (rows.length === 0) return;
      const index = rows.findIndex((row) =>
        senderDomain ? row.kind === "domain" && row.domain === senderDomain : row.kind === "sender" && row.key === activeSenderKey,
      );
      const row = rows[Math.min(rows.length - 1, Math.max(0, (index < 0 ? 0 : index) + delta))];
      if (row.kind === "domain") pickDomain(row.domain);
      else pickSender(row.key);
    },
    [senderDomain, activeSenderKey, pickDomain, pickSender],
  );

  /**
   * Left/right in the senders panel, like a tree: left folds the domain (from one of its senders it
   * goes up to the domain and folds it), right unfolds it; with nothing to fold or unfold, right
   * hands the keyboard to the mail list.
   */
  const stepSenderPanel = useCallback(
    (direction: "left" | "right") => {
      const panel = senderPanelRef.current;
      const rows = senderNavRows.current;
      const row = rows.find((candidate) =>
        senderDomain
          ? candidate.kind === "domain" && candidate.domain === senderDomain
          : candidate.kind === "sender" && candidate.key === activeSenderKey,
      );
      const setOpen = (domain: string, open: boolean) =>
        panel?.setOpenDomains((previous) => {
          const next = new Set(previous);
          if (open) next.add(domain);
          else next.delete(domain);
          return next;
        });
      if (direction === "left") {
        if (!panel?.byDomain || !row) return;
        if (row.kind === "domain" && row.open) setOpen(row.domain, false);
        else if (row.kind === "sender" && row.nested) {
          const parent = rows.find((candidate) => candidate.kind === "domain" && candidate.domain === row.domain);
          if (parent?.kind === "domain") {
            setOpen(parent.domain, false);
            pickDomain(parent.domain);
          }
        }
        return;
      }
      if (row?.kind === "domain" && !row.open) setOpen(row.domain, true);
      else setSenderPanelFocus(false);
    },
    [senderDomain, activeSenderKey, pickDomain],
  );

  /** Ids of the conversations between two rows of the list, both included. */
  const threadIdsBetween = useCallback(
    (fromKey: string, toKey: string): string[] => {
      const from = navigable.findIndex((item) => item.key === fromKey);
      const to = navigable.findIndex((item) => item.key === toKey);
      if (from < 0 || to < 0) return [];
      const [start, end] = from < to ? [from, to] : [to, from];
      const ids: string[] = [];
      for (const item of navigable.slice(start, end + 1)) {
        if (item.type === "thread") ids.push(item.thread.id);
      }
      return ids;
    },
    [navigable],
  );

  /** A range of one conversation is just the cursor: no multi-selection to show. */
  const checkRange = useCallback(
    (fromKey: string, toKey: string) => {
      const ids = threadIdsBetween(fromKey, toKey);
      setChecked(ids.length > 1 ? new Set(ids) : new Set());
    },
    [threadIdsBetween],
  );

  /** Click on a row: select it. Shift extends from the anchor, ⌘/Ctrl adds or removes it. */
  const selectRow = useCallback(
    (key: string, modifiers?: SelectModifiers) => {
      setSenderPanelFocus(false);
      const anchor = anchorKey.current ?? selectedKey;
      if (modifiers?.range && anchor) {
        checkRange(anchor, key);
      } else if (modifiers?.toggle) {
        const item = navigable.find((it) => it.key === key);
        if (item?.type === "thread") {
          const id = item.thread.id;
          const base = checked.size > 0 ? checked : new Set(selectedThread ? [selectedThread.id] : []);
          const next = new Set(base);
          if (next.has(id) && next.size > 1) {
            // Deselecting: the cursor can't stay on a row that is no longer selected, so it
            // moves to the nearest row that still is.
            next.delete(id);
            const clicked = navigable.findIndex((it) => it.key === key);
            let nearest: (typeof navigable)[number] | undefined;
            let distance = Infinity;
            navigable.forEach((it, index) => {
              if (it.type !== "thread" || !next.has(it.thread.id)) return;
              if (Math.abs(index - clicked) < distance) {
                distance = Math.abs(index - clicked);
                nearest = it;
              }
            });
            if (nearest) {
              anchorKey.current = nearest.key;
              setSelectedKey(nearest.key);
              setChecked(next.size > 1 ? next : new Set());
              if (split && next.size === 1) showInPane(paneIdFor(nearest));
              return;
            }
          } else if (next.has(id)) {
            // The last selected row: nothing to deselect to, the cursor stays.
            next.delete(id);
          } else {
            next.add(id);
          }
          setChecked(next.size > 1 ? next : new Set());
        }
        anchorKey.current = key;
      } else {
        anchorKey.current = key;
        setChecked(new Set());
        // One click is enough in the split view: the conversation opens beside the list.
        if (split) showInPane(paneIdFor(navigable.find((it) => it.key === key)));
      }
      setSelectedKey(key);
    },
    [checkRange, checked, navigable, selectedKey, selectedThread, split, showInPane],
  );

  /** Dragging over rows: selects from the row pressed to the one under the pointer, which becomes the cursor. */
  const dragSelect = useCallback(
    (fromKey: string, toKey: string) => {
      setSenderPanelFocus(false);
      anchorKey.current = fromKey;
      setSelectedKey(toKey);
      checkRange(fromKey, toKey);
    },
    [checkRange],
  );

  /** Dragging a row, or a sender on a category, onto a category files it there, like "Move to category". */
  const filing: DragFiling = {
    pick: (source) => {
      // A conversation among the "Top results" is not counted in its category's card, so it does not go with its sender.
      const listed = source.type === "sender" ? threads.filter((thread) => !best.includes(thread)) : threads;
      const dragged = draggedConversations(source, listed, checked);
      if (!dragged) return null;
      const anchor = anchorKey.current;
      return {
        ...dragged,
        restore: () => {
          anchorKey.current = anchor;
          setSelectedKey(selectedKey);
          setChecked(checked);
        },
      };
    },
    drop: ({ ids }, kind) => {
      fileUnderCategory(ids, kind);
      // The selection is done with once it was what moved; a row dragged from outside it leaves it alone.
      if (ids.some((id) => checked.has(id))) setChecked(new Set());
    },
  };

  /** ⌘A: selects every conversation on screen. `navigable` is exactly that list, group rows aside. */
  const selectAll = useCallback(() => {
    const ids = navigable.flatMap((item) => (item.type === "thread" ? [item.thread.id] : []));
    setChecked(ids.length > 1 ? new Set(ids) : new Set());
  }, [navigable]);

  /** Shift+Up/Down: moves the cursor and stretches (or shrinks) the selection back to the anchor. */
  const extendSelection = useCallback(
    (delta: number) => {
      if (navigable.length === 0) return;
      const index = navigable.findIndex((item) => item.key === selectedKey);
      const next = Math.min(navigable.length - 1, Math.max(0, (index < 0 ? 0 : index) + delta));
      const anchor = anchorKey.current ?? selectedKey ?? navigable[next].key;
      anchorKey.current = anchor;
      setSelectedKey(navigable[next].key);
      checkRange(anchor, navigable[next].key);
    },
    [checkRange, navigable, selectedKey],
  );

  const startCompose = useCallback(
    (seed?: ComposeSeed, options?: ComposeOptions) => {
      const fallbackAccount =
        scope !== "all" ? scope : (selectedThread?.accountId ?? accounts[0]?.id ?? "");
      // A reply asked for from the conversation on screen is written at the end of it; from anywhere else it floats.
      const slot = options?.inline ? (inlineSlotRef.current?.id ?? null) : null;
      const open = () => {
        setComposes((previous) => {
          // A draft that is already open here comes back instead of opening twice.
          const existing = seed?.draftId ? previous.find((item) => (item.seed.draftId ?? item.draftId) === seed.draftId) : undefined;
          if (existing) return showExisting(previous, existing.id, slot);
          const id = Math.max(Date.now(), ...previous.map((item) => item.id + 1));
          return [
            ...minimizeOthers(previous),
            { seed: seed ?? newMessageSeed(fallbackAccount), id, minimized: false, inlineIn: slot },
          ];
        });
      };
      if (seed?.draftId) {
        void api.composerWindow.focus(seed.draftId).then((focused) => {
          if (!focused) open();
        }, open);
      } else {
        open();
      }
    },
    [accounts, scope, selectedThread],
  );

  // An email link clicked in another app. It comes from the account on screen, like a new message.
  const settingsUnsaved = useRef<(() => boolean) | null>(null);
  useMailLinks({
    ready: accountsLoaded && accounts.length > 0 && !onboardingOpen && !defaultMailOffer.open,
    noAccount: accountsLoaded && accounts.length === 0 && !onboardingOpen,
    open: (link) => {
      // Settings would cover the message: it closes, unless something there is half written.
      if (settingsDialog.open) {
        if (settingsUnsaved.current?.()) toast("The new message is open behind Settings.");
        else setSettingsDialog((previous) => ({ ...previous, open: false }));
      }
      startCompose(mailLinkSeed(scope !== "all" ? scope : (selectedThread?.accountId ?? accounts[0]!.id), link));
    },
  });

  /** The server draft being fetched, so a second click while it loads does not open it twice. */
  const openingDraft = useRef<string | null>(null);
  /**
   * Opens a conversation from the list. A draft the mail server holds (started in a webmail or on a
   * phone) is not read: it opens in the composer to be continued, like one written here.
   */
  const openFromList = useCallback(
    (thread: Thread) => {
      if (folder !== "drafts" || inDrill) {
        showInPane(thread.id);
        // Enter or a double click in the split view reads it full screen; one click only shows it beside the list.
        if (split) setReadFull(true);
        return;
      }
      const message = thread.latest;
      const localId = draftIdOf(message.id);
      if (localId !== null) {
        const draft = savedDrafts.find((item) => item.id === localId);
        if (draft) startCompose(seedFromDraft(draft));
        return;
      }
      if (openingDraft.current === message.id) return;
      openingDraft.current = message.id;
      void (async () => {
        try {
          const [detail] = await api.mail.get([message.id]);
          if (!detail) throw new Error("That draft is no longer on the server.");
          const files = await Promise.all(detail.attachments.map((file) => api.mail.attachmentContent(detail.id, file.id)));
          startCompose(seedFromServerDraft(detail, files));
        } catch (error) {
          toast.error(`Could not open the draft: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          openingDraft.current = null;
        }
      })();
    },
    [folder, inDrill, savedDrafts, showInPane, split, startCompose],
  );

  const editCategories = useCallback(() => {
    setSettingsDialog({ open: true, tab: "categories", adding: false });
  }, []);

  const openAccounts = useCallback((adding: boolean) => {
    setSettingsDialog({ open: true, tab: "accounts", adding });
  }, []);

  const moveSelection = useCallback(
    (delta: number) => {
      if (navigable.length === 0) return;
      const index = navigable.findIndex((item) => item.key === selectedKey);
      const next = Math.min(navigable.length - 1, Math.max(0, (index < 0 ? 0 : index) + delta));
      anchorKey.current = navigable[next].key;
      setChecked(new Set());
      setSelectedKey(navigable[next].key);
      if (split) showInPane(paneIdFor(navigable[next]), true);
    },
    [navigable, selectedKey, split, showInPane],
  );

  /** Vertical category cards: Down leaves the row of cards for the first conversation below it. */
  const moveBelowCards = useCallback(() => {
    const next = navigable.find((item) => item.type !== "group");
    if (!next) return;
    cardBelowKey.current = selectedKey;
    anchorKey.current = next.key;
    setChecked(new Set());
    setSelectedKey(next.key);
    if (split) showInPane(paneIdFor(next), true);
  }, [navigable, selectedKey, split, showInPane]);

  /** Up from the first conversation under vertical cards: back to the card Down came from (else the last card). */
  const moveBackToCards = useCallback(() => {
    const remembered = navigable.find((item) => item.type === "group" && item.key === cardBelowKey.current);
    const lastCard = navigable.filter((item) => item.type === "group").pop();
    const card = remembered ?? lastCard;
    if (!card) return;
    anchorKey.current = card.key;
    setChecked(new Set());
    setSelectedKey(card.key);
    if (split) showInPane(paneIdFor(card), true);
  }, [navigable, split, showInPane]);

  /** Right-click on a row: that row becomes the selection and its menu opens at the pointer. */
  const openItemMenu = useCallback((key: string, x: number, y: number) => {
    setSelectedKey(key);
    setItemMenu({ x, y, key });
  }, []);

  /** `/`: the menu of the open conversation, or of the selected row, anchored just under it. */
  const openMenuForSelection = useCallback(() => {
    if (fullOpen) {
      setItemMenu({ x: window.innerWidth - 320, y: 80, key: null });
      return;
    }
    if (!selectedKey) return;
    const row = document.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(selectedKey)}"]`);
    const rect = row?.getBoundingClientRect();
    setItemMenu({ x: (rect?.left ?? 0) + 56, y: rect?.bottom ?? 120, key: selectedKey });
  }, [fullOpen, selectedKey]);

  /** The hover button of a row: asks first, beside the button. A row inside a multi-selection acts on the whole selection. */
  const askUnsubscribe = useCallback(
    (thread: Thread, point: { x: number; y: number }) => {
      const targets = checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread];
      setUnsubscribeAsk({ ...point, threads: targets });
    },
    [checked, selectable],
  );

  /** Conversations that can be snoozed: not drafts, and not what is in the Trash or Spam. */
  const snoozableOf = useCallback(
    (targets: readonly Thread[]) => targets.filter((thread) => canSnooze(threadFolder(thread)) && !isLocalDraftThread(thread)),
    [threadFolder],
  );
  const isPutAway = useCallback(
    (thread: Thread) => {
      const snooze = snoozes.get(thread.id);
      return snooze !== undefined && snoozeState(snooze) === "waiting";
    },
    [snoozes],
  );
  /** The snooze choices beside a row or the toolbar, and the calendar behind "Pick date & time…". */
  const [snoozeMenu, setSnoozeMenu] = useState<{ x: number; y: number; threads: Thread[] } | null>(null);
  const [snoozePick, setSnoozePick] = useState<{ x: number; y: number; threads: Thread[] } | null>(null);
  const snoozeThreads = useCallback(
    async (given: readonly Thread[], until: number) => {
      const targets = snoozableOf(given);
      if (targets.length === 0) return;
      setChecked(new Set());
      // The conversation being read stays open, like one being archived; its row leaves the list.
      if (snoozesLeave && targets.length === 1) selectNeighbor(targets[0]!, openThreadId === targets[0]!.id);
      try {
        const { ref } = await snoozeConversations(targets, until);
        const what = targets.length === 1 ? "Snoozed" : `${targets.length} conversations snoozed`;
        toast(`${what} until ${snoozeTimeLabel(until)}`, ref ? { action: { label: "Undo", onClick: () => undoStack.undo(ref) } } : {});
      } catch (error) {
        toast.error(`Could not snooze: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    [openThreadId, selectNeighbor, snoozableOf, snoozesLeave],
  );
  const stopSnooze = useCallback(async (targets: readonly Thread[]) => {
    setChecked(new Set());
    try {
      await stopSnoozing(targets);
    } catch (error) {
      toast.error(`Could not stop snoozing: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, []);
  /** The snooze choices as menu entries, for the context menu and for the menu of the shortcut and the hover button. */
  const snoozeEntries = useCallback(
    (targets: Thread[], at: { x: number; y: number }): MenuEntry[] =>
      snoozeChoices({
        onSnooze: (until) => void snoozeThreads(targets, until),
        onPick: () => setSnoozePick({ x: at.x, y: at.y, threads: targets }),
        onStop: targets.some(isPutAway) ? () => void stopSnooze(targets) : undefined,
      }),
    [isPutAway, snoozeThreads, stopSnooze],
  );
  /**
   * Opens the choices for a conversation, or for the selection it is part of. Without a point (the shortcut) they open under
   * its toolbar button, or under its row.
   */
  const askSnooze = useCallback(
    (thread: Thread, point: { x: number; y: number } | null) => {
      const targets = snoozableOf(checked.has(thread.id) && checked.size > 0 ? selectable.filter((t) => checked.has(t.id)) : [thread]);
      if (targets.length === 0) return;
      const button = fullOpen ? document.querySelector<HTMLElement>(`[${SNOOZE_ANCHOR}]`) : null;
      const row = document.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(thread.id)}"]`);
      const box = (button ?? row)?.getBoundingClientRect();
      setSnoozeMenu({ ...(point ?? { x: (box?.left ?? 0) + (button ? 0 : 56), y: box?.bottom ?? 120 }), threads: targets });
    },
    [checked, fullOpen, selectable, snoozableOf],
  );
  /** What the email view's snooze button and bar do. */
  const snoozingFor = (thread: Thread): SnoozeActions => ({
    onSnooze: (until) => void snoozeThreads([thread], until),
    onPick: (at) => setSnoozePick({ ...at, threads: [thread] }),
    onStop: () => void stopSnooze([thread]),
  });

  const draftVersions = useDraftVersions();

  /** The commands of the menu on screen, built from the current state of its item. */
  const menuEntries = useMemo((): MenuEntry[] => {
    if (!itemMenu) return [];
    const item =
      itemMenu.key === null
        ? undefined
        : (navigable.find((it) => it.key === itemMenu.key) ?? dockGroups.find((it) => it.key === itemMenu.key));
    const thread = itemMenu.key === null ? openThread : item?.type === "thread" ? item.thread : undefined;

    if (thread) {
      const entries: MenuEntry[] = [];
      if (!fullOpen && (split || openThread?.id !== thread.id)) {
        entries.push({
          id: "open",
          label: "Open",
          icon: ArrowUpRight,
          hint: "↵",
          run: () => openFromList(thread),
        });
      }
      if (openDraftThread && thread.id === openThread?.id) {
        entries.push({ id: "openThread", label: "Open thread", icon: MessagesSquare, run: openDraftThread });
      }
      const isDanger = (action: string) => action === "trash" || action === "deleteForever" || action === "spam";
      const actionEntry = ({ action, label, icon, hint }: ReturnType<typeof actionsForThread>[number]): MenuEntry => ({
        id: action,
        label,
        icon,
        hint,
        destructive: action === "trash" || action === "deleteForever",
        warning: action === "spam",
        run: () => {
          if (action === "deleteForever") {
            setDeleteConfirm({ x: itemMenu.x, y: itemMenu.y, thread });
            return;
          }
          actOnThread(action, thread);
        },
      });
      const actions = actionsForThread(threadFolder(thread), thread, shortcuts);
      for (const entry of actions.filter((a) => !isDanger(a.action))) entries.push(actionEntry(entry));
      {
        // Only for one draft written here: a selection has no single history.
        const draftId = checked.has(thread.id) && checked.size > 1 ? null : draftIdOf(thread.latest.id);
        const versions = draftId === null ? undefined : draftVersions[draftId];
        if (draftId !== null && versions) {
          entries.push({
            id: "versions",
            label: DRAFT_VERSIONS_LABEL,
            icon: History,
            run: () => undefined,
            children: draftVersionEntries(versions, (versionId) => restoreFromMenu(draftId, versionId)),
          });
        }
      }
      {
        // A menu opened on a row inside a multi-selection acts on the whole selection.
        const targets = snoozableOf(checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread]);
        if (targets.length > 0) {
          entries.push({
            id: "snooze",
            label: SNOOZE_LABEL,
            icon: AlarmClock,
            hint: shortcutHint(shortcuts.snooze),
            run: () => undefined,
            children: snoozeEntries(targets, itemMenu),
          });
        }
      }
      if (categories.length > 0 && listFolder !== "sent" && listFolder !== "drafts") {
        // A menu opened on a row inside a multi-selection acts on the whole selection.
        const targets = checked.has(thread.id) && checked.size > 1 ? [...checked] : [thread.id];
        const filed = (categoryId: string | null) => () => fileUnderCategory(targets, categoryId);
        entries.push({
          id: "moveToCategory",
          label: "Move to category",
          icon: FolderInput,
          run: () => undefined,
          children: [
            ...categories.map((category): MenuEntry => ({
              id: `category:${category.id}`,
              label: category.name,
              icon: categoryMenuIcon(iconFor(category)),
              current: thread.categoryId === category.id,
              run: filed(category.id),
            })),
            {
              id: "category:none",
              label: "No category",
              icon: Ban,
              current: thread.categoryId === null,
              run: filed(null),
            },
            {
              id: "category:edit",
              label: "Edit categories",
              icon: Pencil,
              separatorBefore: true,
              run: editCategories,
            },
          ],
        });
      }
      // Priority is offered in Sent too (the people it was sent to), unlike Mute and Block.
      if (listFolder !== "drafts") {
        // A menu opened on a row inside a multi-selection acts on the whole selection, like the bulk bar's Priority.
        const selection = checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : null;
        entries.push({
          id: "priority",
          label: "Priority",
          icon: Zap,
          run: () => undefined,
          children: selection
            ? priorityChoiceSections((kind, value) => isPriorityEntry(priority, kind, value), selection, ownAddresses).flatMap((section): MenuEntry[] =>
                section.choices.map((choice): MenuEntry => {
                  const many = targetsAsk("Priority", choice, (values) => setPriority(choice.kind, values, !choice.on));
                  return {
                    id: `priority:${choice.kind}`,
                    label: muteMenuLabel(choice),
                    icon: Zap,
                    current: choice.on,
                    // Several senders or domains close the menu and ask first.
                    keepOpen: !many,
                    run: () => (many ? setTargetsAsk(many) : setPriority(choice.kind, choice.values, !choice.on)),
                  };
                }),
              )
            : prioritySections(thread, ownAddresses).flatMap((section): MenuEntry[] => {
            const choices = section.choices.map((choice): MenuEntry => ({
              id: `priority:${choice.kind}:${choice.value}`,
              label: choice.label,
              icon: Zap,
              current: isPriorityEntry(priority, choice.kind, choice.value),
              keepOpen: true,
              run: () => togglePriority(choice.kind, choice.value),
            }));
            // With several people, each opens a menu of their own address and domain.
            if (!section.contact) return choices;
            return [{ id: `priority:person:${section.contact.email}`, label: contactLabel(section.contact), icon: User, run: () => undefined, children: choices }];
          }),
        });
      }
      if (listFolder !== "sent" && listFolder !== "drafts") {
        // A menu opened on a row inside a multi-selection acts on the whole selection.
        const targets =
          checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread];
        const sections = muteSections(
          mutedCheck(notifySettings, [...new Set(targets.map((t) => t.accountId))]),
          targets,
          ownAddresses,
        );
        if (sections.length > 0) {
          entries.push({
            id: "mute",
            label: "Mute",
            icon: BellOff,
            run: () => undefined,
            children: sections.flatMap((section): MenuEntry[] => {
              const choices = section.choices.map((choice): MenuEntry => {
                const many = targetsAsk("Mute", choice, (values) => muteThreads(choice.kind, targets, values));
                return {
                  id: `mute:${section.contact?.email ?? ""}:${choice.kind}`,
                  label: muteMenuLabel(choice),
                  icon: BellOff,
                  // Like Priority: a check while muted, and the menu stays open (except to ask about several).
                  current: choice.on,
                  keepOpen: !many,
                  // Only a person picked from a conversation's menu is named; otherwise the newest senders.
                  run: () => (many ? setTargetsAsk(many) : muteThreads(choice.kind, targets, section.contact ? choice.values : undefined)),
                };
              });
              // With several people, each opens a menu of their own address and domain.
              if (!section.contact) return choices;
              return [{ id: `mute:person:${section.contact.email}`, label: contactLabel(section.contact), icon: User, run: () => undefined, children: choices }];
            }),
          });
        }
      }
      {
        // A menu opened on a row inside a multi-selection acts on the whole selection. The command stays
        // when only some of them can be unsubscribed from; the others are simply skipped.
        const targets =
          checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread];
        const command = unsubscribeCommand(targets, unsubscribedLists);
        if (command.shown) {
          const { label, disabled } = unsubscribeButton(command, targets.length > 1);
          entries.push({
            id: "unsubscribe",
            label: "Unsubscribe",
            icon: ListX,
            disabled,
            // The tooltip: why it is greyed out, or that the list keeps sending.
            note: label === "Unsubscribe" ? undefined : label,
            run: () => setUnsubscribeAsk({ x: itemMenu.x, y: itemMenu.y, threads: targets }),
          });
        }
      }
      if (listFolder !== "sent" && listFolder !== "drafts") {
        // A menu opened on a row inside a multi-selection acts on the whole selection: two or more merge, a merged one splits.
        const targets =
          checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread];
        if (canMerge(targets)) {
          entries.push({ id: "merge", label: mergeLabel(targets.length), icon: Merge, run: () => void mergeThreads(targets) });
        } else if (targets.some(isMerged)) {
          const joined = targets.length === 1 ? originalConversations(thread).filter((conversation) => !conversation.main) : [];
          entries.push({
            id: "split",
            label: SPLIT_LABEL,
            icon: Split,
            run: () => void splitThreads(targets),
            // One conversation that took in several: each can be split off on its own.
            ...(joined.length > 1
              ? {
                  run: () => undefined,
                  children: [
                    { id: "split:all", label: "Split all", icon: Split, run: () => void splitThreads(targets) },
                    ...joined.map((conversation): MenuEntry => ({
                      id: `split:${conversation.threadId}`,
                      label: conversation.subject.trim() || "(no subject)",
                      icon: Split,
                      run: () => void splitThreads(targets, [conversation.threadId]),
                    })),
                  ],
                }
              : {}),
          });
        }
      }
      // Mention to AI follows Merge and Split, in Sent too but not in Drafts. A menu opened on a row inside a multi-selection acts on the whole selection.
      if (listFolder !== "drafts") {
        entries.push(mentionEntry(mentionState, checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread], shortcutHint(shortcuts.openInApp)));
      }
      // Spam, trash and delete go last, set apart from the everyday commands; Block follows Spam.
      const danger = actions.filter((a) => isDanger(a.action)).map(actionEntry);
      if (listFolder !== "sent" && listFolder !== "drafts") {
        // A menu opened on a row inside a multi-selection acts on the whole selection.
        const targets =
          checked.has(thread.id) && checked.size > 1 ? selectable.filter((t) => checked.has(t.id)) : [thread];
        const sections = blockSections(blocklist, targets, ownAddresses);
        if (sections.length > 0) {
          const block: MenuEntry = {
            id: "block",
            label: "Block",
            icon: ShieldBan,
            destructive: true,
            run: () => undefined,
            children: sections.flatMap((section): MenuEntry[] => {
              const choices = section.choices.map((choice): MenuEntry => {
                const many = targetsAsk("Block", choice, (values) => blockThreads(choice.kind, targets, values));
                return {
                  id: `block:${section.contact?.email ?? ""}:${choice.kind}`,
                  label: choice.label,
                  icon: ShieldBan,
                  // Only a person picked from a conversation's menu is named; otherwise the newest senders.
                  run: () => (many ? setTargetsAsk(many) : blockThreads(choice.kind, targets, section.contact ? choice.values : undefined)),
                };
              });
              // With several people, each opens a menu of their own address and domain.
              if (!section.contact) return choices;
              return [{ id: `block:person:${section.contact.email}`, label: contactLabel(section.contact), icon: User, run: () => undefined, children: choices }];
            }),
          };
          const at = danger.findIndex((entry) => entry.id === "deleteForever");
          danger.splice(at < 0 ? danger.length : at, 0, block);
        }
      }
      if (danger.length > 0 && entries.length > 0) danger[0] = { ...danger[0]!, separatorBefore: true };
      entries.push(...danger);
      return entries;
    }

    if (item?.type === "group") {
      return [
        {
          id: "open",
          label: "Open",
          icon: ArrowUpRight,
          hint: "↵",
          run: () => showGroup(item.kind),
        },
        {
          id: "toggleRead",
          label: item.hasUnread ? "Mark all as read" : "Mark all as unread",
          icon: item.hasUnread ? MailOpen : Mail,
          hint: shortcutHint(shortcuts.toggleRead),
          run: () => toggleGroupRead(item.kind, item.hasUnread),
        },
        // Not while searching: every category is listed then, so neither would change anything on screen.
        ...(searching
          ? []
          : [
              minimized.has(item.kind)
                ? {
                    id: "restore",
                    label: "Restore",
                    icon: PanelRightOpen,
                    run: () => setCategoryMinimized(item.kind, false),
                  }
                : {
                    id: "minimize",
                    label: "Minimize",
                    icon: PanelRightClose,
                    run: () => setCategoryMinimized(item.kind, true),
                  },
            ]),
        {
          id: "editCategories",
          label: "Edit categories",
          icon: Pencil,
          separatorBefore: true,
          run: editCategories,
        },
      ];
    }
    return [];
  }, [
    draftVersions,
    itemMenu,
    navigable,
    dockGroups,
    searching,
    minimized,
    setCategoryMinimized,
    openThread,
    openDraftThread,
    fullOpen,
    split,
    listFolder,
    threadFolder,
    actOnThread,
    showGroup,
    toggleGroupRead,
    categories,
    checked,
    fileUnderCategory,
    editCategories,
    priority,
    blocklist,
    blockThreads,
    muteThreads,
    mergeThreads,
    splitThreads,
    unsubscribeThreads,
    unsubscribedLists,
    notifySettings,
    ownAddresses,
    selectable,
    snoozableOf,
    snoozeEntries,
    openFromList,
    shortcuts,
    mentionState,
  ]);

  // A menu whose item vanished (archived from elsewhere, list refreshed) has nothing left to show.
  useEffect(() => {
    if (itemMenu && menuEntries.length === 0) setItemMenu(null);
  }, [itemMenu, menuEntries.length]);

  // Only explicit Back, Escape and swipes create a way forward. A move or deletion never does.
  const location = useMemo<MailLocation>(
    () => ({ drill, group: openGroupKind, threadId: openThreadId, full: fullOpen, query }),
    [drill, openGroupKind, openThreadId, fullOpen, query],
  );
  const [forward, setForward] = useState<{
    page: MailLocation;
    selectedKey: string | null;
    searchOpen: boolean;
    kept: Set<string> | null;
  }[]>([]);
  const backKind = backStep(location);
  const goBack = useCallback(() => {
    if (!backKind) return;
    clearTimeout(paneTimer.current);
    if (backKind === "thread" && fromTab && fromTab.thread === openThreadId) {
      leaveFull();
      setFromTab(null);
      setScreen({ id: fromTab.tab, preview: false });
      return;
    }
    const kept = backKind === "drill" ? drillKept.current.keys : null;
    setForward((path) => [...path, { page: location, selectedKey, searchOpen, kept }]);
    if (backKind === "thread") leaveFull();
    else if (backKind === "group") closeGroup();
    else closeDrill();
  }, [backKind, location, selectedKey, searchOpen, leaveFull, closeGroup, closeDrill, fromTab, openThreadId]);

  const next = forward.at(-1);
  const canGoForward = useMemo(() => {
    if (!next || !canReturnTo(location, next.page)) return false;
    // A conversation may have moved away, or a category emptied, since Back.
    if (backStep(next.page) === "thread") return !!threadFor(next.page.threadId);
    if (backStep(next.page) === "group") return !!groupFor(next.page.group);
    return true;
  }, [location, next, threadFor, groupFor]);
  useEffect(() => {
    if (next && !canGoForward) setForward([]);
  }, [next, canGoForward]);
  useEffect(() => {
    setForward((path) => path.length ? [] : path);
  }, [screen, folder, scope, view, senderKey, senderDomain, appearance.splitView, dashboardRange]);

  const goForward = () => {
    if (!next || !canGoForward) return;
    const { page, selectedKey, kept } = next;
    setForward((path) => path.slice(0, -1));
    if (kept) {
      // Keep the conversations that became read while the Dashboard list was open.
      drillKept.current = { drill: page.drill, keys: kept };
      setDrill(page.drill);
      setQuery(page.query);
      setSearchOpen(next.searchOpen);
    }
    openFirstInPane.current = false;
    setOpenGroupKind(page.group);
    setSelectedKey(selectedKey);
    anchorKey.current = selectedKey;
    setSenderPanelFocus(false);
    setChecked(new Set());
    showInPane(page.threadId);
    setReadFull(page.full && split);
  };

  const pendingConfirm = useRef<PendingConfirm | null>(null);
  const clearPendingConfirm = useCallback(() => {
    if (!pendingConfirm.current) return;
    clearTimeout(pendingConfirm.current.timer);
    pendingConfirm.current = null;
  }, []);
  useEffect(() => clearPendingConfirm, [clearPendingConfirm]);

  // Settings opens from anywhere by its shortcut; with ⌘ / Ctrl (⌘, by default) even while typing or composing.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const press = shortcutOfPress(event, isMac);
      if (!matchesShortcut(shortcuts.settings, press)) return;
      if (!press?.mod && (activeComposer || dialogOpen || isTypingTarget(event.target))) return;
      event.preventDefault();
      if (onboardingOpen) return; // the setup guide has the window until it is finished or skipped
      setSettingsDialog((previous) =>
        previous.open ? previous : { open: true, tab: "appearance", adding: false },
      );
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMac, shortcuts, activeComposer, dialogOpen, onboardingOpen]);

  // The unread-only filter and Mark all as read (⌘U and ⇧⌘U by default) act on what the toolbar shows, in the
  // lists and the Dashboard's drill-downs alike. In a text field they are left alone.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const press = shortcutOfPress(event, isMac);
      const unread = matchesShortcut(shortcuts.unreadOnly, press);
      if (!unread && !matchesShortcut(shortcuts.markAllRead, press)) return;
      if (activeComposer || dialogOpen || isTypingTarget(event.target)) return;
      if (onExtension || (onDashboard && !drill)) return; // the charts have no list
      event.preventDefault();
      if (unread) setUnreadOnly(!unreadOnly);
      else markAllRead();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMac, shortcuts, activeComposer, dialogOpen, onExtension, onDashboard, drill, unreadOnly, setUnreadOnly, markAllRead]);

  // The sidebar's tabs (⌘1–⌘4 by default): Dashboard, Inbox, Drafts, Sent.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (activeComposer || dialogOpen) return;
      const press = shortcutOfPress(event, isMac);
      const tab = RAIL_SHORTCUTS.find(({ id }) => matchesShortcut(shortcuts[id], press));
      if (!tab || (!press?.mod && isTypingTarget(event.target))) return;
      event.preventDefault();
      if (tab.folder === null) openDashboard();
      else navigateFolder(tab.folder);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isMac, shortcuts, activeComposer, dialogOpen, openDashboard, navigateFolder]);

  // Keyboard shortcuts, in the spirit of Spark: arrows/J/K move, Enter opens. The letters are the defaults:
  // the person can change them (Settings, Shortcuts); arrows, Enter, Esc, Tab and Delete stay.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey) return;
      if (dialogOpen) return;
      // With a composer open the list's keys are off. "Open in last used app" (⌘L) still opens the conversation
      // when the person is outside the composer; inside it, the composer quotes what is highlighted.
      if (activeComposer) {
        const press = shortcutOfPress(event, isMac);
        const outside = !(event.target instanceof Element && event.target.closest("[data-composer]"));
        if (!(press?.mod && outside && matchesShortcut(shortcuts.openInApp, press))) return;
      }

      // The Dashboard's charts have no list shortcuts, only ⌘Z to take back the last action. The
      // mail behind a chart is an ordinary list and uses all of them.
      if (onExtension || (onDashboard && !drill)) {
        if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
          if (!isTypingTarget(event.target) && undo()) event.preventDefault();
        }
        return;
      }

      const press = shortcutOfPress(event, isMac);
      const typing = isTypingTarget(event.target);
      // Search (⌘K by default): with ⌘ / Ctrl it works from a text field too, and plain K stays "up".
      // Find (⌘F) is the conversation's own while one is on screen (its ThreadView takes it); with only a
      // list in view it is the same search, so the two keys never compete.
      const findIsSearch = !(paneThread && !paneSelection) && matchesShortcut(shortcuts.find, press);
      if ((matchesShortcut(shortcuts.search, press) || findIsSearch) && (press?.mod || !typing)) {
        if (fullOpen) return; // no list on screen to search
        setItemMenu(null);
        // Already searching: the shortcut again puts the cursor back in the box with its text selected.
        if (searchOpen) window.dispatchEvent(new CustomEvent(FOCUS_SEARCH_EVENT, { detail: { select: true } }));
        else setSearchOpen(true);
        event.preventDefault();
        return;
      }

      // ⌘Z / Ctrl+Z takes back the latest action that can be undone, and again for the one before.
      // In a text field it stays the field's own undo, and with nothing to undo it is left alone.
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
        if (!isTypingTarget(event.target) && undo()) event.preventDefault();
        return;
      }
      // ⌘A / Ctrl+A selects every conversation of the list on screen: in the Sender view that is the
      // chosen sender's (or domain's) mail, in the Smart view the mail outside any category, and
      // inside a category all of its mail. In a text field it stays the field's own select-all.
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === "a") {
        if (fullOpen || isTypingTarget(event.target)) return;
        selectAll();
        event.preventDefault();
        return;
      }
      // ⌘/Ctrl+Up/Down jumps to the top or bottom of the list on screen (the senders panel when it
      // has the keyboard). With Shift it also selects everything on the way.
      if ((event.metaKey || event.ctrlKey) && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
        if (fullOpen || isTypingTarget(event.target)) return;
        const jump = event.key === "ArrowDown" ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER;
        if (senderPanelFocused) moveSenderSelection(jump);
        else if (event.shiftKey) extendSelection(jump);
        else moveSelection(jump);
        event.preventDefault();
        return;
      }
      if (typing || MODIFIER_KEYS.has(event.key)) return;
      const command = commandForPress(shortcuts, press);
      // With ⌘ / Ctrl only the shortcuts that were given it act here.
      if ((event.metaKey || event.ctrlKey) && !command) return;
      /** What the key means here: a command, or else the key itself (Escape, Tab, left and right). */
      const meaning: string = command ?? FIXED_KEY_COMMANDS[event.key] ?? event.key;

      // Any other key (Shift and friends excepted) abandons a half-confirmed shortcut.
      const pressed = (command ? shortcutHint(press) : undefined) ?? event.key;
      if (pendingConfirm.current && pressed !== pendingConfirm.current.key) {
        clearPendingConfirm();
      }

      // With several conversations selected (shift-click, shift+arrows) the shortcuts act on all of them.
      const bulk = !fullOpen && checked.size > 0;
      const target = openThread ?? selectedThread;
      const targetFolder = target && !bulk ? threadFolder(target) : listFolder;
      const act_ = (action: MailAction) => {
        if (bulk) {
          actOnChecked(action);
          return;
        }
        if (!target) return;
        actOnThread(action, target);
        if (fullOpen && action === "deleteForever") leaveFull(true);
      };
      /**
       * A move set to "twice" (Trash and Spam by default) needs the same key again within a few seconds:
       * the first press only arms it. Otherwise it acts at once. A key held down never repeats a move.
       */
      const moveByKey = (action: MailAction, id: "archive" | "trash" | "spam") => {
        if (event.repeat || (!target && !bulk)) return;
        // Delete and Backspace stand for Trash and ask as often as its shortcut does (twice when it has none).
        if (!(shortcuts[id] ?? DEFAULT_SHORTCUTS[id])?.twice) {
          clearPendingConfirm();
          act_(action);
          return;
        }
        const subject = bulk ? `bulk:${[...checked].join(",")}` : (target?.id ?? "");
        const pending = pendingConfirm.current;
        if (pending && pending.key === pressed && pending.action === action && pending.threadId === subject) {
          clearPendingConfirm();
          act_(action);
          return;
        }
        clearPendingConfirm();
        pendingConfirm.current = {
          key: pressed,
          action,
          threadId: subject,
          timer: setTimeout(clearPendingConfirm, CONFIRM_WINDOW_MS),
        };
      };

      // In the Sender view the panel can have the keyboard: up/down walk the senders, left/right fold
      // a domain or hand the keyboard back to the mail. Mail shortcuts wait until the list has it
      // again, so a key meant for the senders never archives a conversation out of sight.
      if (senderPanelFocused) {
        switch (meaning) {
          case "next":
            moveSenderSelection(1);
            break;
          case "previous":
            moveSenderSelection(-1);
            break;
          case "ArrowLeft":
            stepSenderPanel("left");
            break;
          case "ArrowRight":
            stepSenderPanel("right");
            break;
          case "open":
          case "Escape":
            setSenderPanelFocus(false);
            break;
          case "Tab":
          case "compose":
            break; // handled below, as everywhere
          default:
            return;
        }
        if (meaning !== "Tab" && meaning !== "compose") {
          event.preventDefault();
          return;
        }
      }

      // Shift+Up/Down grows or shrinks the selection from where it started.
      if (event.shiftKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        if (!fullOpen && !senderPanelFocused) {
          extendSelection(event.key === "ArrowDown" ? 1 : -1);
          event.preventDefault();
        }
        return;
      }

      switch (meaning) {
        case "Escape":
          if (fullOpen) goBack();
          else if (checked.size > 0) setChecked(new Set());
          // Inside a category or a Dashboard list the pane's conversation was opened for you: Esc goes back at once.
          else if (backKind === "thread" || backKind === "group") goBack();
          else if (searchOpen) {
            setQuery("");
            setSearchOpen(false);
          } else if (inDrill) goBack();
          return;
        case "Tab": {
          // Cycles the Smart / Sender / List tabs (Shift+Tab goes back); only while their header shows.
          if (fullOpen || openGroup || listOnly || (accountsLoaded && accounts.length === 0)) return;
          const at = VIEWS.findIndex((candidate) => candidate.view === view);
          const step = event.shiftKey ? -1 : 1;
          changeView(VIEWS[(at + step + VIEWS.length) % VIEWS.length].view);
          setItemMenu(null);
          break;
        }
        case "next":
          if (fullOpen) break;
          // Vertical cards sit side by side: Down goes to the list below them, not to the next card.
          if (selectedItem?.type === "group" && categoryLayout === "vertical") moveBelowCards();
          else moveSelection(1);
          break;
        case "previous":
          if (fullOpen) break;
          // Up from the first row goes back into the open search box, as Down leaves it.
          if (searchOpen && selectedItem && navigable[0]?.key === selectedItem.key) {
            // The key must not also act in the box it just moved to (K would type a "k").
            event.preventDefault();
            window.dispatchEvent(new CustomEvent(FOCUS_SEARCH_EVENT, { detail: { select: false } }));
            return;
          }
          // Nothing sits above the row of vertical cards (left and right step between them).
          if (selectedItem?.type === "group" && categoryLayout === "vertical") break;
          // From the first conversation under the cards, Up returns to the card Down left.
          if (
            categoryLayout === "vertical" &&
            selectedItem &&
            navigable.find((item) => item.type !== "group")?.key === selectedItem.key &&
            navigable[0]?.type === "group"
          ) {
            moveBackToCards();
          } else moveSelection(-1);
          break;
        case "ArrowRight":
        case "ArrowLeft":
          // Vertical category cards sit side by side: left and right step between them.
          if (!fullOpen && selectedItem?.type === "group" && categoryLayout === "vertical") {
            moveSelection(event.key === "ArrowRight" ? 1 : -1);
          } else if (!fullOpen && senderView && !openGroup && event.key === "ArrowLeft") {
            // Sender view: left from the mail list goes to the senders panel.
            setSenderPanelFocus(true);
          }
          break;
        case "open":
          if (fullOpen) return;
          if (selectedItem?.type === "group") showGroup(selectedItem.kind);
          else if (selectedThread) openFromList(selectedThread);
          break;
        case "archive":
          // In Archive, the same key is the way back to the inbox and needs no confirmation. A draft is not filed.
          if (targetFolder === "archive") {
            if (!event.repeat) act_("unarchive");
          } else if (targetFolder !== "drafts") moveByKey("archive", "archive");
          break;
        case "moveToInbox":
          // Back to the Inbox from wherever it is (Archive also has its own key for this). A selection can mix
          // folders (the Inbox list shows them all), so with one the key always acts, like the bar's
          // "Move to Inbox" button; moving mail already in the Inbox does nothing.
          if (bulk || targetFolder === "archive" || targetFolder === "trash" || targetFolder === "spam") {
            act_("unarchive");
          }
          break;
        case "trash":
          // Deleting forever has no shortcut (use the button or the menu); in Trash these keys do nothing.
          if (targetFolder !== "trash") {
            moveByKey("trash", "trash");
          }
          break;
        case "spam":
          if (targetFolder !== "spam" && targetFolder !== "sent" && targetFolder !== "drafts") {
            moveByKey("spam", "spam");
          }
          break;
        case "pin":
          if (bulk) {
            // Same toggle as the bar's button: unpin only when everything selected is already pinned.
            const allPinned = selectable.filter((thread) => checked.has(thread.id)).every((thread) => thread.pinned);
            act_(allPinned ? "unpin" : "pin");
          } else if (target) act_(target.pinned ? "unpin" : "pin");
          break;
        case "toggleRead":
          if (bulk) {
            const anyUnread = selectable.some((thread) => checked.has(thread.id) && thread.unread);
            act_(anyUnread ? "markRead" : "markUnread");
          } else if (target) act_(target.unread ? "markRead" : "markUnread");
          else if (!fullOpen && selectedItem?.type === "group") {
            // A category row: same as clicking its dot, marks every conversation in it read or unread.
            toggleGroupRead(selectedItem.kind, selectedItem.hasUnread);
          }
          break;
        case "snooze": {
          if (event.repeat) break;
          const [first] = snoozableOf(bulk ? selectable.filter((thread) => checked.has(thread.id)) : target ? [target] : []);
          if (first) askSnooze(first, null);
          break;
        }
        case "compose":
          startCompose();
          break;
        case "menu":
          openMenuForSelection();
          break;
        case "openInApp": {
          // The same command as the Mention button's face: the app used last, on the selection or the open
          // conversation. Greyed out there means nothing here (and not in Drafts).
          if (event.repeat || !mentionState.ready || !mentionState.face || targetFolder === "drafts") break;
          const mentioned = bulk ? selectable.filter((thread) => checked.has(thread.id)) : target ? [target] : [];
          if (mentioned.length > 0) void mentionThreads(mentioned, mentionState.face);
          break;
        }
        default:
          return;
      }
      event.preventDefault();
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    dialogOpen,
    senderPanelFocused,
    senderView,
    moveSenderSelection,
    stepSenderPanel,
    act,
    actOnThread,
    changeView,
    backKind,
    goBack,
    drill,
    inDrill,
    listFolder,
    listOnly,
    onDashboard,
    onExtension,
    clearPendingConfirm,
    activeComposer,
    moveSelection,
    moveBelowCards,
    moveBackToCards,
    navigable,
    selectAll,
    openGroup,
    openMenuForSelection,
    mentionState,
    openThread,
    fullOpen,
    paneThread,
    paneSelection,
    leaveFull,
    showInPane,
    openFromList,
    searchOpen,
    checked,
    actOnChecked,
    extendSelection,
    selectable,
    snoozableOf,
    askSnooze,
    selectedItem,
    categoryLayout,
    selectedThread,
    setQuery,
    accountsLoaded,
    accounts.length,
    view,
    showGroup,
    startCompose,
    threadFolder,
    toggleGroupRead,
    undo,
    isMac,
    shortcuts,
  ]);

  const selectedThreads = useMemo(
    () => checked.size ? selectable.filter((thread) => checked.has(thread.id)) : NO_THREADS,
    [checked, selectable],
  );
  /**
   * The buttons of the multi-selection bar: Pin, read/unread, then a move to each folder. The
   * selection can mix folders, so every button is always there; moving mail to the folder it is
   * already in does nothing.
   */
  const bulkActions = useMemo((): { action: MailAction; label: string; icon: LucideIcon }[] => {
    const selected = selectedThreads;
    if (listFolder === "drafts") {
      const pinned = selected.length > 0 && selected.every((thread) => thread.pinned);
      return [
        pinned ? { action: "unpin", label: "Unpin", icon: PinOff } : { action: "pin", label: "Pin", icon: Pin },
        { action: "trash", label: DELETE_DRAFT.label, icon: DELETE_DRAFT.icon },
      ];
    }
    const anyUnread = selected.some((thread) => thread.unread);
    const allPinned = selected.length > 0 && selected.every((thread) => thread.pinned);
    return [
      allPinned
        ? { action: "unpin", label: "Unpin", icon: PinOff }
        : { action: "pin", label: "Pin", icon: Pin },
      anyUnread
        ? { action: "markRead", label: "Mark as read", icon: MailOpen }
        : { action: "markUnread", label: "Mark as unread", icon: Mail },
      { action: "unarchive", label: "Move to Inbox", icon: Inbox },
      { action: "archive", label: "Archive", icon: Archive },
      { action: "trash", label: "Move to Trash", icon: Trash2 },
      { action: "spam", label: "Report spam", icon: ShieldAlert },
    ];
  }, [listFolder, selectedThreads]);

  const bulkUnsubscribe = useMemo(() => unsubscribeCommand(selectedThreads, unsubscribedLists), [selectedThreads, unsubscribedLists]);
  // In a selection the tip speaks of lists, not of one list.
  const bulkUnsubscribeTip = unsubscribeButton(bulkUnsubscribe, selectedThreads.length > 1).label;

  // Same order as the email view's toolbar: Pin, read / unread, Category, Priority, Mute, Block, Unsubscribe, Merge / Split, Mention to AI, a divider, then the moves.
  const bulkButton = ({ action, label, icon: Icon }: (typeof bulkActions)[number]) => (
    <Tooltip key={action}>
      <TooltipTrigger asChild>
        <Button size="icon" variant="ghost" aria-label={label} className="size-8" onClick={() => actOnChecked(action)}>
          <Icon />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top">{label}</TooltipContent>
    </Tooltip>
  );
  const bulkMoves = bulkActions.filter(({ action }) => MOVE_ACTIONS.has(action));
  const bulkBar =
    checked.size > 0 ? (
      <div className="corner-squircle absolute bottom-6 left-1/2 flex w-max -translate-x-1/2 items-center gap-1 rounded-2xl plate-1 px-3 py-2 shadow-float">
        <span className="mr-2 whitespace-nowrap text-sm text-muted-foreground">{checked.size} selected</span>
        <span className="mr-1 groove-v h-5" />
        {bulkActions.filter(({ action }) => !MOVE_ACTIONS.has(action)).map(bulkButton)}
        {snoozableOf(selectedThreads).length > 0 && (
          <SnoozeMenuButton
            placement="bar"
            snoozed={selectedThreads.some(isPutAway)}
            onSnooze={(until) => void snoozeThreads(selectedThreads, until)}
            onPick={(at) => setSnoozePick({ ...at, threads: selectedThreads })}
            onStop={() => void stopSnooze(selectedThreads)}
          />
        )}
        {categories.length > 0 && listFolder !== "sent" && listFolder !== "drafts" && (
          <CategoryMenuButton
            placement="bar"
            categories={categories}
            onMove={(categoryId) => {
              fileUnderCategory([...checked], categoryId);
              setChecked(new Set());
            }}
            onEdit={editCategories}
          />
        )}
        {listFolder !== "drafts" && (
          <PrioritySelectionMenuButton
            threads={selectedThreads}
            own={ownAddresses}
            onChoose={(kind, values, on) => {
              setPriority(kind, values, on);
              setChecked(new Set());
            }}
          />
        )}
        {listFolder !== "sent" && listFolder !== "drafts" && (
          <>
            <MuteMenuButton
              placement="bar"
              threads={selectedThreads}
              own={ownAddresses}
              onMute={(kind, values) => {
                muteThreads(kind, selectedThreads, values);
                setChecked(new Set());
              }}
            />
            <BlockMenuButton
              placement="bar"
              threads={selectedThreads}
              own={ownAddresses}
              onBlock={(kind, values) => {
                blockThreads(kind, selectedThreads, values);
                setChecked(new Set());
              }}
            />
          </>
        )}
        {bulkUnsubscribe.shown && (
          <Tooltip>
            {bulkUnsubscribe.enabled ? (
              <ConfirmPopover
                {...unsubscribeConfirm(planUnsubscribe(selectedThreads, unsubscribedLists).entries.length)}
                side="top"
                onConfirm={() => {
                  void unsubscribeThreads(selectedThreads);
                  setChecked(new Set());
                }}
              >
                <TooltipTrigger asChild>
                  <Button size="icon" variant="ghost" aria-label="Unsubscribe" className="size-8">
                    <ListX />
                  </Button>
                </TooltipTrigger>
              </ConfirmPopover>
            ) : (
              <TooltipTrigger asChild>
                {/* A greyed-out button gets no pointer events, so the span is what shows the tooltip. */}
                <span className="flex">
                  <Button size="icon" variant="ghost" aria-label="Unsubscribe" className="size-8" disabled>
                    <ListX />
                  </Button>
                </span>
              </TooltipTrigger>
            )}
            <TooltipContent side="top">{bulkUnsubscribeTip}</TooltipContent>
          </Tooltip>
        )}
        {listFolder !== "sent" && listFolder !== "drafts" && canMerge(selectedThreads) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label={mergeLabel(selectedThreads.length)}
                className="size-8"
                onClick={() => {
                  void mergeThreads(selectedThreads);
                  setChecked(new Set());
                }}
              >
                <Merge />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{mergeLabel(selectedThreads.length)}</TooltipContent>
          </Tooltip>
        )}
        {listFolder !== "sent" && listFolder !== "drafts" && selectedThreads.some(isMerged) && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                size="icon"
                variant="ghost"
                aria-label={SPLIT_LABEL}
                className="size-8"
                onClick={() => {
                  void splitThreads(selectedThreads);
                  setChecked(new Set());
                }}
              >
                <Split />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">{SPLIT_LABEL}</TooltipContent>
          </Tooltip>
        )}
        {listFolder !== "drafts" && <MentionButton threads={selectedThreads} placement="bar" />}
        {bulkMoves.length > 0 && <span className="mx-1 groove-v h-5" />}
        {bulkMoves.map(bulkButton)}
      </div>
    ) : null;

  /** While searching the Inbox list: the matches waiting in the folders that are switched off. */
  const hiddenMatches = useHiddenFolderMatches({
    enabled: !inDrill && folder === "inbox",
    query,
    rows: foundRows,
    shown: shownFolders,
    lookups: useMemo(() => searchLookupsFor(accounts, searchLookups), [accounts, searchLookups]),
    unreadOnly,
  });

  const headerActions = {
    unreadOnly,
    onUnreadOnlyChange: setUnreadOnly,
    onMarkAllRead: unreadInList.length > 0 && folder !== "drafts" ? markAllRead : null,
    // Only the Inbox list and a Dashboard list can show Archive, Trash and Spam mail.
    shownFolders: inDrill ? drillShown : folder === "inbox" ? shownFolders : null,
    onToggleFolder: inDrill ? toggleDrillFolder : toggleShownFolder,
    hiddenMatches,
    results: isEmptySearch(parseSearch(query)) ? null : { count: threads.length, capped: searchCapped },
    searchOpen,
    onSearchOpenChange: setSearchOpen,
    query,
    onQueryChange: setQuery,
    onEnterList: () => moveSelection(-Number.MAX_SAFE_INTEGER),
    searchCategories: categories,
    searchAccounts: accounts,
    onCompose: () => startCompose(),
  };

  const showNoAccounts = accountsLoaded && accounts.length === 0;
  const senderPanelState = useSenderPanelState(
    senders,
    activeSenderKey,
    activeView === "sender" && !showNoAccounts && !onExtension && (!onDashboard || inDrill),
    () => pickDomain(null),
  );
  senderPanelRef.current = senderPanelState;
  /** The conversations of this sender or domain in the panel's list, which Block moves to the Trash and Mute takes the accounts from. */
  const senderTargetThreads = (target: SenderTarget): Thread[] => {
    const wanted = target.value.trim().toLowerCase();
    return threads.filter((thread) =>
      thread.messages.some((message) =>
        target.kind === "senders" ? message.from.email.trim().toLowerCase() === wanted : domainOf(message.from.email) === wanted,
      ),
    );
  };
  /** Priority, Mute and Block of a sender or domain: where they stand, and what each does. Mute and Block are left out for the user's own addresses. */
  const senderCommands = (target: SenderTarget) => {
    const targets = senderTargetThreads(target);
    const isOwn = target.kind === "senders" ? emailTargets([target.value], ownAddresses).senders.length === 0 : emailTargets([`x@${target.value}`], ownAddresses).domains.length === 0;
    const muted = mutedCheck(notifySettings, [...new Set(targets.map((thread) => thread.accountId))])(target.kind, target.value);
    return {
      priority: isPriorityEntry(priority, target.kind, target.value),
      muted,
      blocked: isBlockedEntry(blocklist, target.kind, target.value),
      filterable: !isOwn,
      togglePriority: () => togglePriority(target.kind, target.value),
      toggleMute: () => muteThreads(target.kind, targets, [target.value]),
      toggleBlock: () => blockThreads(target.kind, targets, [target.value]),
    };
  };
  /** The buttons of the heading above the list: the same three commands as the row's menu. */
  const senderHeadingActions = (target: SenderTarget): SenderHeadingActions => {
    const commands = senderCommands(target);
    return {
      priority: commands.priority,
      onTogglePriority: commands.togglePriority,
      ...(commands.filterable ? { muted: commands.muted, onToggleMute: commands.toggleMute, blocked: commands.blocked, onToggleBlock: commands.toggleBlock } : {}),
    };
  };
  const senderMenuEntries = (target: SenderTarget): MenuEntry[] => {
    const commands = senderCommands(target);
    return [
      // Like the Priority and Mute menus of a conversation: a check while on, and the menu stays open.
      { id: "priority", label: "Priority", icon: Zap, current: commands.priority, keepOpen: true, run: commands.togglePriority },
      ...(commands.filterable
        ? [
            { id: "mute", label: "Mute", icon: BellOff, current: commands.muted, keepOpen: true, run: commands.toggleMute },
            { id: "block", label: "Block", icon: ShieldBan, current: commands.blocked, destructive: true, run: commands.toggleBlock },
          ]
        : []),
    ];
  };
  const groupToggle = activeView === "sender" ? <GroupByDomainButton state={senderPanelState} /> : null;
  const senderPanelProps = {
    state: senderPanelState,
    focused: senderPanelFocused,
    navRows: senderNavRows,
    senders,
    threads,
    selectedKey: activeSenderKey,
    selectedDomain: activeDomain,
    onSelect: pickSender,
    onSelectDomain: pickDomain,
    onMenu: (target: SenderTarget, x: number, y: number) => setSenderMenu({ x, y, target }),
    loading: loading && allThreads.length === 0,
  };

  /** The list's column: the whole width, or a fixed share of it when a reading pane sits beside it. */
  const listColumn = split
    ? "relative flex min-h-0 min-w-[280px] max-w-[calc(100%-420px)] shrink-0 flex-col"
    : "relative flex min-h-0 min-w-0 flex-1 flex-col";
  const listRow = "flex min-h-0 flex-1";
  const listColumnStyle = split ? { width: dragWidth ?? appearance.splitListWidth } : undefined;
  const splitHandle = split ? (
    <SplitHandle
      width={dragWidth ?? appearance.splitListWidth}
      onResize={setDragWidth}
      onCommit={(width) => {
        setAppearance({ splitListWidth: width });
        setDragWidth(null);
      }}
    />
  ) : null;

  /** The categories an open conversation can be moved to; none in Sent and Drafts, as in the menu. */
  const openThreadCategories =
    categories.length > 0 && listFolder !== "sent" && listFolder !== "drafts" ? categories : undefined;

  /** Split view: the selected conversation, under the same toolbar as the list. */
  const readingPane = split ? (
    <section
      aria-label="Conversation"
      className="corner-squircle plate-1 mb-3 mr-3 mt-1 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-[22px]"
    >
      {paneThread && !paneSelection ? (
        <ThreadView
          key={paneThread.id}
          embedded
          mailActions={actions}
          thread={viewedThread ?? paneThread}
          folder={threadFolder(paneThread)}
          accounts={accounts}
          onBack={() => showInPane(null)}
          onAction={(action) => actOnThread(action, paneThread)}
          onCompose={startCompose}
          onInlineSlot={registerInlineSlot}
          inlineComposeId={inlineCompose?.id ?? null}
          inlineDraftIds={inlineDraftIds}
          openedDraftId={folder === "drafts" && !inDrill ? paneThread.latest.id : undefined}
          onOpenThread={openDraftThread}
          categories={openThreadCategories}
          onMoveToCategory={(categoryId) => fileUnderCategory([paneThread.id], categoryId)}
          onEditCategories={editCategories}
          onBlock={(kind, values) => blockThreads(kind, [paneThread], values)}
          onMute={(kind, values) => muteThreads(kind, [paneThread], values)}
          onUnsubscribe={() => void unsubscribeThreads([paneThread])}
          onSplit={(which) => void splitThreads([viewedThread ?? paneThread], which)}
          snoozing={snoozingFor(paneThread)}
          onSearch={searchFrom}
          onGone={(ids) => forgetGone(viewedThread ?? paneThread, ids)}
          shortcutsDisabled={activeComposer || dialogOpen}
          findDisabled={dialogOpen}
        />
      ) : (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 text-muted-foreground">
          <Mail className="size-8 opacity-50" aria-hidden />
          <p className="text-sm">
            {paneSelection ? `${checked.size} conversations selected` : "Select a conversation to read it"}
          </p>
        </div>
      )}
    </section>
  ) : null;

  const swipeEnabled = !dialogOpen && !onExtension && !showNoAccounts && (fullOpen || checked.size === 0);

  return (
    <div className="flex h-full w-full bg-background text-foreground">
      <Rail
        folder={folder}
        dashboard={onDashboard}
        extensions={api.extensions ? extensions : undefined}
        activeExtension={onExtension ? screen.id : undefined}
        onOpenDashboard={openDashboard}
        accounts={accounts}
        onNavigate={navigateFolder}
        drafts={savedDrafts.length}
        scheduled={scheduled.length}
        onOpenSettings={() => setSettingsDialog({ open: true, tab: "appearance", adding: false })}
        aiOff={ai !== null && !ai.configured}
        sorting={ai?.pending ?? 0}
        storedSort={ai?.job && ai.sorting && !ai.sorting.finished && !ai.sorting.error && ai.sorting.total > 0 ? ai.sorting : undefined}
        history={history.accounts}
        syncing={
          syncing || dashboardMail.syncing ? (allThreads.length === 0 && !onDashboard ? "downloading" : "checking") : undefined
        }
        // The Dashboard lists every account at once, so while it loads all of them are waiting.
        pendingAccounts={dashboardMail.syncing ? new Set(accounts.map((account) => account.id)) : pendingAccounts}
        failedAccounts={new Set([...errors, ...dashboardMail.errors].map((error) => error.accountId))}
        retryFor={retryEvent}
      />

      {/* With a thread open there is no list toolbar, so the panel keeps the full height beside it. */}
      {activeView === "sender" && !showNoAccounts && !onExtension && (!onDashboard || inDrill) && fullOpen && !openGroup && (
        <SenderPanel {...senderPanelProps} underToolbar={false} />
      )}

      <SwipeArea
        location={location}
        back={swipeEnabled && backKind ? goBack : null}
        forward={swipeEnabled && canGoForward ? goForward : null}
      >
        {onExtension ? (
          <ExtensionPanel key={screen.id + String(screen.preview)} tabs={extensions} screen={screen} back={() => navigateFolder("inbox")} />
        ) : onDashboard && showNoAccounts ? (
          <NoAccounts demo={api.system.demo} onAdd={() => openAccounts(true)} />
        ) : onDashboard && !drill ? (
          <Dashboard
            data={dashboard}
            accounts={accounts}
            categories={categories}
            loading={dashboardMail.loading}
            waiting={dashboardMail.waiting}
            errors={dashboardMail.errors}
            scope={scope}
            onScopeChange={setScope}
            onManageAccounts={() => openAccounts(false)}
            range={dashboardRange}
            onRangeChange={setDashboardRange}
            volumeBy={volumeBy}
            onVolumeByChange={setVolumeBy}
            onOpen={openDrill}
            onRefresh={() => void reloadDashboard(false, true)}
            shownFolders={drillShown}
            onToggleFolder={toggleDrillFolder}
          />
        ) : fullOpen && openThread ? (
          <ThreadView
            key={openThread.id}
            mailActions={actions}
            thread={viewedThread ?? openThread}
            folder={threadFolder(openThread)}
            accounts={accounts}
            onBack={goBack}
            onAction={(action) => {
              actOnThread(action, openThread);
              if (action === "deleteForever") leaveFull(true);
            }}
            onCompose={startCompose}
            onInlineSlot={registerInlineSlot}
            inlineComposeId={inlineCompose?.id ?? null}
            inlineDraftIds={inlineDraftIds}
            openedDraftId={folder === "drafts" && !inDrill ? openThread.latest.id : undefined}
            onOpenThread={openDraftThread}
            categories={openThreadCategories}
            onMoveToCategory={(categoryId) => fileUnderCategory([openThread.id], categoryId)}
            onEditCategories={editCategories}
            onBlock={(kind, values) => blockThreads(kind, [openThread], values)}
            onMute={(kind, values) => muteThreads(kind, [openThread], values)}
            onUnsubscribe={() => void unsubscribeThreads([openThread])}
            onSplit={(which) => void splitThreads([viewedThread ?? openThread], which)}
            snoozing={snoozingFor(openThread)}
            onSearch={searchFrom}
            onGone={(ids) => forgetGone(viewedThread ?? openThread, ids)}
            shortcutsDisabled={activeComposer || dialogOpen}
            findDisabled={dialogOpen}
          />
        ) : drill ? (
          <>
            {openGroup ? (
              <GroupHeader
                group={openGroup.def}
                count={openGroup.threads.length}
                onBack={goBack}
                {...headerActions}
              />
            ) : (
              <DrillHeader
                title={drill.title}
                onBack={goBack}
                view={view}
                onViewChange={changeView}
                viewExtra={groupToggle}
                accounts={accounts}
                scope={scope}
                onScopeChange={setScope}
                onManageAccounts={() => openAccounts(false)}
                onRefresh={() => void reloadDashboard(false, true)}
                refreshing={dashboardMail.loading}
                {...headerActions}
              />
            )}
            <div className={listRow}>
              {activeView === "sender" && <SenderPanel {...senderPanelProps} />}
              <div className={listColumn} style={listColumnStyle}>
                {listThreads.length === 0 ? (
                  <EmptyList folder={null} query={query} unreadOnly={unreadOnly} />
                ) : (
                  <>
                    {activeDomain ? (
                      <SenderHeading domain={activeDomain} count={listThreads.length} {...senderHeadingActions({ kind: "domains", value: activeDomain })} />
                    ) : (
                      activeSender && <SenderHeading sender={activeSender} {...senderHeadingActions({ kind: "senders", value: activeSender.email })} />
                    )}
                    <FocusedList
                      items={items}
                      folder="inbox"
                      onPartialRows={dashboardMail.fillPreviews}
                      accounts={accounts}
                      selectedKey={senderPanelFocused ? null : selectedKey}
                      checked={checked}
                      onSelect={selectRow}
                      onDragSelect={dragSelect}
                      filing={filing}
                      onOpenThread={openFromList}
                      onOpenGroup={showGroup}
                      onOpenThreadById={setOpenThreadId}
                      onToggleGroupRead={toggleGroupRead}
                      onThreadAction={actOnThread}
                      onThreadUnsubscribe={askUnsubscribe}
                      onThreadSnooze={askSnooze}
                      onItemMenu={openItemMenu}
                      onToggleSection={toggleSection}
                      minimized={categoryLayout === "vertical" ? dockGroups : undefined}
                    />
                  </>
                )}
              </div>
              {splitHandle}
              {readingPane}
            </div>
          </>
        ) : (
          <>
            {openGroup ? (
              <GroupHeader
                group={openGroup.def}
                count={openGroup.threads.length}
                onBack={goBack}
                {...headerActions}
              />
            ) : (
              <ListHeader
                title={FOLDER_TITLES[folder]}
                view={view}
                showViews={!listOnly}
                onViewChange={changeView}
                viewExtra={
                  <>
                    {groupToggle}
                    {folder === "inbox" && (
                      <PriorityChip count={priorityThreads.length} onOpen={() => showGroup(PRIORITY_GROUP)} />
                    )}
                  </>
                }
                accounts={accounts}
                scope={scope}
                onScopeChange={setScope}
                onManageAccounts={() => openAccounts(false)}
                onRefresh={() => void refresh(false, true)}
                refreshing={loading}
                {...headerActions}
              />
            )}

            <div className={listRow}>
            {activeView === "sender" && !showNoAccounts && !openGroup && <SenderPanel {...senderPanelProps} />}
            <div className={cn(listColumn, "min-h-0")} style={listColumnStyle}>
            <AccountErrorToasts
              errors={errors}
              accounts={accounts}
              empty={!loading && allThreads.length === 0}
              onRetry={() => void refresh()}
              onManage={() => openAccounts(false)}
            />

            {folder === "sent" && <ScheduledMail entries={scopedScheduled} />}
            {showNoAccounts ? (
              <NoAccounts demo={api.system.demo} onAdd={() => openAccounts(true)} />
            ) : loading && allThreads.length === 0 ? (
              <ListSkeleton />
            ) : listThreads.length === 0 && !hasSnoozed && !(folder === "sent" && scopedScheduled.length > 0) ? (
              <EmptyList
                folder={folder}
                query={query}
                unreadOnly={unreadOnly}
                downloading={(() => {
                  const scoped =
                    folder !== "drafts" && folder !== "pinned"
                      ? scope === "all"
                        ? history.accounts
                        : history.accounts.filter((entry) => entry.accountId === scope)
                      : [];
                  return syncing || scoped.length > 0 ? historyLabel(scoped) : null;
                })()}
                older={olderList}
              />
            ) : (
              <>
                {activeDomain ? (
                  <SenderHeading domain={activeDomain} count={listThreads.length} {...senderHeadingActions({ kind: "domains", value: activeDomain })} />
                ) : (
                  activeSender && <SenderHeading sender={activeSender} {...senderHeadingActions({ kind: "senders", value: activeSender.email })} />
                )}
                <FocusedList
                  items={items}
                  folder={folder}
                  older={olderList}
                  onPartialRows={fillPreviews}
                  accounts={accounts}
                  selectedKey={senderPanelFocused ? null : selectedKey}
                  checked={checked}
                  onSelect={selectRow}
                  onDragSelect={dragSelect}
                  filing={filing}
                  onOpenThread={openFromList}
                  onOpenGroup={showGroup}
                  onOpenThreadById={setOpenThreadId}
                  onToggleGroupRead={toggleGroupRead}
                  onThreadAction={actOnThread}
                      onThreadUnsubscribe={askUnsubscribe}
                      onThreadSnooze={askSnooze}
                  onItemMenu={openItemMenu}
                  onToggleSection={toggleSection}
                  minimized={categoryLayout === "vertical" ? dockGroups : undefined}
                />
              </>
            )}

            </div>
            {splitHandle}
            {readingPane}
            </div>
          </>
        )}
        {/* Centered on the whole content area, not on the list column, which shifts with the sender panel and reading pane. */}
        {bulkBar}
      </SwipeArea>

      {itemMenu && menuEntries.length > 0 && (
        <ItemMenu
          x={itemMenu.x}
          y={itemMenu.y}
          entries={menuEntries}
          onClose={() => setItemMenu(null)}
        />
      )}

      {senderMenu && (
        <ItemMenu x={senderMenu.x} y={senderMenu.y} entries={senderMenuEntries(senderMenu.target)} onClose={() => setSenderMenu(null)} />
      )}

      {deleteConfirm && (
        <ConfirmPopover
          {...DELETE_FOREVER_CONFIRM}
          open
          onOpenChange={(open) => {
            if (!open) setDeleteConfirm(null);
          }}
          onConfirm={() => {
            const { thread } = deleteConfirm;
            actOnThread("deleteForever", thread);
            if (fullOpen) leaveFull(true);
          }}
          side="bottom"
          align="start"
        >
          <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: deleteConfirm.x, top: deleteConfirm.y }} />
        </ConfirmPopover>
      )}

      {snoozeMenu && (
        <ItemMenu x={snoozeMenu.x} y={snoozeMenu.y} entries={snoozeEntries(snoozeMenu.threads, snoozeMenu)} onClose={() => setSnoozeMenu(null)} />
      )}
      {snoozePick && (
        <SnoozePicker
          at={snoozePick}
          value={snoozes.get(snoozePick.threads[0]?.id ?? "")?.until}
          onSet={(until) => {
            void snoozeThreads(snoozePick.threads, until);
            setSnoozePick(null);
          }}
          onClose={() => setSnoozePick(null)}
        />
      )}

      <TargetsDialog ask={targetsAskState} onClose={() => setTargetsAsk(null)} />
      {unsubscribeAsk && (
        <ConfirmPopover
          {...unsubscribeConfirm(planUnsubscribe(unsubscribeAsk.threads, unsubscribedLists).entries.length)}
          open
          onOpenChange={(open) => {
            if (!open) setUnsubscribeAsk(null);
          }}
          onConfirm={() => {
            void unsubscribeThreads(unsubscribeAsk.threads);
            setChecked(new Set());
          }}
          side="bottom"
          align="start"
        >
          <span aria-hidden className="pointer-events-none fixed size-0" style={{ left: unsubscribeAsk.x, top: unsubscribeAsk.y }} />
        </ConfirmPopover>
      )}

      {/* Minimized composers wait here side by side, as pills. */}
      <div ref={setComposerTray} className="pointer-events-none fixed bottom-4 right-4 z-40 flex max-w-[calc(100vw-32px)] items-end justify-end gap-2 [&>*]:pointer-events-auto" />
      {composes.map((item) => (
        <Composer
          key={item.id}
          seed={item.seed}
          accounts={accounts}
          inline={hostOf(item, shownSlotId) === "inline" && inlineSlot ? { slot: inlineSlot.element, embedded: !fullOpen } : undefined}
          onPopOut={() => popOutCompose(item.id)}
          onPopIn={
            !item.minimized && hostOf(item, shownSlotId) === "floating" && item.seed.inReplyTo?.nativeId
              ? () => popInCompose(item.id)
              : undefined
          }
          minimized={item.minimized}
          tray={composerTray}
          trayBusy={cliRequestsAside || composes.some((other) => other.minimized && other.id !== item.id)}
          onMinimizedChange={(minimized) => setComposeMinimized(item.id, minimized)}
          onClose={() => closeCompose(item.id)}
          onDraftKept={(draftId) =>
            setComposes((previous) => previous.map((other) => (other.id === item.id ? { ...other, draftId } : other)))
          }
        />
      ))}

      <SettingsDialog
        open={settingsDialog.open}
        onOpenChange={(open) => setSettingsDialog((previous) => ({ ...previous, open }))}
        initialTab={settingsDialog.tab}
        startAdding={settingsDialog.adding}
        accounts={accounts}
        categories={categories}
        ai={ai}
        onAccountsChanged={() => void reloadAccounts()}
        onCategoryState={setCategoryState}
        unsavedRef={settingsUnsaved}
      />

      <OnboardingDialog
        open={onboarding.open}
        accounts={accounts}
        categories={categories}
        ai={ai}
        onAccountsChanged={() => void reloadAccounts()}
        onCategoryState={setCategoryState}
        onFinish={() => {
          onboarding.finish();
          defaultMailOffer.offer();
        }}
      />
      <DefaultMailDialog open={defaultMailOffer.open} onClose={defaultMailOffer.close} />

      {/* Asks before the CLI does something that cannot be taken back. */}
      <CliConfirmDialog
        tray={composerTray}
        onOpenDraft={(draftId) => {
          const draft = listDrafts().find((item) => item.id === draftId);
          if (draft) startCompose(seedFromDraft(draft));
          else toast.error("That draft is gone. It may have been deleted.");
        }}
      />
    </div>
  );
}
