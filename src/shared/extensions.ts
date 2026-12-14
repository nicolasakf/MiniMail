import { z } from "zod";
import { AI_PROVIDERS } from "./ai-providers";
import { MENTION_APP_IDS } from "./mention";

/** Only reversible, per-message operations. Keep this an allowlist when MailAction grows. */
export const extensionActions = ["pin", "unpin", "markRead", "markUnread", "archive", "unarchive", "trash", "spam"] as const;
export const extensionActionSchema = z.enum(extensionActions);
export type ExtensionAction = z.infer<typeof extensionActionSchema>;
export const extensionLabels: Record<ExtensionAction, string> = {
  pin: "Pin", unpin: "Unpin", markRead: "Mark as read", markUnread: "Mark as unread",
  archive: "Archive", unarchive: "Move to Inbox", trash: "Move to Trash", spam: "Move to Spam",
};

const name = z.string().trim().min(1).refine((key) => !Object.hasOwn(Object.prototype, key), "Use a unique field name");
const description = z.string().trim().min(1).optional();

export const extractScalar = z.enum(["string", "number", "boolean"]);
export type ExtractScalar = z.infer<typeof extractScalar>;

export const extractLeafField = z.union([
  extractScalar,
  z.object({ type: extractScalar, description }).strict(),
  z.object({ type: z.literal("enum"), values: z.array(z.string().trim().min(1)).nonempty(), description }).strict(),
]);
export type ExtractLeafField = z.infer<typeof extractLeafField>;

export const extractArrayItem = z.union([
  extractScalar,
  z.object({ type: z.literal("enum"), values: z.array(z.string().trim().min(1)).nonempty() }).strict(),
  z.object({
    type: z.literal("object"),
    fields: z.record(name, extractLeafField).refine((items) => Object.keys(items).length > 0),
  }).strict(),
]);
export type ExtractArrayItem = z.infer<typeof extractArrayItem>;

export const extractField = z.union([
  extractLeafField,
  z.object({ type: z.literal("array"), items: extractArrayItem, description }).strict(),
]);
export type ExtractField = z.infer<typeof extractField>;

export const aiCondition = z.object({
  task: name,
  choice: z.array(name).nonempty(),
  minConfidence: z.number().min(0).max(1).optional(),
}).strict();
export type AiCondition = z.infer<typeof aiCondition>;

const task = z.object({
  id: name,
  instructions: z.string().trim().min(1),
  input: z.enum(["snippet", "body", "body+attachments"]).default("snippet"),
  /** Optional dependency on a choice task; when unmet, the task is skipped without billing. */
  when: aiCondition.optional(),
  /** Synthetic results by sample id for preview. */
  examples: z.record(z.string(), z.json()).optional(),
}).strict();

export const aiTask = z.discriminatedUnion("kind", [
  task.extend({ kind: z.literal("choice"), criteria: z.record(name, z.string().trim().min(1)).refine((items) => Object.keys(items).length > 0) }),
  task.extend({ kind: z.literal("extract"), fields: z.record(name, extractField).refine((items) => Object.keys(items).length > 0) }),
  task.extend({ kind: z.literal("text") }),
]);
export type AiTask = z.infer<typeof aiTask>;

const route = z.object({ id: name, provider: z.enum(AI_PROVIDERS), model: z.string() });
const aiGrant = route.extend({
  mode: z.enum(["manual", "new", "all"]),
  /** Optional ISO date or lookback override limiting historical scans for `all`. */
  since: z.string().trim().min(1).optional(),
}).strict();
export type AiGrant = z.infer<typeof aiGrant>;
export type AiRoute = z.infer<typeof route> & { available: boolean };
export type AiResult =
  | { status: "ready"; value: unknown }
  | { status: "off" | "idle" | "waiting" | "pending" | "error" | "unavailable" | "skipped" };

export const lookbackSchema = z.string().trim().regex(/^(all|\d+[dwmy]|\d{4}-\d{2}-\d{2})$/, "Use 'all', N[d|w|m|y] (e.g. '1y'), or YYYY-MM-DD");

const manifest = z.object({
  apiVersion: z.literal(1),
  name: z.string().trim().min(1),
  icon: z.string().regex(/^[A-Z][a-zA-Z0-9]*$/),
  folders: z.array(z.enum(["inbox", "archive", "sent", "spam", "trash"])).nonempty(),
  query: z.string().default(""),
  /** Union (OR) of search queries; combined with `query` if both are set. */
  queries: z.array(z.string().trim().min(1)).default([]),
  /** Exclusion queries; matching messages are omitted. */
  exclude: z.array(z.string().trim().min(1)).default([]),
  /** Optional lookback window (e.g. "1y", "90d", "2025-01-01", "all"). */
  lookback: lookbackSchema.optional(),
  exchangeRates: z.boolean().optional(),
  ai: z.array(aiTask).default([]),
  readBody: z.boolean().default(false),
  /** When false, body is supplied only to AI tasks and omitted from render() input for speed. Defaults to true when readBody is true. */
  bodyInScript: z.boolean().optional(),
  downloadBody: z.boolean().default(false),
  /** Gate automatic body downloads on a choice AI task (e.g. Jev triage) so non-matching mail is not fetched. */
  downloadBodyWhen: aiCondition.optional(),
  /** Opt-in access to screened plain text extracted from safe attachments (PDF, Office, CSV/text). */
  readAttachments: z.boolean().default(false),
  background: z.boolean().default(false),
  /** Optional daily local check (`onSchedule`) while MiniMail is awake; requires background. */
  schedule: z.union([z.literal("daily"), z.literal(false)]).optional(),
  notifications: z.boolean().default(false),
  actions: z.array(extensionActionSchema).default([]),
  backgroundActions: z.array(extensionActionSchema).default([]),
}).strict();

function validCondition(m: z.infer<typeof manifest>, cond: AiCondition, selfId?: string): boolean {
  if (selfId && cond.task === selfId) return false;
  const target = m.ai.find((t) => t.id === cond.task);
  if (!target || target.kind !== "choice") return false;
  return cond.choice.every((c) => Object.hasOwn(target.criteria, c));
}

function hasCycle(tasks: readonly AiTask[]): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const walk = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    const next = byId.get(id)?.when?.task;
    if (next && walk(next)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return tasks.some((t) => walk(t.id));
}

export const extensionManifest = manifest
  .refine((m) => !m.downloadBody || m.readBody, {
    message: "downloadBody requires readBody", path: ["downloadBody"],
  })
  .refine((m) => !m.downloadBodyWhen || m.downloadBody, {
    message: "downloadBodyWhen requires downloadBody", path: ["downloadBodyWhen"],
  })
  .refine((m) => !m.downloadBodyWhen || validCondition(m, m.downloadBodyWhen), {
    message: "downloadBodyWhen must reference a choice task and valid criteria", path: ["downloadBodyWhen"],
  })
  .refine((m) => m.readBody || m.ai.every((t) => t.input === "snippet"), {
    message: "AI on message text requires readBody", path: ["ai"],
  })
  .refine((m) => m.readAttachments || m.ai.every((t) => t.input !== "body+attachments"), {
    message: "AI on attachments requires readAttachments", path: ["ai"],
  })
  .refine((m) => m.schedule !== "daily" || m.background, {
    message: "schedule requires background", path: ["schedule"],
  })
  .refine((m) => new Set(m.ai.map((t) => t.id)).size === m.ai.length, {
    message: "Each AI task needs its own id", path: ["ai"],
  })
  .refine((m) => m.ai.every((t) => !t.when || validCondition(m, t.when, t.id)), {
    message: "AI task `when` must reference a choice task and valid criteria", path: ["ai"],
  })
  .refine((m) => !hasCycle(m.ai), {
    message: "AI task dependencies cannot form a cycle", path: ["ai"],
  });
export type ExtensionManifest = z.infer<typeof extensionManifest>;

export const grantsSchema = manifest
  .pick({ readBody: true, downloadBody: true, readAttachments: true, background: true, notifications: true, actions: true, backgroundActions: true })
  .extend({
    schedule: z.boolean().default(false),
    ai: z.array(aiGrant).default([]),
  });
export type ExtensionGrants = z.infer<typeof grantsSchema>;

/** The two bulk choices in Review. No access changes until main validates and installs the previewed revision. */
export function tabPermissions(view: Pick<ExtensionView, "manifest" | "routes">, allow: boolean): ExtensionGrants {
  if (!allow) return grantsSchema.parse({});
  const { manifest, routes } = view;
  return {
    readBody: manifest.readBody,
    downloadBody: manifest.downloadBody,
    readAttachments: manifest.readAttachments,
    background: manifest.background,
    schedule: manifest.background && manifest.schedule === "daily",
    notifications: manifest.background && manifest.notifications,
    actions: [...new Set(manifest.actions)],
    backgroundActions: manifest.background ? [...new Set(manifest.backgroundActions)] : [],
    ai: manifest.ai.flatMap(({ id }) => {
      const route = routes.find((item) => item.id === id && item.available);
      return route ? [{ id, provider: route.provider, model: route.model, mode: "all" as const }] : [];
    }),
  };
}

export const formValuesSchema = z.record(z.string(), z.union([z.string(), z.boolean()]));
export type FormValues = z.infer<typeof formValuesSchema>;

const id = z.string().uuid();
export const extensionRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("list"), checkDrafts: z.boolean().optional() }),
  z.object({ kind: z.literal("start"), app: z.enum(MENTION_APP_IDS), id: id.optional() }),
  z.object({ kind: z.literal("preview"), id, event: z.string().optional(), values: formValuesSchema.optional() }),
  z.object({ kind: z.literal("install"), id, revision: z.string(), grants: grantsSchema }),
  z.object({ kind: z.literal("disable"), id }),
  z.object({ kind: z.literal("remove"), id }),
  z.object({ kind: z.literal("render"), id, event: z.string().optional(), values: formValuesSchema.optional(), retry: z.boolean().optional() }),
  z.object({ kind: z.literal("leave"), id }),
  z.object({ kind: z.literal("infer"), id, revision: z.string(), message: z.string(), task: name }).strict(),
  z.object({ kind: z.literal("pauseAI"), id }),
  z.object({ kind: z.literal("resumeAI"), id }),
  z.object({ kind: z.literal("retryAI"), id }),
  z.object({ kind: z.literal("clearCache"), id }),
  z.object({ kind: z.literal("resetState"), id }),
  z.object({ kind: z.literal("open"), id, message: z.string() }),
  z.object({ kind: z.literal("act"), id, message: z.string(), action: extensionActionSchema }),
]);
export type ExtensionRequest = z.infer<typeof extensionRequest>;

export interface AiProgress {
  pending: number;
  running: number;
  ready: number;
  failed: number;
  skipped: number;
  paused: boolean;
  total: number;
}

export interface AiEstimate {
  taskId: string;
  matched: number;
  missingText: number;
  gatedBy?: string;
  /** Estimated maximum cost in US dollars for all matching messages, or null if pricing is unavailable. */
  estimatedMaxUsd: number | null;
}

export interface PreviewStats {
  matched: number;
  stored: number;
  withBody: number;
  missingBody: number;
  withAttachments: number;
}

export interface ExtensionInfo {
  id: string;
  name: string;
  icon: string;
  installed: boolean;
  enabled: boolean;
  draft: boolean;
  /** A draft folder normally remains after installation. Only a different revision is an update. */
  draftStatus?: "changed" | "unreadable";
  downloading: number;
  badge: number;
  problem?: string;
}

export interface ExtensionView {
  manifest: ExtensionManifest;
  revision: string;
  html: string;
  css: string;
  count: number;
  coverage: string;
  grants: ExtensionGrants;
  routes: AiRoute[];
  aiProgress?: AiProgress;
  previewStats?: PreviewStats;
  estimates?: AiEstimate[];
  previewError?: string;
}

export interface ExtensionReply {
  tabs: ExtensionInfo[];
  selected?: string;
  view?: ExtensionView;
}
