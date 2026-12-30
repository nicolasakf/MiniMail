import { contextBridge, ipcRenderer } from "electron";

import type { MiniMailApi } from "@shared/api";
import { IPC } from "@shared/ipc";

/**
 * Electron prefixes errors thrown in handlers with "Error invoking remote method ...".
 * Strip it (and zod's JSON dump for validation errors) so the UI can show the real message.
 */
function cleanError(error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const message = raw.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
  return new Error(message);
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T;
  } catch (error) {
    throw cleanError(error);
  }
}

const api: MiniMailApi = {
  accounts: {
    list: () => invoke(IPC.accountsList),
    discover: (email) => invoke(IPC.accountsDiscover, email),
    discoverImap: (email) => invoke(IPC.accountsDiscoverImap, email),
    add: (input) => invoke(IPC.accountsAdd, input),
    reconnect: (accountId, calendarAccess) => invoke(IPC.accountsReconnect, accountId, calendarAccess),
    remove: (accountId) => invoke(IPC.accountsRemove, accountId),
    setAlias: (accountId, alias) => invoke(IPC.accountsSetAlias, accountId, alias),
    setAvatar: (accountId, avatar) => invoke(IPC.accountsSetAvatar, accountId, avatar),
    capabilities: () => invoke(IPC.accountsCapabilities),
  },
  mail: {
    list: (query) => invoke(IPC.mailList, query),
    get: (ids) => invoke(IPC.mailGet, ids),
    act: (action, ids) => invoke(IPC.mailAct, action, ids),
    search: (request) => invoke(IPC.mailSearch, request),
    older: (request) => invoke(IPC.mailOlder, request),
    previews: (ids) => invoke(IPC.mailPreviews, ids),
    stored: (ids) => invoke(IPC.mailStored, ids),
    conversation: (id) => invoke(IPC.mailConversation, id),
    history: () => invoke(IPC.mailHistory),
    onHistory: (listener) => {
      const handler = (_event: unknown, state: Parameters<typeof listener>[0]) => listener(state);
      ipcRenderer.on(IPC.mailHistoryChanged, handler);
      return () => ipcRenderer.removeListener(IPC.mailHistoryChanged, handler);
    },
    unsubscribe: (ids) => invoke(IPC.mailUnsubscribe, ids),
    send: (draft, source) => invoke(IPC.mailSend, draft, source),
    contacts: () => invoke(IPC.mailContacts),
    openAttachment: (messageId, attachmentId) => invoke(IPC.mailOpenAttachment, messageId, attachmentId),
    saveAttachment: (messageId, attachmentId, filename) => invoke(IPC.mailSaveAttachment, messageId, attachmentId, filename),
    attachmentContent: (messageId, attachmentId) => invoke(IPC.mailAttachmentContent, messageId, attachmentId),
    respondToInvitation: (messageId, response) => invoke(IPC.mailRespond, messageId, response),
    verificationCodes: (ids) => invoke(IPC.mailVerificationCodes, ids),
    onChanged: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.mailChanged, handler);
      return () => ipcRenderer.removeListener(IPC.mailChanged, handler);
    },
    onOpenConversation: (listener) => {
      const handler = (_event: unknown, request: Parameters<typeof listener>[0]) => listener(request);
      ipcRenderer.on(IPC.mailOpenConversation, handler);
      return () => ipcRenderer.removeListener(IPC.mailOpenConversation, handler);
    },
    onOpenView: (listener) => {
      const handler = (_event: unknown, request: Parameters<typeof listener>[0]) => listener(request);
      ipcRenderer.on(IPC.mailOpenView, handler);
      return () => ipcRenderer.removeListener(IPC.mailOpenView, handler);
    },
  },
  categories: {
    get: () => invoke(IPC.categoriesGet),
    save: (categories, options) => invoke(IPC.categoriesSave, categories, options),
    setAiKey: (provider, key) => invoke(IPC.categoriesSetKey, { provider, key }),
    clearAiKey: (provider) => invoke(IPC.categoriesClearKey, provider),
    setSortProvider: (provider) => invoke(IPC.categoriesSetSortProvider, provider),
    setCodeProvider: (provider) => invoke(IPC.categoriesSetCodeProvider, provider),
    setCodeModel: (model) => invoke(IPC.categoriesSetCodeModel, model),
    setSortModel: (model) => invoke(IPC.categoriesSetSortModel, model),
    setSortFolders: (folders) => invoke(IPC.categoriesSetSortFolders, folders),
    setSortingHeld: (held, range) => invoke(IPC.categoriesSetSortingHeld, held, range),
    sortEstimate: (request) => invoke(IPC.categoriesSortEstimate, request),
    setCompletion: (settings) => invoke(IPC.categoriesSetCompletion, settings),
    testModel: (purpose, model) => invoke(IPC.categoriesTest, { purpose, model }),
    reclassify: (options) => invoke(IPC.categoriesReclassify, options),
    stopSorting: () => invoke(IPC.categoriesStopSorting),
    assign: (threads, categoryId, ref, via) => invoke(IPC.categoriesAssign, { threads, categoryId, ref, via }),
  },
  threads: {
    merge: (request) => invoke(IPC.threadsMerge, request),
    split: (request) => invoke(IPC.threadsSplit, request),
    revert: (change) => invoke(IPC.threadsRevert, change),
  },
  snooze: {
    list: () => invoke(IPC.snoozeList),
    rows: () => invoke(IPC.snoozeRows),
    set: (targets, until) => invoke(IPC.snoozeSet, targets, until),
    clear: (targets) => invoke(IPC.snoozeClear, targets),
    seen: (targets) => invoke(IPC.snoozeSeen, targets),
    revert: (change) => invoke(IPC.snoozeRevert, change),
    onChanged: (listener) => {
      const handler = (_event: unknown, snoozes: Parameters<typeof listener>[0]) => listener(snoozes);
      ipcRenderer.on(IPC.snoozeChanged, handler);
      return () => ipcRenderer.removeListener(IPC.snoozeChanged, handler);
    },
  },
  completion: {
    suggest: (request) => invoke(IPC.completionSuggest, request),
  },
  aiRequest: {
    apply: (patch) => invoke(IPC.aiRequestApply, patch),
  },
  senders: {
    trusted: () => invoke(IPC.sendersTrusted),
    trust: (email) => invoke(IPC.sendersTrust, email),
    untrust: (email) => invoke(IPC.sendersUntrust, email),
  },
  composeLibrary: {
    get: () => invoke(IPC.composeLibraryGet),
    set: (value) => invoke(IPC.composeLibrarySet, value),
  },
  delivery: {
    list: () => invoke(IPC.deliveryList),
    schedule: (record, draft, sendAt) => invoke(IPC.deliverySchedule, record, draft, sendAt),
    cancel: (id) => invoke(IPC.deliveryCancel, id),
  },
  composerWindow: {
    open: (draft) => invoke(IPC.composerWindowOpen, draft),
    focus: (id) => invoke(IPC.composerWindowFocus, id),
    initialDraft: () => invoke(IPC.composerWindowInitialDraft),
    finish: () => invoke(IPC.composerWindowFinish),
    onCloseRequested: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.composerWindowCloseRequested, handler);
      return () => ipcRenderer.removeListener(IPC.composerWindowCloseRequested, handler);
    },
  },
  drafts: {
    onChanged: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.draftsChanged, handler);
      return () => ipcRenderer.removeListener(IPC.draftsChanged, handler);
    },
    list: () => invoke(IPC.draftsList),
    save: (draft, expected, by) => invoke(IPC.draftsSave, draft, expected, by),
    remove: (id, expected) => invoke(IPC.draftsDelete, id, expected),
    versions: () => invoke(IPC.draftsVersions),
    restore: (id, versionId, expected) => invoke(IPC.draftsRestore, id, versionId, expected),
  },
  prefs: {
    get: () => invoke(IPC.prefsGet),
    set: (patch) => invoke(IPC.prefsSet, patch),
    importLegacy: (legacy) => invoke(IPC.prefsImportLegacy, legacy),
    onChanged: (listener) => {
      const handler = (_event: unknown, prefs: Parameters<typeof listener>[0]) => listener(prefs);
      ipcRenderer.on(IPC.prefsChanged, handler);
      return () => ipcRenderer.removeListener(IPC.prefsChanged, handler);
    },
  },
  logos: {
    get: (requests) => invoke(IPC.logosGet, requests),
    settings: () => invoke(IPC.logosSettings),
    setSettings: (settings) => invoke(IPC.logosSetSettings, settings),
  },
  notifications: {
    settings: () => invoke(IPC.notificationsGet),
    setSettings: (settings) => invoke(IPC.notificationsSet, settings),
    test: () => invoke(IPC.notificationsTest),
    openSystemSettings: () => invoke(IPC.notificationsOpenSystemSettings),
    onToast: (listener) => {
      const handler = (_event: unknown, toast: Parameters<typeof listener>[0]) => listener(toast);
      ipcRenderer.on(IPC.notificationsToast, handler);
      return () => ipcRenderer.removeListener(IPC.notificationsToast, handler);
    },
  },
  offline: {
    settings: () => invoke(IPC.offlineGet),
    setSettings: (settings) => invoke(IPC.offlineSet, settings),
  },
  updates: {
    state: () => invoke(IPC.updatesState),
    check: () => invoke(IPC.updatesCheck),
    download: () => invoke(IPC.updatesDownload),
    install: () => invoke(IPC.updatesInstall),
    dismiss: (version) => invoke(IPC.updatesDismiss, version),
    settings: () => invoke(IPC.updatesGet),
    setSettings: (settings) => invoke(IPC.updatesSet, settings),
    onChanged: (listener) => {
      const handler = (_event: unknown, state: Parameters<typeof listener>[0]) => listener(state);
      ipcRenderer.on(IPC.updatesChanged, handler);
      return () => ipcRenderer.removeListener(IPC.updatesChanged, handler);
    },
    onCheckRequested: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.updatesCheckRequested, handler);
      return () => ipcRenderer.removeListener(IPC.updatesCheckRequested, handler);
    },
  },
  cli: {
    get: () => invoke(IPC.cliGet),
    set: (settings) => invoke(IPC.cliSet, settings),
    onPageRequest: (listener) => {
      const handler = (_event: unknown, message: { id: number; request: Parameters<typeof listener>[1] }) => listener(message.id, message.request);
      ipcRenderer.on(IPC.cliPageRequest, handler);
      return () => ipcRenderer.removeListener(IPC.cliPageRequest, handler);
    },
    pageReply: (reply) => ipcRenderer.send(IPC.cliPageReply, reply),
    pageReady: () => ipcRenderer.send(IPC.cliPageReady),
  },
  events: {
    list: () => invoke(IPC.eventsList),
    markDone: () => invoke(IPC.eventsMarkDone),
    openLog: () => invoke(IPC.eventsOpenLog),
    // One-way on purpose: nothing waits for the journal, and reporting can never fail the caller.
    report: (report) => {
      try {
        ipcRenderer.send(IPC.eventsReport, report);
      } catch {
        // expected: the report could not even be sent; there is nowhere left to tell.
      }
    },
    onChanged: (listener) => {
      const handler = (_event: unknown, events: Parameters<typeof listener>[0]) => listener(events);
      ipcRenderer.on(IPC.eventsChanged, handler);
      return () => ipcRenderer.removeListener(IPC.eventsChanged, handler);
    },
  },
  extensions: {
    request: (request) => invoke(IPC.extensions, request),
    onChanged: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.extensionsChanged, handler);
      return () => ipcRenderer.removeListener(IPC.extensionsChanged, handler);
    },
  },
  mention: {
    apps: () => invoke(IPC.mentionApps),
    open: (app, messageIds) => invoke(IPC.mentionOpen, { app, messageIds }),
    search: (app, query) => invoke(IPC.mentionSearch, { app, query }),
    quote: (app, text, draftId) => invoke(IPC.mentionQuote, { app, text, draftId }),
  },
  defaultMail: {
    get: () => invoke(IPC.defaultMailGet),
    set: (isDefault) => invoke(IPC.defaultMailSet, isDefault),
    takeLinks: () => invoke(IPC.defaultMailTake),
    onLink: (listener) => {
      const handler = () => listener();
      ipcRenderer.on(IPC.defaultMailRequested, handler);
      return () => ipcRenderer.removeListener(IPC.defaultMailRequested, handler);
    },
  },
  system: {
    openExternal: (url) => invoke(IPC.openExternal, url),
    onScrollGesture: (listener) => {
      const handler = (_event: unknown, phase: "begin" | "end", at: number) => listener(phase, at);
      ipcRenderer.on(IPC.scrollGesture, handler);
      return () => ipcRenderer.removeListener(IPC.scrollGesture, handler);
    },
    platform: process.platform,
    demo: false,
  },
};

contextBridge.exposeInMainWorld("minimail", api);
