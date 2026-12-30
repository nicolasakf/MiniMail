import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import { z } from "zod";

import { readAiRequestPatch, settingsEditSchema } from "@shared/cli-settings";
import { composeLibrarySchema } from "@shared/compose-library";
import { extensionRequest } from "@shared/extensions";
import type { ExtensionHost } from "./extensions/host";
import { IPC } from "@shared/ipc";
import {
  actionSchema,
  accountEmailSchema,
  addAccountSchema,
  aliasSchema,
  avatarSchema,
  assignCategorySchema,
  mergeThreadsSchema,
  snoozeChangeSchema,
  snoozeTargetsSchema,
  snoozeUntilSchema,
  splitThreadsSchema,
  threadLinkChangeSchema,
  categoryListSchema,
  codeIdsSchema,
  aiProviderSchema,
  chatProviderSchema,
  codeModelSchema,
  completionRequestSchema,
  completionSettingsSchema,
  setAiKeySchema,
  sortModelSchema,
  testModelSchema,
  sortFoldersSchema,
  draftIdSchema,
  draftSchema,
  reclassifySchema,
  sortEstimateRequestSchema,
  sortRangeSchema,
  saveCategoriesOptionsSchema,
  idsSchema,
  invitationResponseSchema,
  attachmentRefSchema,
  listQuerySchema,
  olderRequestSchema,
  searchRequestSchema,
  logoRequestsSchema,
  logoSettingsSchema,
  notificationSettingsSchema,
  offlineSettingsSchema,
  updateSettingsSchema,
  savedDraftSchema,
  eventReportSchema,
  legacyPrefsSchema,
  uiPrefsPatchSchema,
  cliSettingsSchema,
  mentionQuoteRequestSchema,
  mentionRequestSchema,
  mentionSearchRequestSchema,
  pageReplySchema,
} from "@shared/schemas";
import { SNOOZE_MAIL } from "@shared/snooze";
import { MOVE_DESTINATION } from "@shared/threads";
import type { AppEvent } from "@shared/events";
import { rangeLabel } from "@shared/sort-estimate";
import { boundFor, DEFAULT_RANGE, reachesBack, widenedBound } from "@shared/sort-range";
import { SORT_FOLDERS, type MailAction } from "@shared/types";

import type { AiRequestStore } from "./ai-request";
import type { AiSettingsStore } from "./ai-settings";
import { discoverAccountProvider, discoverImapSettings } from "./account-discovery";
import type { AttachmentFiles } from "./attachment-files";
import type { Categorizer } from "./categorizer";
import type { Completer } from "./completion";
import type { CliController } from "./cli/controller";
import type { PageBridge } from "./cli/page-bridge";
import type { EventJournal } from "./event-journal";
import { recordAction, recordInfo, reportError } from "./events";
import { doneTitle, ipcArea, reportIpcFailure } from "./ipc-events";
import { sortEstimate } from "./sort-estimate";
import { SortPrices } from "./sort-price";
import type { DefaultMail } from "./default-mail";
import type { ComposeDelivery } from "./compose-delivery";
import type { ComposeLibraryStore } from "./compose-library";
import type { DraftStore } from "./draft-store";
import type { UiPrefsStore } from "./ui-prefs";
import type { VerificationCodes } from "./verification-codes";
import type { LogoService } from "./logos/logo-service";
import type { LogoSettingsStore } from "./logos/logo-settings";
import type { NotificationSettingsStore } from "./notification-settings";
import type { OfflineSettingsStore } from "./offline-settings";
import type { Notifier } from "./notifier";
import type { HistorySync } from "./history-sync";
import type { Mention } from "./mention";
import type { Updater } from "./updater";
import type { TrustedSenders } from "./trusted-senders";
import { oauthCapabilities, type OAuthConfig } from "./oauth";
import type { MailService } from "./service";
import type { Snoozes } from "./snoozes";

/** Only our own renderer (dev server or packaged file) may call privileged handlers. */
function assertTrustedSender(event: IpcMainInvokeEvent, rendererUrl: string | undefined): void {
  const url = event.senderFrame?.url ?? "";
  const trusted = url.startsWith("file://") || (rendererUrl ? url.startsWith(rendererUrl) : false);
  if (!trusted) throw new Error("Blocked IPC call from an untrusted frame.");
}

/** Wires every renderer request to the mail service, validating inputs with zod. */
const senderEmail = z.string().email().max(320);

/** How long after a send the lists are read once more. */
const SENT_RECHECK_MS = 6_000;

export function registerIpc(options: {
  service: MailService;
  attachmentFiles: AttachmentFiles;
  notifier: Notifier;
  notificationSettings: NotificationSettingsStore;
  offlineSettings: OfflineSettingsStore;
  categorizer: Categorizer;
  completer: Completer;
  aiSettings: AiSettingsStore;
  aiRequest: AiRequestStore;
  codes: VerificationCodes;
  logos: LogoService;
  logoSettings: LogoSettingsStore;
  trusted: TrustedSenders;
  delivery: ComposeDelivery;
  composeLibrary: ComposeLibraryStore;
  drafts: DraftStore;
  prefs: UiPrefsStore;
  journal: EventJournal;
  oauthConfig: OAuthConfig;
  rendererUrl: string | undefined;
  openExternal: (url: string) => Promise<void>;
  openLog: () => Promise<void>;
  openNotificationSettings: () => Promise<void>;
  cli: CliController;
  pageBridge: PageBridge;
  updater: Updater;
  history: HistorySync;
  snoozes: Snoozes;
  mention: Mention;
  extensions: ExtensionHost;
  defaultMail: DefaultMail;
}): void {
  const { service, attachmentFiles, notifier, notificationSettings, offlineSettings, categorizer, completer, aiSettings, aiRequest, codes, logos, logoSettings, trusted, delivery, composeLibrary, drafts, prefs, journal, oauthConfig, rendererUrl, openExternal, openLog, openNotificationSettings, cli, pageBridge, updater, history, snoozes, mention, defaultMail } = options;
  const sortPrices = new SortPrices();

  /**
   * Registers a handler. Whatever it throws is recorded (so no failure goes unseen, even one nobody
   * wrote a catch for) and then rethrown unchanged; what the user changed is recorded too. Both
   * only append to memory, after the work is done, so they never slow an answer down.
   */
  const handleFrom = <Args extends unknown[], Result>(
    channel: string,
    run: (event: IpcMainInvokeEvent, ...args: Args) => Promise<Result> | Result,
  ) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        assertTrustedSender(event, rendererUrl);
        const result = await run(event, ...(args as Args));
        const done = doneTitle(channel);
        if (done && !(channel === IPC.mailSaveAttachment && result === false)) recordAction(ipcArea(channel), done);
        return result;
      } catch (error) {
        reportIpcFailure(channel, error);
        throw error;
      }
    });
  };
  const handle = <Args extends unknown[], Result>(
    channel: string,
    run: (...args: Args) => Promise<Result> | Result,
  ) => handleFrom<Args, Result>(channel, (_event, ...args) => run(...args));

  handle(IPC.accountsList, () => service.listAccounts());
  handle(IPC.accountsDiscover, (email: unknown) => discoverAccountProvider(accountEmailSchema.parse(email)));
  handle(IPC.accountsDiscoverImap, (email: unknown) => discoverImapSettings(accountEmailSchema.parse(email)));
  handle(IPC.accountsAdd, (input: unknown) => service.addAccount(addAccountSchema.parse(input)));
  handle(IPC.accountsReconnect, (accountId: unknown, calendarAccess: unknown) =>
    service.reconnectAccount(z.string().parse(accountId), z.boolean().default(false).parse(calendarAccess)),
  );
  handle(IPC.accountsRemove, (accountId: unknown) => service.removeAccount(z.string().parse(accountId)));
  handle(IPC.accountsSetAlias, (accountId: unknown, alias: unknown) =>
    service.setAlias(z.string().parse(accountId), aliasSchema.parse(alias)),
  );
  handle(IPC.accountsSetAvatar, (accountId: unknown, avatar: unknown) =>
    service.setAvatar(z.string().parse(accountId), avatarSchema.parse(avatar)),
  );
  handle(IPC.accountsCapabilities, () => oauthCapabilities(oauthConfig));

  handle(IPC.mailList, (query: unknown) => service.list(listQuerySchema.parse(query)));
  handle(IPC.mailGet, (ids: unknown) => service.get(idsSchema.parse(ids)));
  handle(IPC.mailSearch, (request: unknown) => service.search(searchRequestSchema.parse(request)));
  handle(IPC.mailOlder, (request: unknown) => service.older(olderRequestSchema.parse(request)));
  handle(IPC.mailPreviews, (ids: unknown) => service.previews(idsSchema.parse(ids)));
  handle(IPC.mailStored, (ids: unknown) => service.stored(idsSchema.parse(ids)));
  handle(IPC.mailConversation, (id: unknown) => service.conversation(z.string().min(1).parse(id)));
  handle(IPC.mailHistory, () => options.history.state());
  handle(IPC.mailAct, async (action: unknown, ids: unknown) => {
    const parsed = actionSchema.parse(action) as MailAction;
    const targets = idsSchema.parse(ids);
    const results = await service.act(parsed, targets);
    if (MOVE_DESTINATION[parsed] && results.some((result) => result.status === "applied")) notifier.userMoved();
    return results;
  });
  handle(IPC.mailUnsubscribe, (ids: unknown) => service.unsubscribe(idsSchema.parse(ids)));
  const draftSource = z.object({ id: draftIdSchema, serverMessageId: z.string().optional() }).optional();
  handle(IPC.mailSend, (draft: unknown, source: unknown) => {
    const mail = draftSchema.parse(draft);
    const from = draftSource.parse(source);
    if (!from) return service.send(mail).then(publishSent);
    return drafts.duringDelivery(from.id, from.serverMessageId, async () => {
      const revision = drafts.list().find(({ id }) => id === from.id)?.savedAt;
      await service.send(mail);
      if (revision !== undefined) {
        try {
          drafts.remove(from.id, revision);
          publishDrafts();
        } catch (error) {
          reportError("drafts", "The message was sent, but its draft could not be removed", error);
        }
      }
      await service.removeServerDraft(from.serverMessageId, "sent");
      publishSent();
    });
  });
  handle(IPC.deliveryList, () => delivery.list());
  handle(IPC.deliverySchedule, (record: unknown, draft: unknown, when: unknown) => {
    const saved = savedDraftSchema.parse(record);
    const mail = draftSchema.parse(draft);
    const at = z.number().int().positive().parse(when);
    return drafts.duringDelivery(saved.id, saved.serverMessageId, async () => {
      delivery.schedule({ ...saved, serverMessageId: undefined }, mail, at);
      await service.removeServerDraft(saved.serverMessageId, "discarded");
    });
  });
  handle(IPC.deliveryCancel, (id: unknown) => delivery.cancel(draftIdSchema.parse(id)));
  handle(IPC.mailOpenAttachment, (messageId: unknown, attachmentId: unknown) => {
    const ref = attachmentRefSchema.parse({ messageId, attachmentId });
    return service.attachment(ref.messageId, ref.attachmentId).then((file) => attachmentFiles.open(file));
  });
  handle(IPC.mailSaveAttachment, (messageId: unknown, attachmentId: unknown, filename: unknown) => {
    const ref = attachmentRefSchema.parse({ messageId, attachmentId });
    return attachmentFiles.save(z.string().parse(filename), service.attachment(ref.messageId, ref.attachmentId));
  });
  handle(IPC.mailAttachmentContent, async (messageId: unknown, attachmentId: unknown) => {
    const ref = attachmentRefSchema.parse({ messageId, attachmentId });
    const file = await service.attachment(ref.messageId, ref.attachmentId);
    return { filename: file.filename, contentType: file.contentType, contentBase64: file.data.toString("base64") };
  });
  handle(IPC.mailRespond, (messageId: unknown, response: unknown) =>
    service.respondToInvitation(z.string().min(1).parse(messageId), invitationResponseSchema.parse(response)),
  );
  handle(IPC.mailContacts, () => service.contacts());
  handle(IPC.mailVerificationCodes, (ids: unknown) => codes.get(codeIdsSchema.parse(ids)));
  handle(IPC.categoriesGet, () => categorizer.state());
  handle(IPC.categoriesSave, (categories: unknown, options: unknown) => {
    const list = categoryListSchema.parse(categories);
    const parsed = saveCategoriesOptionsSchema.parse(options);
    const moved = parsed?.orphans === "none" ? categorizer.countDeleted(list) : 0;
    const state = categorizer.saveCategories(list, parsed);
    if (moved > 0) {
      recordAction(
        "categories",
        `Filed ${moved === 1 ? "a conversation" : `${moved} conversations`} from deleted categories under no category`,
      );
    }
    return state;
  });
  handle(IPC.categoriesSetKey, (request: unknown) => {
    const { provider, key } = setAiKeySchema.parse(request);
    return categorizer.setKey(provider, key);
  });
  handle(IPC.categoriesClearKey, (provider: unknown) => categorizer.clearKey(aiProviderSchema.parse(provider)));
  handle(IPC.categoriesSetSortProvider, (provider: unknown) => {
    aiSettings.setSortProvider(aiProviderSchema.parse(provider));
    return categorizer.sortProviderChanged();
  });
  handle(IPC.categoriesSetCodeProvider, (provider: unknown) => {
    aiSettings.setCodeProvider(chatProviderSchema.parse(provider));
    return categorizer.state();
  });
  handle(IPC.categoriesSetCodeModel, (model: unknown) => {
    aiSettings.setCodeModel(codeModelSchema.parse(model));
    return categorizer.state();
  });
  handle(IPC.categoriesSetSortModel, (model: unknown) => {
    aiSettings.setSortModel(sortModelSchema.parse(model));
    return categorizer.state();
  });
  handle(IPC.categoriesSetSortFolders, (folders: unknown) => {
    aiSettings.setSortFolders(sortFoldersSchema.parse(folders));
    return categorizer.state();
  });
  handle(IPC.categoriesSetSortingHeld, (held: unknown, range: unknown) => {
    const next = z.boolean().parse(held);
    const chosen = sortRangeSchema.optional().parse(range);
    const starting = !next && aiSettings.sortingHeld();
    aiSettings.setSortingHeld(next);
    // The setup guide chose how far back: less than the lists load bounds them, more sorts stored mail too.
    if (starting && chosen) {
      aiSettings.setSortBound(boundFor(chosen));
      if (reachesBack(chosen)) {
        categorizer.startSort({
          range: chosen,
          folders: aiSettings.sortFolders(),
          accounts: service.listAccounts().map((account) => account.id),
          redoBefore: null,
        });
      }
    }
    const state = categorizer.sortingHeldChanged();
    // Without a key nothing starts, so there is nothing to record.
    if (starting && state.ai.configured) {
      recordAction("sorting", chosen ? `Started sorting your mail (${rangeLabel(chosen)})` : "Started sorting your mail");
    }
    return state;
  });
  handle(IPC.categoriesSortEstimate, async (request: unknown) => {
    const parsed = sortEstimateRequestSchema.parse(request);
    const range = parsed?.range ?? DEFAULT_RANGE;
    const folders = parsed?.folders ?? aiSettings.sortFolders();
    const provider = aiSettings.sortProvider();
    const model = aiSettings.sortModel();
    const [pricePerMillion, count] = await Promise.all([
      sortPrices.perMillion(provider, model),
      service.sortCount(range, folders, parsed?.redo ?? false),
    ]);
    return sortEstimate({ count, folders, range, categories: categorizer.state().categories, provider, model, pricePerMillion });
  });
  handle(IPC.categoriesSetCompletion, (settings: unknown) => {
    aiSettings.setCompletion(completionSettingsSchema.parse(settings));
    return categorizer.state();
  });
  handle(IPC.completionSuggest, (request: unknown) => completer.suggest(completionRequestSchema.parse(request)));
  handle(IPC.aiRequestApply, (request: unknown) => {
    const { patch, errors } = readAiRequestPatch(settingsEditSchema.shape.aiRequest.unwrap().parse(request));
    if (errors.length > 0) throw new Error(errors.join(" "));
    return aiRequest.apply(patch);
  });
  handle(IPC.categoriesTest, (request: unknown) => {
    const { purpose, model } = testModelSchema.parse(request);
    return categorizer.testModel(purpose, model);
  });
  handle(IPC.categoriesReclassify, (options: unknown) => {
    const parsed = reclassifySchema.parse(options);
    const range = parsed?.range ?? DEFAULT_RANGE;
    // Asking for more than the setup guide chose is also a yes to sorting that much from now on.
    aiSettings.setSortBound(widenedBound(aiSettings.sortBound(), range));
    categorizer.startSort({
      range,
      folders: parsed?.folders ?? [...SORT_FOLDERS],
      accounts: service.listAccounts().map((account) => account.id),
      redoBefore: parsed?.unsortedOnly ? null : Date.now(),
    });
    recordAction("sorting", `${parsed?.unsortedOnly ? "Sorting unsorted mail" : "Sorting mail again"} (${rangeLabel(range)})`);
  });
  handle(IPC.categoriesStopSorting, () => {
    if (categorizer.stopSort()) recordAction("sorting", "Stopped sorting stored mail");
    return categorizer.state();
  });
  handle(IPC.categoriesAssign, (request: unknown) => {
    const { threads, categoryId, ref, via } = assignCategorySchema.parse(request);
    categorizer.assign(threads, categoryId);
    const name = categorizer.state().categories.find((category) => category.id === categoryId)?.name;
    const count = threads.length === 1 ? "a conversation" : `${threads.length} conversations`;
    const by = via === "cli" ? " via CLI" : "";
    recordAction("categories", `${name ? `Moved ${count} to ${name}` : `Took ${count} out of any category`}${by}`, "", { ref });
  });
  handle(IPC.threadsMerge, (request: unknown) => service.mergeThreads(mergeThreadsSchema.parse(request)));
  handle(IPC.threadsSplit, (request: unknown) => service.splitThreads(splitThreadsSchema.parse(request)));
  handle(IPC.threadsRevert, (change: unknown) => service.revertThreadLinks(threadLinkChangeSchema.parse(change)));
  handle(IPC.snoozeList, () => snoozes.list());
  handle(IPC.snoozeRows, () => service.conversations(snoozes.list(), SNOOZE_MAIL));
  handle(IPC.snoozeSet, (targets: unknown, until: unknown) => snoozes.set(snoozeTargetsSchema.parse(targets), snoozeUntilSchema.parse(until)));
  handle(IPC.snoozeClear, (targets: unknown) => snoozes.clear(snoozeTargetsSchema.parse(targets)));
  handle(IPC.snoozeSeen, (targets: unknown) => snoozes.seen(snoozeTargetsSchema.parse(targets)));
  handle(IPC.snoozeRevert, (change: unknown) => {
    snoozes.revert(snoozeChangeSchema.parse(change));
    void snoozes.check(); // Its time may have passed meanwhile.
  });
  handle(IPC.sendersTrusted, () => trusted.list());
  handle(IPC.sendersTrust, (email: unknown) => trusted.add(senderEmail.parse(email)));
  handle(IPC.sendersUntrust, (email: unknown) => trusted.remove(senderEmail.parse(email)));
  handle(IPC.composeLibraryGet, () => composeLibrary.get());
  handle(IPC.composeLibrarySet, (value: unknown) => composeLibrary.set(composeLibrarySchema.parse(value)));
  handle(IPC.draftsList, () => drafts.list());
  const publishDrafts = () => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC.draftsChanged);
  };
  /**
   * Has the lists read again, so a sent message shows in its conversation without waiting for the next
   * check. Outlook files it a moment after accepting it, so they are read a second time.
   */
  const publishSent = () => {
    const publish = () => {
      for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC.mailChanged);
    };
    publish();
    setTimeout(publish, SENT_RECHECK_MS);
  };
  const draftVersion = z.string().nullable().optional();
  handle(IPC.draftsSave, (draft: unknown, expected: unknown, by: unknown) => {
    const list = drafts.save(savedDraftSchema.parse(draft), draftVersion.parse(expected), z.literal("cli").optional().parse(by ?? undefined));
    publishDrafts();
    return list;
  });
  handle(IPC.draftsVersions, () => drafts.versionInfos());
  handle(IPC.draftsRestore, (id: unknown, versionId: unknown, expected: unknown) => {
    const result = drafts.restore(draftIdSchema.parse(id), z.string().max(40).parse(versionId), z.string().optional().parse(expected ?? undefined));
    publishDrafts();
    return { drafts: drafts.list(), ...result };
  });
  handle(IPC.draftsDelete, (id: unknown, expected: unknown) => {
    const list = drafts.remove(draftIdSchema.parse(id), draftVersion.parse(expected));
    publishDrafts();
    return list;
  });
  handle(IPC.prefsGet, () => prefs.get());
  /** Tells every other window of a change, so each keeps showing what is saved. The window that made it already has it. */
  const publishPrefs = (from: IpcMainInvokeEvent) => {
    const saved = prefs.get();
    for (const window of BrowserWindow.getAllWindows()) {
      if (window.webContents !== from.sender) window.webContents.send(IPC.prefsChanged, saved);
    }
  };
  handleFrom(IPC.prefsSet, (event, patch: unknown) => {
    prefs.set(uiPrefsPatchSchema.parse(patch));
    publishPrefs(event);
  });
  handleFrom(IPC.prefsImportLegacy, (event, legacy: unknown) => {
    const saved = prefs.importLegacy(legacyPrefsSchema.parse(legacy));
    publishPrefs(event);
    return saved;
  });
  handle(IPC.logosGet, (requests: unknown) => logos.get(logoRequestsSchema.parse(requests)));
  handle(IPC.logosSettings, () => logoSettings.get());
  handle(IPC.logosSetSettings, (settings: unknown) => logoSettings.set(logoSettingsSchema.parse(settings)));
  handle(IPC.notificationsGet, () => notificationSettings.get());
  handle(IPC.notificationsSet, (settings: unknown) => {
    const saved = notificationSettings.set(notificationSettingsSchema.parse(settings));
    void notifier.check(true); // The Dock badge and what counts as new follow the change at once.
    return saved;
  });
  handle(IPC.notificationsTest, () => notifier.test());
  handle(IPC.notificationsOpenSystemSettings, () => openNotificationSettings());
  handle(IPC.offlineGet, () => offlineSettings.get());
  handle(IPC.offlineSet, (settings: unknown) => {
    const before = offlineSettings.get();
    const saved = offlineSettings.set(offlineSettingsSchema.parse(settings));
    service.offlineChanged(saved); // A new limit applies, and more folders or a longer look-back start downloading at once.
    if (saved.downloadOlder !== before.downloadOlder) {
      // On: the older mail starts downloading now. Off: a download under way stops at its next step, and nothing stored is removed.
      if (saved.downloadOlder) void history.run();
      // A sort that reaches back looks again: it can end now, or has older mail to wait for.
      categorizer.resume(true);
      recordInfo("sync", saved.downloadOlder ? "Started downloading older mail" : "Stopped downloading older mail", saved.downloadOlder ? "" : "The mail already downloaded stays on this computer.");
    }
    return saved;
  });
  handle(IPC.updatesState, () => updater.state());
  handle(IPC.updatesCheck, () => updater.check(true));
  handle(IPC.updatesDownload, () => updater.download());
  handle(IPC.updatesInstall, () => updater.restartAndInstall());
  handle(IPC.updatesDismiss, (version: unknown) => updater.dismiss(z.string().min(1).max(64).parse(version)));
  handle(IPC.updatesGet, () => updater.settings());
  handle(IPC.updatesSet, (settings: unknown) => updater.setSettings(updateSettingsSchema.parse(settings)));
  handle(IPC.openExternal, (url: unknown) => openExternal(z.string().parse(url)));
  handle(IPC.defaultMailGet, () => defaultMail.state());
  handle(IPC.defaultMailSet, (isDefault: unknown) => defaultMail.set(z.boolean().parse(isDefault)));
  handle(IPC.defaultMailTake, () => defaultMail.take());
  handleFrom(IPC.extensions, (event, input: unknown) => {
    if (event.senderFrame !== event.sender.mainFrame) throw new Error("Only the MiniMail window can manage tabs.");
    return options.extensions.handle(extensionRequest.parse(input));
  });
  handle(IPC.mentionApps, () => mention.apps());
  handle(IPC.mentionOpen, (request: unknown) => {
    const { app, messageIds } = mentionRequestSchema.parse(request);
    return mention.open(app, messageIds);
  });
  handle(IPC.mentionSearch, (request: unknown) => {
    const { app, query } = mentionSearchRequestSchema.parse(request);
    return mention.search(app, query);
  });

  handle(IPC.mentionQuote, (request: unknown) => {
    const { app, text, draftId } = mentionQuoteRequestSchema.parse(request);
    return mention.quote(app, text, draftId);
  });

  handle(IPC.eventsList, () => journal.list());
  handle(IPC.eventsMarkDone, () => journal.markErrorsDone());
  handle(IPC.cliGet, () => cli.state());
  // The controller records what changed (turned on or off, the skill for an agent), which says more than the channel name.
  handle(IPC.cliSet, (settings: unknown) => cli.set(cliSettingsSchema.parse(settings)));
  handle(IPC.eventsOpenLog, () => openLog());
  // The page tells the CLI's bridge that it is listening, and answers what the CLI asked of it.
  ipcMain.on(IPC.cliPageReady, (event) => {
    try {
      assertTrustedSender(event as unknown as IpcMainInvokeEvent, rendererUrl);
      pageBridge.pageReady();
    } catch (error) {
      reportError("cli", "Could not accept the page's announcement", error);
    }
  });
  ipcMain.on(IPC.cliPageReply, (event, reply: unknown) => {
    try {
      assertTrustedSender(event as unknown as IpcMainInvokeEvent, rendererUrl);
      pageBridge.reply(pageReplySchema.parse(reply));
    } catch (error) {
      reportError("cli", "Could not read the page's answer to the CLI", error);
    }
  });
  // One-way: the page reports and moves on. A malformed report is itself worth knowing about.
  ipcMain.on(IPC.eventsReport, (event, report: unknown) => {
    try {
      assertTrustedSender(event as unknown as IpcMainInvokeEvent, rendererUrl);
      journal.record(eventReportSchema.parse(report));
    } catch (error) {
      reportError("events", "Could not record an event from the page", error);
    }
  });
}

/** Sends changed events to every window; used as the journal's `onChange`. */
export function publishEvents(changed: AppEvent[]): void {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(IPC.eventsChanged, changed);
}
