import { z } from "zod";

import {
  AI_REQUEST_FEATURES,
  aiRequestField,
  readAiRequestFields,
  type AiRequestConfig,
  type AiRequestEntryPatch,
  type AiRequestFields,
  type AiRequestPatch,
} from "./ai-request";
import { MAX_NOTIFICATION_IDS, NOTIFY_FOLDERS, WHEN_OPEN_CHOICES, type AccountNotificationSettings, type NotificationSettings } from "./notifications";
import { formatShortcutText, parseShortcutText } from "./shortcut-text";
import { assignShortcut, resolveShortcuts, SHORTCUT_COMMANDS, type Shortcut, type ShortcutId, type ShortcutOverrides } from "./shortcuts";
import type { ColorMode, MailView, ShownFolder } from "./types";

/**
 * The settings the CLI may change, as one JSON shape that is both what `minimail settings` reads and what
 * `minimail settings edit --json` takes. Adding a setting the CLI can change is adding it here (schema,
 * snapshot, patch) and in the page's `applySettings`; there is no command per setting. What is not in
 * this shape cannot be changed through the CLI: its own settings, accounts, passwords and AI keys. `aiRequest` is the
 * one part that has no page in Settings.
 */

const SHORTCUT_IDS = SHORTCUT_COMMANDS.map((command) => command.id) as [ShortcutId, ...ShortcutId[]];
const COLOR_MODES = ["system", "light", "dark"] as const satisfies readonly ColorMode[];
const MAIL_VIEWS = ["category", "sender", "list"] as const satisfies readonly MailView[];
const SHOWN_FOLDERS = ["inbox", "archive", "trash", "spam"] as const satisfies readonly ShownFolder[];
const NOTIFICATION_CONTENT = ["full", "sender", "hidden"] as const;

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

const notificationFields = {
  enabled: z.boolean().describe("Whether new mail notifies."),
  folders: z.array(z.enum(NOTIFY_FOLDERS)).max(NOTIFY_FOLDERS.length).refine(unique, "A folder is listed twice"),
  categories: z.strictObject({
    mode: z.enum(["all", "only", "except"]),
    ids: z.array(z.string().min(1).max(64)).max(MAX_NOTIFICATION_IDS).refine(unique, "A category is listed twice"),
  }).describe("Which categories notify. Use IDs from minimail categories, or __none__ for uncategorized mail."),
  content: z.enum(NOTIFICATION_CONTENT),
  sound: z.boolean(),
  whenOpen: z.enum(WHEN_OPEN_CHOICES),
};

const accountNotifications = z.strictObject({
  enabled: notificationFields.enabled.nullable().optional(),
  folders: notificationFields.folders.nullable().optional(),
  categories: notificationFields.categories.nullable().optional(),
  content: notificationFields.content.nullable().optional(),
  sound: notificationFields.sound.nullable().optional(),
  whenOpen: notificationFields.whenOpen.nullable().optional(),
});

const aiEntry = z.record(z.string(), z.unknown()).nullable();

/** What `settings edit --json` takes. Every part is optional and only what is given changes. Anything else is refused. */
export const settingsEditSchema = z
  .strictObject({
    shortcuts: z
      .partialRecord(z.enum(SHORTCUT_IDS), z.string().nullable())
      .describe(
        'A command id (as `minimail settings` lists them) to its keys: "a", "shift+a", "cmd+shift+u", "f5", "d d" for a key pressed twice where the command allows it, "none" or null for no shortcut, "default" for the one MiniMail starts with. Whatever had those keys is left without.',
      )
      .optional(),
    appearance: z
      .strictObject({ colorMode: z.enum(COLOR_MODES).describe("The color mode: follow the system, or always light or dark.").optional() })
      .describe("How MiniMail looks.")
      .optional(),
    view: z
      .strictObject({
        view: z.enum(MAIL_VIEWS).describe("How the Inbox groups its mail.").optional(),
        unreadOnly: z.boolean().describe("Show only unread conversations.").optional(),
        shownFolders: z
          .array(z.enum(SHOWN_FOLDERS))
          .min(1)
          .max(SHOWN_FOLDERS.length)
          .refine(unique, "A folder is listed twice")
          .describe("The folders whose mail the Inbox list shows.")
          .optional(),
      })
      .describe("What the lists show.")
      .optional(),
    notifications: z
      .strictObject({
        enabled: notificationFields.enabled.optional(),
        folders: notificationFields.folders.optional(),
        categories: notificationFields.categories.optional(),
        content: notificationFields.content.optional(),
        sound: notificationFields.sound.optional(),
        whenOpen: notificationFields.whenOpen.optional(),
        dockBadge: z.boolean().describe("Show the number of unread Inbox messages on the Dock icon.").optional(),
        groupBursts: z.boolean().describe("Fold several messages that arrive together into one notification.").optional(),
        accounts: z.record(z.string().min(1).max(128), accountNotifications)
          .describe("Overrides keyed by the account ID from minimail accounts. Set a field to null to follow the default again.")
          .optional(),
      })
      .describe("Notification defaults and account overrides.")
      .optional(),
    aiRequest: z
      .strictObject({
        sorting: aiEntry.describe("Requests to the sorting model. Takes providerOptions only.").optional(),
        features: aiEntry.describe("Requests of the AI features, such as reading a verification code.").optional(),
        completion: aiEntry.describe("Requests of the composer's text completion.").optional(),
        tabs: z
          .record(z.string().min(1).max(128), aiEntry)
          .describe("Fields of one custom sidebar tab, keyed by its id (`readOnly.tabs`). They win over what the tab inherits: sorting for classification tasks, features for the others.")
          .optional(),
      })
      .describe(
        "Extra fields for MiniMail's AI requests. An entry takes temperature, topP, topK, maxOutputTokens, presencePenalty, frequencyPenalty, seed, stopSequences, reasoning (or their OpenAI names, such as top_p, max_tokens, reasoning_effort) and providerOptions, an object per provider passed on as written, such as {\"gateway\": {\"order\": [\"bedrock\"]}}. Null removes a field or a whole entry. providerOptions is replaced whole. Fields that set the model, the prompt, the answer's format, tools, keys or retries are refused, and zero data retention stays on.",
      )
      .optional(),
  })
  .describe("The settings the CLI may change. Give only what should change.");

export type SettingsEdit = z.infer<typeof settingsEditSchema>;
type NotificationPatch = NonNullable<SettingsEdit["notifications"]>;
type AccountNotificationPatch = z.infer<typeof accountNotifications>;
type NotificationSnapshot = Pick<NotificationSettings, keyof Omit<NotificationPatch, "accounts">>
  & { accounts: Record<string, Partial<Pick<AccountNotificationSettings, keyof AccountNotificationPatch>>> };

/** The JSON Schema of `settingsEditSchema`, for an agent that wants to know what it may send. */
export function settingsEditJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(settingsEditSchema) as Record<string, unknown>;
}

/** An edit once its shortcuts are read: what the page applies. */
export interface SettingsPatch {
  shortcuts?: Partial<Record<ShortcutId, Shortcut | null | "default">>;
  appearance?: { colorMode?: ColorMode };
  view?: { view?: MailView; unreadOnly?: boolean; shownFolders?: ShownFolder[] };
  notifications?: NotificationPatch;
  aiRequest?: AiRequestPatch;
}

/** One entry's change: values checked like a hand edit of the file, and null for what is removed. */
function readAiEntry(raw: Record<string, unknown> | null, at: string, sorting: boolean, errors: string[]): AiRequestEntryPatch | null {
  if (raw === null) return null;
  const removed: Record<string, null> = {};
  const given: Record<string, unknown> = {};
  for (const [written, value] of Object.entries(raw)) {
    const field = aiRequestField(written);
    if (value !== null) given[written] = value;
    else if (field) removed[field] = null;
    else errors.push(`${at}.${written}: not a field MiniMail accepts.`);
  }
  const { fields, problems } = readAiRequestFields(given, { at, sorting });
  errors.push(...problems);
  // An empty providerOptions asks for none.
  const options = Object.keys(given).some((written) => aiRequestField(written) === "providerOptions");
  return { ...removed, ...(options && !fields.providerOptions ? { providerOptions: null } : {}), ...fields } as AiRequestEntryPatch;
}

export function readAiRequestPatch(edit: NonNullable<SettingsEdit["aiRequest"]>): { patch: AiRequestPatch; errors: string[] } {
  const errors: string[] = [];
  const patch: AiRequestPatch = {};
  for (const feature of AI_REQUEST_FEATURES) {
    const raw = edit[feature];
    if (raw !== undefined) patch[feature] = readAiEntry(raw, `aiRequest.${feature}`, feature === "sorting", errors);
  }
  if (edit.tabs) {
    patch.tabs = Object.fromEntries(Object.entries(edit.tabs).map(([id, raw]) => [id, readAiEntry(raw, `aiRequest.tabs.${id}`, false, errors)]));
  }
  return { patch, errors };
}

/** Reads the shortcuts of a valid edit. The errors name the setting, for whoever wrote the JSON. */
export function resolveEdit(edit: SettingsEdit): { patch: SettingsPatch } | { errors: string[] } {
  const errors: string[] = [];
  const shortcuts: NonNullable<SettingsPatch["shortcuts"]> = {};
  for (const [id, text] of Object.entries(edit.shortcuts ?? {}) as [ShortcutId, string | null][]) {
    const lower = text?.trim().toLowerCase() ?? null;
    if (lower === null || lower === "none") shortcuts[id] = null;
    else if (lower === "default") shortcuts[id] = "default";
    else {
      const parsed = parseShortcutText(lower, SHORTCUT_COMMANDS.find((command) => command.id === id)?.confirmable === true);
      if ("error" in parsed) errors.push(`shortcuts.${id}: ${parsed.error}`);
      else shortcuts[id] = parsed.shortcut;
    }
  }
  const ai = edit.aiRequest ? readAiRequestPatch(edit.aiRequest) : null;
  errors.push(...(ai?.errors ?? []));
  if (errors.length > 0) return { errors };
  const patch: SettingsPatch = {
    ...(ai ? { aiRequest: ai.patch } : {}),
    ...(edit.shortcuts ? { shortcuts } : {}),
    ...(edit.appearance ? { appearance: edit.appearance } : {}),
    ...(edit.view ? { view: edit.view } : {}),
    ...(edit.notifications ? { notifications: edit.notifications } : {}),
  };
  return { patch };
}

/** What the main process knows of the settings the CLI may change. */
export interface SettingsSnapshot {
  /** The shortcuts the person changed from the defaults. */
  shortcuts: ShortcutOverrides;
  colorMode: ColorMode;
  view: { view: MailView; unreadOnly: boolean; shownFolders: ShownFolder[] };
  notifications: NotificationSnapshot;
  aiRequest: AiRequestConfig;
}

/** The notification fields editable through the settings command. Sender lists have their own commands. */
export function notificationValues(settings: NotificationSettings): NotificationSnapshot {
  const { enabled, folders, categories, content, sound, whenOpen, dockBadge, groupBursts } = settings;
  const accounts = Object.fromEntries(Object.entries(settings.accounts).flatMap(([id, own]) => {
    const { mutedSenders: _muted, ...values } = own;
    return Object.keys(values).length ? [[id, values]] : [];
  }));
  return { enabled, folders, categories, content, sound, whenOpen, dockBadge, groupBursts, accounts };
}

/** The settings in the shape `settings edit` takes: shortcuts as the keys they answer to now (null for none). */
export function valuesOf(snapshot: SettingsSnapshot): Record<string, unknown> {
  const resolved = resolveShortcuts(snapshot.shortcuts);
  return {
    shortcuts: Object.fromEntries(SHORTCUT_COMMANDS.map((command) => [command.id, resolved[command.id] ? formatShortcutText(resolved[command.id]!) : null])),
    appearance: { colorMode: snapshot.colorMode },
    view: snapshot.view,
    notifications: snapshot.notifications,
    aiRequest: snapshot.aiRequest,
  };
}

function aiRequestChanges(before: AiRequestConfig, patch: AiRequestPatch): SettingChange[] {
  const changes: SettingChange[] = [];
  const entry = (path: string, current: AiRequestFields, edit: AiRequestEntryPatch | null) => {
    if (edit === null) {
      if (Object.keys(current).length > 0) changes.push({ path, from: current, to: null });
      return;
    }
    for (const [key, to] of Object.entries(edit)) {
      const from = current[key as keyof AiRequestFields] ?? null;
      if (!same(from, to)) changes.push({ path: `${path}.${key}`, from, to });
    }
  };
  for (const feature of AI_REQUEST_FEATURES) {
    const edit = patch[feature];
    if (edit !== undefined) entry(`aiRequest.${feature}`, before[feature], edit);
  }
  for (const [id, edit] of Object.entries(patch.tabs ?? {})) entry(`aiRequest.tabs.${id}`, before.tabs[id] ?? {}, edit);
  return changes;
}

/** The shortcut changes once these are applied, one after another, as the Shortcuts page would. */
export function shortcutsAfter(overrides: ShortcutOverrides, changes: NonNullable<SettingsPatch["shortcuts"]>): ShortcutOverrides {
  let next: ShortcutOverrides = { ...overrides };
  for (const [id, value] of Object.entries(changes) as [ShortcutId, Shortcut | null | "default"][]) {
    if (value === "default") {
      next = { ...next };
      delete next[id];
    } else {
      next = assignShortcut(next, id, value);
    }
  }
  return next;
}

export interface SettingChange {
  /** Where it is in the JSON: `shortcuts.archive`, `view.unreadOnly`. */
  path: string;
  from: unknown;
  to: unknown;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

type AccountField = keyof AccountNotificationPatch;

/** Changes only the overrides named in the patch, leaving each account's other choices in place. */
export function notificationsAfter(settings: NotificationSettings, patch: NotificationPatch): NotificationSettings {
  const { accounts: edits, ...defaults } = patch;
  if (!edits) return { ...settings, ...defaults };
  const accounts = new Map(Object.entries(settings.accounts));
  for (const [id, changes] of Object.entries(edits)) {
    const own = new Map(Object.entries(accounts.get(id) ?? {}));
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) own.delete(key);
      else own.set(key, value);
    }
    if (own.size) accounts.set(id, Object.fromEntries(own));
    else accounts.delete(id);
  }
  return { ...settings, ...defaults, accounts: Object.fromEntries(accounts) };
}

export function notificationChanges(before: NotificationSnapshot, patch: NotificationPatch): { changes: SettingChange[]; undo: NotificationPatch } {
  const { accounts, ...defaults } = patch;
  const undo: NotificationPatch = {};
  const changes: SettingChange[] = [];
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    if (same(before[key], defaults[key])) continue;
    changes.push({ path: `notifications.${key}`, from: before[key], to: defaults[key] });
    Object.assign(undo, { [key]: before[key] });
  }
  const accountUndo = Object.entries(accounts ?? {}).flatMap(([id, edit]) => {
    const previous = Object.hasOwn(before.accounts, id) ? before.accounts[id] : undefined;
    const entries = (Object.keys(edit) as AccountField[]).flatMap((key) => {
      const from = previous?.[key] ?? null;
      const to = edit[key];
      if (same(from, to)) return [];
      changes.push({ path: `notifications.accounts.${id}.${key}`, from, to });
      return [[key, from] as const];
    });
    return entries.length ? [[id, Object.fromEntries(entries)] as const] : [];
  });
  if (accountUndo.length) undo.accounts = Object.fromEntries(accountUndo);
  return { changes, undo };
}

/**
 * What a patch would change, setting by setting. A shortcut that another command loses by it is a change too, since
 * it ends up without keys.
 */
export function changesOf(snapshot: SettingsSnapshot, patch: SettingsPatch): SettingChange[] {
  const before = valuesOf(snapshot) as { shortcuts: Record<string, string | null>; appearance: Record<string, unknown>; view: Record<string, unknown> };
  const changes: SettingChange[] = [];
  if (patch.shortcuts) {
    const after = valuesOf({ ...snapshot, shortcuts: shortcutsAfter(snapshot.shortcuts, patch.shortcuts) }) as { shortcuts: Record<string, string | null> };
    for (const command of SHORTCUT_COMMANDS) {
      const from = before.shortcuts[command.id] ?? null;
      const to = after.shortcuts[command.id] ?? null;
      if (!same(from, to)) changes.push({ path: `shortcuts.${command.id}`, from, to });
    }
  }
  for (const section of ["appearance", "view"] as const) {
    const given = (patch[section] ?? {}) as Record<string, unknown>;
    for (const [key, to] of Object.entries(given)) {
      const from = before[section][key];
      if (to !== undefined && !same(from, to)) changes.push({ path: `${section}.${key}`, from, to });
    }
  }
  if (patch.notifications) changes.push(...notificationChanges(snapshot.notifications, patch.notifications).changes);
  if (patch.aiRequest) changes.push(...aiRequestChanges(snapshot.aiRequest, patch.aiRequest));
  return changes;
}
