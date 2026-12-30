import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

import { promises as dns } from "node:dns";

import { app, BrowserWindow, dialog, Menu, MenuItem, net, Notification, powerMonitor, safeStorage, shell } from "electron";
import { autoUpdater } from "electron-updater";

import { cliCommandAllowed } from "@shared/cli";
import { senderDomain } from "@shared/categories";
import { IPC } from "@shared/ipc";
import type { NotificationTestResult, OpenConversationRequest } from "@shared/notifications";
import { storeLimitBytes } from "@shared/offline";
import { isPriorityMessage } from "@shared/priority";
import { SNOOZE_MAIL, snoozeState } from "@shared/snooze";
import type { MessageSummary } from "@shared/types";

import { AiRequestStore } from "./ai-request";
import { AiSettingsStore } from "./ai-settings";
import { AttachmentFiles } from "./attachment-files";
import { askThroughPage } from "./cli/ask";
import { notificationValues } from "@shared/cli-settings";
import { abortableSleep, handleCliRequest, UndoRefs, type CliBackend } from "./cli/commands";
import { CliController } from "./cli/controller";
import { TabAI } from "./extensions/ai";
import { TabAttachments } from "./extensions/attachments";
import { TabEstimator } from "./extensions/estimate";
import { ExtensionHost } from "./extensions/host";
import { computePreviewStats, runTabQueries } from "./extensions/query";
import { TabStore } from "./extensions/store";
import { runTab } from "./extensions/run";
import { rowCarriesCode } from "./cli/redact";
import { Mention } from "./mention";
import { AttachmentStore } from "./cli/attachment-save";
import { CliJobs } from "./cli/jobs";
import { CliOutbox } from "./cli/outbox";
import { appBundleOf, cliPaths } from "./cli/launcher";
import { PageBridge } from "./cli/page-bridge";
import { resolveRows } from "./cli/rows";
import { CliServer } from "./cli/server";
import { CliSettingsStore } from "./cli/settings";
import { InvitationAnswers } from "./invitation-answers";
import { checkCodeModel, createCodeFallback } from "./code-fallback";
import { Completer } from "./completion";
import { DefaultMail } from "./default-mail";
import { Categorizer } from "./categorizer";
import { extractVerificationCode, VERIFICATION_CATEGORY_ID } from "@shared/verification-code";
import { VerificationCodes } from "./verification-codes";
import { AiKeyStore, CategoryStore } from "./category-store";
import { ClassificationTable } from "./classification-table";
import { ThreadLinkTable } from "./thread-link-table";
import { ThreadLinks } from "./thread-links";
import { SnoozeTable } from "./snooze-table";
import { Snoozes } from "./snoozes";
import { removeLeftoverFiles } from "./leftover-files";
import { mailDatabasePath } from "./mail-database-file";
import { registerIpc, publishEvents } from "./ipc";
import { EventJournal } from "./event-journal";
import { installJournal, recordInfo, reportError } from "./events";
import { createJevClassifier } from "./jev";
import type { OAuthConfig } from "./oauth";
import { flushLog, initLog, logEvent, logPath, writeLogLine } from "./log";
import { perfLog } from "./perf";
import { findGravatar, findSiteIcon } from "./logos/icon-finder";
import { importLogoFile, LogoCache } from "./logos/logo-cache";
import { LogoService } from "./logos/logo-service";
import { LogoSettingsStore } from "./logos/logo-settings";
import { safeFetch } from "./logos/net-guard";
import { registerComposerWindows } from "./composer-windows";
import { ComposeDelivery } from "./compose-delivery";
import { ComposeLibraryStore } from "./compose-library";
import { DraftStore } from "./draft-store";
import { NotificationSettingsStore } from "./notification-settings";
import { Notifier } from "./notifier";
import { isNetworkOnline, setNetworkProbe } from "./network";
import { POLL_INTERVAL_MS, Polling } from "./polling";
import { SettingsFile } from "./settings-file";
import { UiPrefsStore } from "./ui-prefs";
import { TrustedSenders } from "./trusted-senders";
import { BodyPrefetcher } from "./body-prefetch";
import { BodyStore } from "./body-store";
import { importMailCache } from "./mail-cache";
import { HistorySync } from "./history-sync";
import { MailSearch } from "./mail-search";
import { SearchViews, type OpenViewRequest } from "@shared/search-views";
import { RowStore } from "./row-store";
import { OfflineSettingsStore } from "./offline-settings";
import { MailService } from "./service";
import { UpdateSettingsStore } from "./update-settings";
import { isUpdateBusy, type UpdateState } from "@shared/updates";
import { Updater } from "./updater";
import { AccountStore } from "./store";

perfLog("main bundle loaded");

/** When MiniMail asks the accounts for new mail on its own; see `polling.ts`. */
const polling = new Polling(
  Date.now,
  (online) =>
    recordInfo(
      "sync",
      online ? "The network is back; checking for mail again" : "No network; checking for mail is paused until it is back",
    ),
  (asleep) =>
    recordInfo(
      "sync",
      asleep ? "The computer went to sleep; checking for mail is paused until it wakes" : "The computer woke up; checking for mail again",
    ),
);

// What waits for the network (live connections, offline downloads, updates) waits out sleep too; see `network.ts`.
setNetworkProbe(() => polling.awake && net.isOnline());

/**
 * MiniMail's Microsoft Entra application (client) ID. It is public by design: the sign-in is
 * authorization code + PKCE with no client secret, and the ID only tells Microsoft which app is asking.
 * A fork can use its own registration with `MAIN_VITE_MICROSOFT_CLIENT_ID` in `.env.local` (not in release builds).
 */
const MICROSOFT_CLIENT_ID = "b55c1c24-7074-4f8b-ad43-fe14a98c7da4";

const oauthConfig: OAuthConfig = {
  googleClientId: import.meta.env.MAIN_VITE_GOOGLE_CLIENT_ID,
  googleClientSecret: import.meta.env.MAIN_VITE_GOOGLE_CLIENT_SECRET,
  microsoftClientId: import.meta.env.MAIN_VITE_MICROSOFT_CLIENT_ID || MICROSOFT_CLIENT_ID,
};

// Nothing may fail unseen. These catch what no one wrote a catch for; the journal (once installed)
// shows it in the Log popover and writes it to main.log, and `flushJournal` makes sure
// the last words reach the disk even if the process is about to go.
let journal: EventJournal | null = null;
function flushJournal(): void {
  try {
    journal?.flushSync();
    flushLog();
  } catch {
    // expected: this is the recorder itself failing while the app exits; there is nowhere left to report.
  }
}
process.on("uncaughtException", (error) => {
  reportError("app", "The app hit an unexpected error", error);
  flushJournal();
});
process.on("unhandledRejection", (reason) => {
  reportError("app", "Something failed without being handled", reason);
  flushJournal();
});

/** Dev server URL injected by electron-vite; undefined in a packaged build. */
const rendererUrl = process.env["ELECTRON_RENDERER_URL"];

let mainWindow: BrowserWindow | null = null;
/** MiniMail was started by the CLI (`open -g ... --hidden`): the window loads but stays out of the way until the person asks for it. */
let startedHidden = process.argv.includes("--hidden");
let cliServer: CliServer | null = null;
let pageBridge: PageBridge | null = null;
let cliController: CliController | null = null;
let service: MailService | null = null;
let classificationTable: ClassificationTable | null = null;
let threadLinkTable: ThreadLinkTable | null = null;
let rowStore: RowStore | null = null;
let history: HistorySync | null = null;
let bodyStore: BodyStore | null = null;
let logoCache: LogoCache | null = null;
let pollTimer: NodeJS.Timeout | null = null;
let delivery: ComposeDelivery | null = null;
let notifier: Notifier | null = null;
let attachmentFiles: AttachmentFiles | null = null;
let updater: Updater | null = null;
/** Brings the "Check for Updates…" menu item in step with the update state. */
let refreshUpdateMenu: (() => void) | null = null;
/** The bundle id of the packaged app (`appId` in electron-builder.yml). */
const MAC_BUNDLE_ID = "com.nicolasakf.minimail";

/** Notifications on screen; Electron drops the click handler of one that is garbage collected. */
const liveNotifications = new Set<Notification>();

/** Opens http(s) and mailto links in the user's default handler; ignores everything else. */
/** Opens main.log with the computer's default app for it, after writing what is still waiting to be written. */
async function openLog(): Promise<void> {
  flushLog();
  const file = logPath();
  if (!file) throw new Error("The log file is not set up yet");
  const failure = await shell.openPath(file);
  if (failure) throw new Error(failure);
}

async function openExternalSafely(url: string): Promise<void> {
  let protocol: string;
  try {
    protocol = new URL(url).protocol;
  } catch {
    throw new Error("Invalid URL.");
  }
  if (protocol !== "https:" && protocol !== "http:" && protocol !== "mailto:") {
    throw new Error(`Refusing to open a ${protocol} link.`);
  }
  await shell.openExternal(url);
}

function protectNavigation(window: BrowserWindow): void {
  // Links inside the app (or in rendered emails) go to the real browser, never a new Electron window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url).catch((error) => reportError("app", "Could not open a link", error));
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    const isAppUrl = rendererUrl ? url.startsWith(rendererUrl) : url.startsWith("file://");
    if (!isAppUrl) {
      event.preventDefault();
      openExternalSafely(url).catch((error) => reportError("app", "Could not open a link", error));
    }
  });
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    show: false,
    // Orion's dark background token, so there is no white flash before first paint.
    backgroundColor: "#323539",
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 18, y: 20 },
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow = window;

  window.once("ready-to-show", () => {
    if (startedHidden) {
      perfLog("window ready, kept hidden");
      return;
    }
    perfLog("window shown");
    window.show();
  });
  window.webContents.once("dom-ready", () => perfLog("page dom-ready"));
  // Timings the page prints (dev builds only) show up in this terminal next to the main-process ones.
  window.webContents.on("console-message", (details) => {
    const message = (details as { message?: string }).message ?? "";
    if (message.startsWith("[perf]")) perfLog(message.slice("[perf]".length).trim());
  });
  window.webContents.once("did-finish-load", () => perfLog("page finished loading"));
  window.webContents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) reportError("app", "The window could not load", `${description} (${code})`);
  });
  window.webContents.on("unresponsive", () => reportError("app", "The window stopped responding"));
  window.webContents.on("responsive", () => recordInfo("app", "The window responds again"));
  // A wheel event does not tell the page when fingers start or finish a gesture; the swipe between pages needs both.
  window.webContents.on("input-event", (_event, input) => {
    if (input.type === "gestureScrollBegin") window.webContents.send(IPC.scrollGesture, "begin", Date.now());
    else if (input.type === "gestureScrollEnd") window.webContents.send(IPC.scrollGesture, "end", Date.now());
  });
  window.on("focus", () => {
    if (polling.focused(net.isOnline())) window.webContents.send(IPC.mailChanged);
  });
  // What the CLI asked of the page is lost when the page reloads or the window closes; the page announces itself again.
  // Only a reload of the page itself: "did-start-loading" also fires for the iframe that shows a message, and
  // the page does not announce itself again then, so the CLI would wait for it until it timed out.
  window.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) {
      extensions?.leave();
      pageBridge?.pageGone("The MiniMail window reloaded.");
    }
  });
  window.on("closed", () => {
    if (mainWindow === window) {
      extensions?.leave();
      mainWindow = null;
    }
    pageBridge?.pageGone("The MiniMail window was closed.");
  });

  protectNavigation(window);

  if (rendererUrl) {
    void window.loadURL(rendererUrl);
  } else {
    void window.loadFile(join(__dirname, "../renderer/index.html"));
  }
}

/** The unread count on the Dock icon (macOS) or launcher (where the platform has one). */
function setDockBadge(count: number): void {
  if (process.platform === "darwin") app.dock?.setBadge(count > 0 ? String(count) : "");
  else app.setBadgeCount(count);
}

/** macOS answers `UNErrorDomain error 1` (UNErrorCodeNotificationsNotAllowed) when notifications are off for the app. */
function isNotAllowed(error: unknown): boolean {
  return /UNErrorDomain error 1\b/.test(String(error));
}

/** Shows an operating-system notification; clicking it brings MiniMail to the front and opens the message it is about. */
function showNotification({ title, body, silent, open }: { title: string; body: string; silent: boolean; open?: OpenConversationRequest }): Promise<NotificationTestResult> {
  if (!Notification.isSupported()) {
    reportError("notifications", "Notifications are not supported on this system");
    return Promise.resolve({ status: "failed", message: "Notifications are not supported on this system." });
  }
  recordInfo("notifications", "Showed a notification", "", { context: `${title} — ${body}` });
  const notification = new Notification({ title, body, silent });
  liveNotifications.add(notification);
  const done = (): void => void liveNotifications.delete(notification);
  notification.on("close", done);
  const outcome = new Promise<NotificationTestResult>((resolve) => {
    // The system answers within a moment; with no answer the notification is taken as shown.
    const timer = setTimeout(() => resolve({ status: "shown" }), 3000);
    notification.on("show", () => {
      clearTimeout(timer);
      resolve({ status: "shown" });
    });
    notification.on("failed", (_event, error) => {
      clearTimeout(timer);
      resolve(isNotAllowed(error) ? { status: "not-allowed" } : { status: "failed", message: String(error) });
    });
  });
  notification.on("failed", (_event, error) => {
    done();
    reportError("notifications", isNotAllowed(error) ? "macOS does not allow notifications from MiniMail" : "Could not show a notification", error);
  });
  notification.on("click", () => {
    done();
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    if (open) mainWindow.webContents.send(IPC.mailOpenConversation, open);
  });
  notification.show();
  return outcome;
}

/**
 * Opens System Settings at Notifications, at MiniMail's own entry when the system takes the bundle id
 * (a packaged app only: a dev run is Electron or the launcher, not MiniMail). Each address falls back
 * to the next, down to the older Notifications pane, and a system that opens none of them reports it.
 */
async function openNotificationSettings(): Promise<void> {
  if (process.platform !== "darwin") return;
  const pane = "x-apple.systempreferences:com.apple.Notifications-Settings.extension";
  const urls = [
    ...(app.isPackaged ? [`${pane}?id=${MAC_BUNDLE_ID}`] : []),
    pane,
    "x-apple.systempreferences:com.apple.preference.notifications",
  ];
  for (const url of urls.slice(0, -1)) {
    try {
      await shell.openExternal(url);
      return;
    } catch {
      // expected: this macOS version does not know the address; the next, more general one is tried.
    }
  }
  await shell.openExternal(urls[urls.length - 1]);
}

/** Brings the window to the front, making it first if it was closed or never shown. */
function showMainWindow(): void {
  startedHidden = false;
  if (!mainWindow) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Shows new mail as a toast in the window; false when there is no page to show it in. */
function showToast({
  title,
  body,
  open,
  code,
}: {
  title: string;
  body: string;
  open?: OpenConversationRequest;
  code?: string;
}): boolean {
  const window = mainWindow;
  if (!window || window.isDestroyed() || window.webContents.isLoading()) return false;
  recordInfo("notifications", "Showed a toast", "", { context: `${title} — ${body}` });
  window.webContents.send(IPC.notificationsToast, { title, body, ...(open ? { open } : {}), ...(code ? { code } : {}) });
  return true;
}

/** Brings the window to the front and sends the page a request, waiting for the page when it is still loading (a hidden start). */
function showInPage(channel: string, request: unknown): void {
  showMainWindow();
  const window = mainWindow;
  if (!window) return;
  if (window.webContents.isLoading()) {
    // The page has to be listening first; a moment after it finished loading is enough.
    window.webContents.once("did-finish-load", () => setTimeout(() => window.webContents.send(channel, request), 600));
  } else window.webContents.send(channel, request);
}

/** Opens a conversation in the window. */
function openConversation(request: OpenConversationRequest): void {
  showInPage(IPC.mailOpenConversation, request);
}

/**
 * Adds "Check for Updates…" under "About MiniMail" in the app menu (macOS). It asks the page to run the check, so the
 * toasts are the ones of the buttons. Greyed out while a step is under way and in a development run.
 */
function addUpdateMenuItem(state: () => UpdateState): () => void {
  if (process.platform !== "darwin") return () => {};
  const menu =
    Menu.getApplicationMenu() ??
    Menu.buildFromTemplate([{ role: "appMenu" }, { role: "fileMenu" }, { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" }]);
  const item = new MenuItem({
    id: "check-for-updates",
    label: "Check for Updates…",
    click: () => showInPage(IPC.updatesCheckRequested, undefined),
  });
  menu.items[0]?.submenu?.insert(1, item);
  Menu.setApplicationMenu(menu);
  return () => {
    const current = state();
    item.enabled = current.status !== "unsupported" && !isUpdateBusy(current.status);
  };
}

/** The temporary lists the CLI opened; the stored mail's search reads them for `view:`. */
const searchViews = new SearchViews();

/** Opens a temporary list of conversations in the window as a search, and says which name it is searched by. */
function openView(title: string, conversations: string[]): string {
  const name = searchViews.add(title, conversations);
  showInPage(IPC.mailOpenView, { name, conversations } satisfies OpenViewRequest);
  return name;
}

let extensions: ExtensionHost | undefined;
let snoozes: Snoozes | undefined;
let snoozeTable: SnoozeTable | undefined;
const defaultMail = new DefaultMail(app);

function startPolling(): void {
  const refresh = (): void => {
    polling.refreshed();
    mainWindow?.webContents.send(IPC.mailChanged);
    void notifier?.check();
  };
  // Server pushes (IMAP IDLE) refresh at once; the timer below covers the rest.
  service?.watch(() => {
    if (polling.pushed()) refresh();
  });
  powerMonitor.on("suspend", () => polling.suspended());
  powerMonitor.on("resume", () => polling.resumed());
  powerMonitor.on("unlock-screen", () => polling.woke());
  pollTimer = setInterval(() => {
    if (polling.tick(net.isOnline(), service?.allPushing() ?? false)) refresh();
    extensions?.resume();
    void snoozes?.check();
  }, POLL_INTERVAL_MS);
}

// Development-only isolated profile (e.g. `npm run dev:fresh`): keeps data, session, logs, Keychain item
// and CLI files completely separate from the main installed MiniMail instance.
const isolatedUserData = !app.isPackaged ? process.env["MINIMAIL_USER_DATA"]?.trim() || null : null;
app.setName(isolatedUserData ? process.env["MINIMAIL_APP_NAME"]?.trim() || "MiniMail Sandbox" : "MiniMail");
if (isolatedUserData) {
  app.setPath("userData", isolatedUserData);
  app.setPath("sessionData", join(isolatedUserData, "session"));
  app.setPath("logs", join(isolatedUserData, "logs"));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) showMainWindow();
  });

  // An email link opened in another app. macOS starts MiniMail for it when needed, and then this arrives before the
  // app is ready: the link waits, and the page takes it once it is up.
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (!defaultMail.receive(url)) return;
    startedHidden = false;
    if (service) showInPage(IPC.defaultMailRequested, undefined);
  });

  void app.whenReady().then(() => {
    perfLog("electron ready");
    initLog(app.getPath("logs"));
    const userData = app.getPath("userData");
    // The journal comes first so that everything after it, startup failures included, is recorded.
    journal = new EventJournal(join(userData, "events.jsonl"), safeStorage, {
      writeLog: writeLogLine,
      onChange: publishEvents,
    });
    installJournal(journal);
    logEvent("app", `MiniMail ${app.getVersion()} started`, "info");
    const store = new AccountStore(join(userData, "accounts.json"));
    const settings = new SettingsFile(join(userData, "settings.json"));
    removeLeftoverFiles(userData, settings);
    const keys = new AiKeyStore(join(userData, "ai-gateway.json"), safeStorage);
    // An install that already has accounts has been downloading older mail all along, so it keeps doing so until the person turns it off.
    const offlineSettings = new OfflineSettingsStore(settings.section("offline"), { existingInstall: store.list().length > 0 });
    // The mail database comes before the stores that keep their rows in it.
    const savedText = new BodyStore(mailDatabasePath(userData), safeStorage, storeLimitBytes(offlineSettings.get()));
    bodyStore = savedText;
    classificationTable = new ClassificationTable(savedText.database(), safeStorage);
    threadLinkTable = new ThreadLinkTable(savedText.database(), safeStorage);
    const threadLinks = new ThreadLinks(threadLinkTable);
    snoozeTable = new SnoozeTable(savedText.database(), safeStorage);
    const ownAddresses = () => new Set(store.list().map((account) => account.email.trim().toLowerCase()));
    const snoozed = (snoozes = new Snoozes(snoozeTable, {
      resolve: (accountId, threadId) => threadLinks.resolve(accountId, threadId),
      messages: (target) => service!.conversations([target], SNOOZE_MAIL),
      own: ownAddresses,
      refresh: (accountIds) => service!.list({ folder: "inbox", accountIds }),
      awake: () => polling.awake,
      ready: () => polling.ready(net.isOnline()),
      remind: (due) => {
        recordInfo("mail", due.length === 1 ? "A conversation came back from snooze" : `${due.length} conversations came back from snooze`, "", {
          context: due.map(({ message }) => message.subject).join("\n"),
        });
        notifier?.remind(due.map(({ snooze, message }) => ({ message, awaiting: snooze.awaiting })));
      },
      changed: () => {
        mainWindow?.webContents.send(IPC.snoozeChanged, snoozed.list());
        void notifier?.check(); // The Dock badge leaves out what is snoozed.
      },
    }));
    const categoryStore = new CategoryStore(join(userData, "categories.json"), classificationTable);
    const aiSettings = new AiSettingsStore(settings.section("ai"), { keyAlreadySet: keys.any() });
    const uiPrefs = new UiPrefsStore(settings.section("ui"));
    const aiRequest = new AiRequestStore(settings.section("aiRequest"));
    const categorizer = new Categorizer({
      store: categoryStore,
      keys,
      sortProvider: () => aiSettings.sortProvider(),
      codeProvider: () => aiSettings.codeProvider(),
      codeModel: () => aiSettings.codeModel(),
      completion: () => aiSettings.completion(),
      sortModel: () => aiSettings.sortModel(),
      checkCodeModel: (provider, apiKey, model) => checkCodeModel(provider, apiKey, model, aiRequest.for("features")),
      sortFolders: () => aiSettings.sortFolders(),
      // A finished setup guide never holds, whatever was saved.
      sortingHeld: () => aiSettings.sortingHeld() && uiPrefs.get().onboarded !== true,
      sortBound: () => aiSettings.sortBound(),
      job: { get: () => aiSettings.sortJob(), set: (job) => aiSettings.setSortJob(job) },
      online: isNetworkOnline,
      mail: {
        refresh: (folders) => service!.sortFolders(folders),
        rows: (accountId, folder, range) => service!.sortRows(accountId, folder, range),
        withPreviews: (ids) => service!.sortPreviews(ids),
        complete: (accountId) => history?.complete(accountId) ?? false,
        givenUp: (id) => service!.previewGivenUp(id),
        retryPreviews: () => service!.forgetPreviewFailures(),
      },
      classify: createJevClassifier(() => aiSettings.sortProvider(), (provider) => keys.get(provider), () => aiSettings.sortModel(), () => aiRequest.for("sorting")),
      // New answers change what the list should show, so ask the page to refresh.
      onUpdated: () => {
        if (!polling.awake) return; // The refresh after waking brings the answers.
        mainWindow?.webContents.send(IPC.mailChanged);
        extensions?.refresh();
        void notifier?.check(); // A message waiting for its category may be ready now.
      },
    });
    const completer = new Completer({
      settings: () => aiSettings.completion(),
      model: () => ({ provider: aiSettings.codeProvider(), apiKey: keys.get(aiSettings.codeProvider()), model: aiSettings.completion().model }),
      fields: () => aiRequest.for("completion"),
    });
    const rows = new RowStore(savedText.database(), safeStorage);
    rowStore = rows;
    importMailCache(join(userData, "mail-cache.json"), safeStorage, rows);
    const searcher = new MailSearch(rows, savedText, threadLinks, searchViews, (row) => snoozed.isSnoozed(row));
    const prefetcher = new BodyPrefetcher(() => offlineSettings.get(), isNetworkOnline, Date.now, (date) => savedText.hasRoomFor(date));
    perfLog("stores loaded", `${store.list().length} accounts`);
    service = new MailService(
      store,
      oauthConfig,
      openExternalSafely,
      categorizer,
      rows,
      new InvitationAnswers(join(userData, "invitation-answers.json")),
      bodyStore,
      prefetcher,
      searcher,
      threadLinks,
    );
    history = new HistorySync(
      () => service!.historyTargets(),
      isNetworkOnline,
      (state) => mainWindow?.webContents.send(IPC.mailHistoryChanged, state),
      () => offlineSettings.get().downloadOlder,
    );
    service.onAccountAdded = () => history?.accountAdded();
    service.onAccountRemoved = (accountId) => snoozed.dropAccount(accountId);
    service.downloads = {
      online: isNetworkOnline,
      limited: (accountId) => history!.limited(accountId),
      reportDownloadFailure: (accountId, title, error) => history!.reportDownloadFailure(accountId, title, error),
      importing: (accountId, progress) => history!.importing(accountId, progress),
    };
    // A sort of older mail that is waiting for it looks again as it arrives.
    history.onRunEnd = () => categorizer.resume(true);
    service.onRowsChanged = () => mainWindow?.webContents.send(IPC.mailHistoryChanged, history!.state());
    attachmentFiles = new AttachmentFiles({
      tempRoot: isolatedUserData ? join(isolatedUserData, "temp-attachments") : join(app.getPath("temp"), "minimail-attachments"),
      openPath: (path) => shell.openPath(path),
      showInFolder: (path) => shell.showItemInFolder(path),
      chooseSavePath: async (suggestedName) => {
        const options = { defaultPath: join(app.getPath("downloads"), suggestedName) };
        const chosen = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
        return chosen.canceled || !chosen.filePath ? null : chosen.filePath;
      },
      // Marks the file as downloaded, so macOS asks before running anything that could run.
      quarantine:
        process.platform === "darwin"
          ? (path) =>
              new Promise((resolve) => {
                const stamp = `0081;${Math.floor(Date.now() / 1000).toString(16)};MiniMail;`;
                execFile("/usr/bin/xattr", ["-w", "com.apple.quarantine", stamp, path], () => resolve());
              })
          : undefined,
    });
    void attachmentFiles.cleanup(); // Files opened in an earlier session.
    const codes = new VerificationCodes({
      load: (ids) => service!.get(ids),
      fallback: () => {
        const provider = aiSettings.codeProvider();
        const key = keys.get(provider);
        const model = aiSettings.codeModel();
        return key && model ? createCodeFallback(provider, key, model, aiRequest.for("features")) : null;
      },
    });
    logoCache = new LogoCache(savedText.database(), safeStorage);
    importLogoFile(join(userData, "logos.json"), safeStorage, logoCache);
    const logoSettings = new LogoSettingsStore(settings.section("logos"));
    const finder = { fetch: safeFetch, resolveTxt: (name: string) => dns.resolveTxt(name) };
    const logos = new LogoService({
      cache: logoCache,
      settings: logoSettings,
      accountDomains: () => new Set(store.list().map((account) => senderDomain(account.email))),
      findSite: (domain) => findSiteIcon(domain, finder),
      findPerson: (email) => findGravatar(email, finder),
    });
    // The person's priority list as the page reads it: blocked senders are never priority.
    const isPriorityRow = (row: MessageSummary): boolean => {
      const prefs = uiPrefs.get();
      return isPriorityMessage({ ...prefs.priority, blocklist: prefs.blocklist }, row);
    };
    const notificationSettings = new NotificationSettingsStore(settings.section("notifications"));
    notifier = new Notifier({
      settings: () => notificationSettings.get(),
      list: (folder) => service!.list({ folder, limit: 40 }),
      accountIds: () => service!.listAccounts().map((account) => account.id),
      isPriority: isPriorityRow,
      snoozed: (row) => snoozed.isWaiting(row),
      own: ownAddresses,
      focused: () => BrowserWindow.getFocusedWindow() !== null,
      awake: () => polling.awake,
      setBadge: setDockBadge,
      show: showNotification,
      toast: showToast,
      code: async (message) => {
        if (message.categoryId === VERIFICATION_CATEGORY_ID) {
          return (await codes.get([message.id]))[message.id] ?? null;
        }
        return extractVerificationCode({ subject: message.subject, text: message.snippet });
      },
    });
    const drafts = new DraftStore(join(userData, "drafts.json"), safeStorage);
    delivery = new ComposeDelivery(
      join(userData, "compose-delivery.json"), safeStorage, (draft) => service!.send(draft),
      (record) => { drafts.save({ ...record, savedAt: new Date().toISOString(), sendAt: undefined }); },
      (id) => { drafts.remove(id); },
      (title, body) => showNotification({ title, body, silent: false }),
      () => {
        for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC.draftsChanged);
        if (polling.awake) mainWindow?.webContents.send(IPC.mailChanged);
      },
      () => polling.ready(net.isOnline()),
    );
    drafts.pruneVersions(delivery.draftIds());
    const paths = cliPaths(userData);
    const cliSettings = new CliSettingsStore(settings.section("cli"));
    const bridge = new PageBridge({
      send: (id, request) => {
        if (!mainWindow || mainWindow.isDestroyed()) return false;
        mainWindow.webContents.send(IPC.cliPageRequest, { id, request });
        return true;
      },
      // No window open (the app is running in the background): make one and keep it out of sight.
      ensurePage: () => {
        if (mainWindow) return;
        startedHidden = true;
        createWindow();
      },
    });
    pageBridge = bridge;
    const undos = new UndoRefs();
    const cliOutbox = new CliOutbox();
    const cliJobs = new CliJobs();
    const savedAttachments = new AttachmentStore(join(userData, "cli-attachments"));
    // What was saved more than 30 days ago goes, whether or not the CLI is used again.
    savedAttachments.purge();
    const cliBackend: CliBackend = {
      version: app.getVersion(),
      accounts: () => service!.listAccounts(),
      list: (query) => service!.list(query),
      storedIn: (request) => service!.storedIn(request),
      searchStored: (request) => service!.searchStored({ ...request, priority: isPriorityRow, showCodes: cliSettings.get().ask.code === "always" }),
      isPriority: isPriorityRow,
      settings: () => {
        const prefs = uiPrefs.get();
        const notify = notificationSettings.get();
        const { downloadOlder, ...offline } = offlineSettings.get();
        return {
          editable: {
            shortcuts: prefs.shortcuts,
            colorMode: prefs.theme ?? "system",
            view: { view: prefs.view, unreadOnly: prefs.unreadOnly, shownFolders: prefs.shownFolders },
            notifications: notificationValues(notify),
            aiRequest: aiRequest.snapshot(),
          },
          readOnly: { olderMail: { download: downloadOlder, ...offline }, appearanceValues: prefs.appearance ?? {}, tabs: extensions?.savedTabs() ?? [] },
        };
      },
      lists: () => {
        const prefs = uiPrefs.get();
        const notify = notificationSettings.get();
        return {
          blocked: prefs.blocklist,
          priority: prefs.priority,
          muted: {
            everyone: notify.mutedSenders,
            threads: notify.mutedThreads,
            accounts: Object.fromEntries(Object.entries(notify.accounts).flatMap(([id, own]) => (own.mutedSenders && own.mutedSenders.length > 0 ? [[id, own.mutedSenders]] : []))),
          },
        };
      },
      olderMail: () => ({ enabled: offlineSettings.get().downloadOlder, downloading: (history?.state().accounts.length ?? 0) > 0 }),
      get: (ids) => service!.get(ids),
      attachment: (id, attachmentId) => service!.attachment(id, attachmentId),
      saveFile: ({ key, filename, extension, data }) => savedAttachments.save(key, filename, extension, data),
      categories: () => categorizer.state().categories,
      contacts: () => service!.contacts(),
      carriesCode: (detail) => codes.carriesCode(detail),
      codeOf: (detail) => codes.codeFor(detail),
      openConversation,
      openView,
      rows: (ids) => resolveRows((query) => service!.list(query), ids, (missing) => service!.stored(missing)),
      snoozedUntil: (row) => {
        const snooze = snoozed.of(row);
        return snooze && snoozeState(snooze) !== "seen" ? snooze.until : null;
      },
      conversation: (id) => service!.conversation(id),
      // Downloading a forwarded message's files can take longer than any other request.
      page: (request, answerTimeoutMs) => {
        const downloadsFiles = request.kind === "draft" && (
          (request.op === "create" && request.compose.withAttachments) ||
          (request.op === "import" && request.message.attachments.length > 0)
        );
        return bridge.request(request, answerTimeoutMs ?? (downloadsFiles ? 3 * 60_000 : undefined));
      },
      savedDrafts: () => drafts.list(),
      draftVersions: (id) => drafts.versionsOf(id),
      send: (saved, at, draft) => drafts.duringDelivery(saved.id, saved.serverMessageId, async () => {
        // A scheduled message is kept by the delivery queue, which takes the draft out of Drafts itself.
        if (at !== null) {
          delivery!.schedule({ ...saved, serverMessageId: undefined }, draft, at);
        } else {
          await service!.send(draft);
          try {
            drafts.remove(saved.id, saved.savedAt);
            for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC.draftsChanged);
          } catch (error) {
            reportError("drafts", "The message was sent, but its draft could not be removed", error);
          }
        }
        await service!.removeServerDraft(saved.serverMessageId, at === null ? "sent" : "discarded");
      }),
      confirm: askThroughPage({
        page: bridge,
        // Said plainly and without the subject or the people, which anyone looking at the screen could read.
        announce: (card) => {
          if (BrowserWindow.getFocusedWindow() !== null) return;
          showNotification({ title: "MiniMail is waiting for your answer", body: `A command-line agent wants to ${card.action === "send" ? "send a message" : card.action === "unsubscribe" ? "unsubscribe you from a list" : card.action === "code" ? "read a sign-in code" : card.action === "delete" ? "delete mail for good" : card.action === "categories delete" ? "delete a category" : card.action === "save-attachment" ? "save an attachment" : "answer an invitation"}.`, silent: false });
        },
        expired: (card) => recordInfo("cli", "Nobody answered a request from the CLI in time", "", card.action === "send" ? { context: card.subject } : {}),
      }),
      changeSettings: async (change) => void (await cliController!.set(change(cliSettings.get()))),
      respond: (id, response) => service!.respondToInvitation(id, response),
      notify: (title, body) => showNotification({ title, body, silent: false }),
    };
    const mention = new Mention({
      installed: (scheme) => app.getApplicationNameForProtocol(`${scheme}://`) !== "",
      open: (url) => shell.openExternal(url),
    });
    const tabsReady = () => polling.ready(net.isOnline());
    const readTabQuery = ({ query, folders }: { query: string; folders: ("inbox" | "archive" | "sent" | "spam" | "trash")[] }) =>
      query.trim()
        ? service!.searchStored({ query, folders, priority: isPriorityRow, showCodes: false })
        : service!.storedIn({ folders });
    extensions = new ExtensionHost({
      store: new TabStore(join(userData, "sidebar-tabs"), safeStorage),
      ai: new TabAI({
        db: savedText.database(), cipher: safeStorage, settings: aiSettings, keys, ready: tabsReady,
        refresh: () => extensions?.refresh(),
        fields: (tab, feature) => aiRequest.forTab(tab, feature),
        accountExists: (id) => store.list().some((account) => account.id === id),
      }),
      attachments: new TabAttachments({
        db: savedText.database(),
        cipher: safeStorage,
        fetch: (messageId, attachmentId) => service!.attachment(messageId, attachmentId),
        ready: tabsReady,
        onSaved: () => extensions?.attachmentsSaved(),
      }),
      estimator: new TabEstimator(),
      mention, backend: cliBackend, run: runTab,
      accounts: () => store.list().map((account) => ({
        id: account.id, email: account.email, alias: account.alias, displayName: account.displayName,
      })),
      read: readTabQuery,
      stats: async (manifest) => {
        const found = await runTabQueries(manifest, (query, folders) => readTabQuery({ query, folders }));
        const visible = found.messages.filter((row) => !rowCarriesCode(row) && !codes.knownCode(row.id));
        return computePreviewStats(visible, (row) => savedText.forTab(row) !== undefined, found.scope.stored);
      },
      savedBody: (row) => savedText.forTab(row),
      knownCode: (id) => codes.knownCode(id),
      fetchText: (ids, ready) => service!.prefetchText(ids, ready),
      ready: tabsReady,
      changed: () => mainWindow?.webContents.send(IPC.extensionsChanged),
    });
    rows.onChange = () => {
      extensions?.refresh();
      void snoozed.check(); // An answer that arrived brings its conversation back.
    };
    savedText.onSaved = () => extensions?.textSaved();
    savedText.onDropAccount = (accountId) => extensions?.dropAccount(accountId);
    cliServer = new CliServer({
      socketPath: paths.socket,
      enabled: () => cliSettings.get().enabled,
      handle: (request, signal) =>
        handleCliRequest(
          request,
          {
            settings: () => cliSettings.get(),
            backend: cliBackend,
            undos,
            outbox: cliOutbox,
            jobs: cliJobs,
            // What was read stays private: the subjects and the search go in `context`, never in the title.
            record: (title, detail, context) => recordInfo("cli", title, detail, context ? { context } : {}),
            now: Date.now,
            sleep: abortableSleep,
          },
          signal,
        ),
    });
    const cli = (cliController = new CliController({
      store: cliSettings,
      server: cliServer,
      paths,
      home: isolatedUserData ? join(isolatedUserData, "home") : homedir(),
      executable: process.execPath,
      appBundle: appBundleOf(process.execPath, app.isPackaged),
      // Messages that wait are taken back once the CLI may no longer send.
      changed: (settings) => {
        if (!cliCommandAllowed(settings, "send")) cliOutbox.withdrawAll();
      },
    }));
    // Looks for a new version of MiniMail on GitHub; only the installed app can replace itself.
    updater = new Updater({
      autoUpdater,
      currentVersion: app.getVersion(),
      supported: app.isPackaged,
      settings: new UpdateSettingsStore(settings.section("updates")),
      onChange: (state) => {
        mainWindow?.webContents.send(IPC.updatesChanged, state);
        refreshUpdateMenu?.();
      },
    });
    refreshUpdateMenu = addUpdateMenuItem(() => updater!.state());
    refreshUpdateMenu();
    registerIpc({
      service,
      attachmentFiles,
      notifier,
      notificationSettings,
      offlineSettings,
      categorizer,
      completer,
      aiSettings,
      aiRequest,
      codes,
      logos,
      logoSettings,
      trusted: new TrustedSenders(join(userData, "trusted-senders.json"), safeStorage),
      composeLibrary: new ComposeLibraryStore(join(userData, "compose-library.json"), safeStorage),
      drafts,
      delivery,
      prefs: uiPrefs,
      journal,
      oauthConfig,
      rendererUrl,
      openExternal: openExternalSafely,
      openLog,
      openNotificationSettings,
      cli,
      pageBridge: bridge,
      updater,
      history,
      snoozes: snoozed,
      mention,
      extensions,
      defaultMail,
    });

    registerComposerWindows(() => mainWindow, rendererUrl, protectNavigation);
    createWindow();
    startPolling();
    delivery.start();
    // A sort left unfinished carries on once the window has its own mail.
    setTimeout(() => categorizer.resume(), 20_000);
    updater.start();
    history.start();
    // The saved text is read for the search while nothing else is going on.
    setTimeout(() => void searcher.indexText(), 10_000);
    // The socket, the `minimail` command and the skills follow the saved choice: all absent while the CLI is off.
    void cli.apply();
    // The history is read after the window is on its way, in small slices, so it never delays launch.
    setTimeout(() => void journal?.load(), 0);

    app.on("activate", () => showMainWindow());
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("render-process-gone", (_event, _contents, details) => {
    reportError("app", "A window crashed", `${details.reason} (exit code ${details.exitCode})`);
    flushJournal();
  });
  app.on("child-process-gone", (_event, details) => {
    if (details.reason !== "clean-exit") {
      reportError("app", `A ${details.type} process stopped`, `${details.reason}${details.name ? ` (${details.name})` : ""}`);
    }
  });

  app.on("will-quit", () => {
    recordInfo("app", "MiniMail quit");
    flushJournal();
    extensions?.stop();
    delivery?.stop();
    updater?.stop();
    void cliServer?.stop(); // removes the socket file at once
    if (pollTimer) clearInterval(pollTimer);
    setDockBadge(0);
    history?.stop();
    rowStore?.close();
    classificationTable?.close();
    threadLinkTable?.close();
    snoozeTable?.close();
    logoCache?.close();
    bodyStore?.close();
    void attachmentFiles?.cleanup();
    void service?.dispose();
  });
}
