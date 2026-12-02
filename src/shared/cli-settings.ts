import { z } from "zod";

import { NOTIFY_FOLDERS, WHEN_OPEN_CHOICES } from "./notifications";
import { formatShortcutText, parseShortcutText } from "./shortcut-text";
import { assignShortcut, resolveShortcuts, SHORTCUT_COMMANDS, type Shortcut, type ShortcutId, type ShortcutOverrides } from "./shortcuts";
import type { ColorMode, MailView, ShownFolder } from "./types";

/**
 * The settings the CLI may change, as one JSON shape that is both what `minimail settings` reads and what
 * `minimail settings edit --json` takes. Adding a setting the CLI can change is adding it here (schema,
 * snapshot, patch) and in the page's `applySettings`; there is no command per setting. What is not in
 * this shape cannot be changed through the CLI: its own settings, accounts, passwords and AI keys.
 */

const SHORTCUT_IDS = SHORTCUT_COMMANDS.map((command) => command.id) as [ShortcutId, ...ShortcutId[]];
const COLOR_MODES = ["system", "light", "dark"] as const satisfies readonly ColorMode[];
const MAIL_VIEWS = ["category", "sender", "list"] as const satisfies readonly MailView[];
const SHOWN_FOLDERS = ["inbox", "archive", "trash", "spam"] as const satisfies readonly ShownFolder[];
const NOTIFICATION_CONTENT = ["full", "sender", "hidden"] as const;

const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;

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
        enabled: z.boolean().describe("The master switch for notifications of new mail.").optional(),
        folders: z.array(z.enum(NOTIFY_FOLDERS)).max(NOTIFY_FOLDERS.length).refine(unique, "A folder is listed twice").describe("The folders whose arriving mail notifies.").optional(),
        content: z.enum(NOTIFICATION_CONTENT).describe("What a notification shows of the message: everything, the sender only, or nothing.").optional(),
        sound: z.boolean().describe("Play the system sound with each notification.").optional(),
        whenOpen: z.enum(WHEN_OPEN_CHOICES).describe("What new mail does while MiniMail is the window in front: nothing, a toast, or the system notification.").optional(),
        dockBadge: z.boolean().describe("Show the number of unread Inbox messages on the Dock icon.").optional(),
        groupBursts: z.boolean().describe("Fold several messages that arrive together into one notification.").optional(),
      })
      .describe("The notification choices that apply to every account.")
      .optional(),
  })
  .describe("The settings the CLI may change. Give only what should change.");

export type SettingsEdit = z.infer<typeof settingsEditSchema>;

/** The JSON Schema of `settingsEditSchema`, for an agent that wants to know what it may send. */
export function settingsEditJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(settingsEditSchema) as Record<string, unknown>;
}

/** An edit once its shortcuts are read: what the page applies. */
export interface SettingsPatch {
  shortcuts?: Partial<Record<ShortcutId, Shortcut | null | "default">>;
  appearance?: { colorMode?: ColorMode };
  view?: { view?: MailView; unreadOnly?: boolean; shownFolders?: ShownFolder[] };
  notifications?: NonNullable<SettingsEdit["notifications"]>;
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
  if (errors.length > 0) return { errors };
  const patch: SettingsPatch = {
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
  notifications: NonNullable<SettingsEdit["notifications"]> & { enabled: boolean; folders: string[]; content: string; sound: boolean; whenOpen: string; dockBadge: boolean; groupBursts: boolean };
}

/** The settings in the shape `settings edit` takes: shortcuts as the keys they answer to now (null for none). */
export function valuesOf(snapshot: SettingsSnapshot): Record<string, unknown> {
  const resolved = resolveShortcuts(snapshot.shortcuts);
  return {
    shortcuts: Object.fromEntries(SHORTCUT_COMMANDS.map((command) => [command.id, resolved[command.id] ? formatShortcutText(resolved[command.id]!) : null])),
    appearance: { colorMode: snapshot.colorMode },
    view: snapshot.view,
    notifications: snapshot.notifications,
  };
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

/**
 * What a patch would change, setting by setting. A shortcut that another command loses by it is a change too, since
 * it ends up without keys.
 */
export function changesOf(snapshot: SettingsSnapshot, patch: SettingsPatch): SettingChange[] {
  const before = valuesOf(snapshot) as { shortcuts: Record<string, string | null>; appearance: Record<string, unknown>; view: Record<string, unknown>; notifications: Record<string, unknown> };
  const changes: SettingChange[] = [];
  if (patch.shortcuts) {
    const after = valuesOf({ ...snapshot, shortcuts: shortcutsAfter(snapshot.shortcuts, patch.shortcuts) }) as { shortcuts: Record<string, string | null> };
    for (const command of SHORTCUT_COMMANDS) {
      const from = before.shortcuts[command.id] ?? null;
      const to = after.shortcuts[command.id] ?? null;
      if (!same(from, to)) changes.push({ path: `shortcuts.${command.id}`, from, to });
    }
  }
  for (const section of ["appearance", "view", "notifications"] as const) {
    const given = (patch[section] ?? {}) as Record<string, unknown>;
    for (const [key, to] of Object.entries(given)) {
      const from = before[section][key];
      if (to !== undefined && !same(from, to)) changes.push({ path: `${section}.${key}`, from, to });
    }
  }
  return changes;
}
