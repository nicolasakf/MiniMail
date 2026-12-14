/**
 * The fields a person may add to MiniMail's AI requests, by hand in the `aiRequest` section of `settings.json`
 * or through `minimail settings edit`. There is one entry per job (`sorting`, `features`, `completion`) and one
 * per custom sidebar tab (`tabs.<id>`), whose fields win over the ones it inherits.
 *
 * The fields tune a request and route it. They never say what is sent, what shape the answer has, where
 * the request goes or which key pays for it, and they never turn zero data retention off.
 */

export const AI_REQUEST_FEATURES = ["sorting", "features", "completion"] as const;
export type AiRequestFeature = (typeof AI_REQUEST_FEATURES)[number];

export const REASONING_EFFORTS = ["provider-default", "none", "minimal", "low", "medium", "high", "xhigh"] as const;

export interface AiRequestFields {
  temperature?: number;
  topP?: number;
  topK?: number;
  maxOutputTokens?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  seed?: number;
  stopSequences?: string[];
  reasoning?: (typeof REASONING_EFFORTS)[number];
  /** By namespace (`gateway`, `openrouter`, `typesafe`, `openai`, ...), passed on as written. */
  providerOptions?: Record<string, Record<string, unknown>>;
}

export type AiRequestField = keyof AiRequestFields;

export interface AiRequestConfig {
  sorting: AiRequestFields;
  features: AiRequestFields;
  completion: AiRequestFields;
  tabs: Record<string, AiRequestFields>;
}

/** A change: a field set to null is removed, as is a whole entry set to null. `providerOptions` is replaced whole. */
export type AiRequestEntryPatch = Partial<{ [Key in AiRequestField]: AiRequestFields[Key] | null }>;
export type AiRequestPatch = Partial<Record<AiRequestFeature, AiRequestEntryPatch | null>> & {
  tabs?: Record<string, AiRequestEntryPatch | null>;
};

export function emptyAiRequest(): AiRequestConfig {
  return { sorting: {}, features: {}, completion: {}, tabs: {} };
}

/** The OpenAI-style names of the same fields. */
const ALIASES: Record<string, AiRequestField> = {
  top_p: "topP",
  top_k: "topK",
  max_tokens: "maxOutputTokens",
  max_completion_tokens: "maxOutputTokens",
  max_output_tokens: "maxOutputTokens",
  presence_penalty: "presencePenalty",
  frequency_penalty: "frequencyPenalty",
  stop: "stopSequences",
  stop_sequences: "stopSequences",
  reasoning_effort: "reasoning",
  provider_options: "providerOptions",
};

const number = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value);
const integer = (value: unknown): boolean => Number.isSafeInteger(value);
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

const CHECKS: Record<AiRequestField, [(value: unknown) => boolean, string]> = {
  temperature: [number, "a number"],
  topP: [number, "a number"],
  topK: [integer, "a whole number"],
  maxOutputTokens: [(value) => integer(value) && (value as number) > 0, "a whole number above 0"],
  presencePenalty: [number, "a number"],
  frequencyPenalty: [number, "a number"],
  seed: [integer, "a whole number"],
  stopSequences: [(value) => Array.isArray(value) && value.every((item) => typeof item === "string"), "a list of strings"],
  reasoning: [(value) => REASONING_EFFORTS.includes(value as never), `one of ${REASONING_EFFORTS.join(", ")}`],
  providerOptions: [(value) => isObject(value) && Object.values(value).every(isObject), "an object of objects, one per provider"],
};

/** The field a written name stands for, or null when it is none of them. */
export function aiRequestField(name: string): AiRequestField | null {
  if (Object.hasOwn(CHECKS, name)) return name as AiRequestField;
  return Object.hasOwn(ALIASES, name) ? ALIASES[name]! : null;
}

/** Every way a field may be written. */
export function namesOfAiRequestField(field: AiRequestField): string[] {
  return [field, ...Object.keys(ALIASES).filter((alias) => ALIASES[alias] === field)];
}

/**
 * Keys that may not appear inside a provider's options, compared without case, `_` or `-`: some
 * providers copy their options straight into the request body, where these would replace what MiniMail
 * sends, read, or relies on.
 */
const RESERVED = new Set([
  // What is sent.
  "model", "prompt", "system", "messages", "input", "instructions", "state", "questions", "previousresponseid", "conversation",
  // What comes back.
  "output", "outputschema", "responseformat", "stream", "streamoptions", "n", "modalities",
  // What the model may do.
  "tools", "toolchoice", "functions", "functioncall", "plugins", "websearchoptions",
  // Where it goes, who pays, what is kept.
  "headers", "apikey", "baseurl", "byok", "extrabody", "store",
  // How long it waits and how often it asks again.
  "maxretries", "abortsignal", "timeout",
]);

const plain = (key: string): string => key.toLowerCase().replace(/[_-]/g, "");

function readProviderOptions(value: Record<string, Record<string, unknown>>, sorting: boolean, at: string, problems: string[]) {
  const namespaces: [string, Record<string, unknown>][] = [];
  for (const [namespace, options] of Object.entries(value)) {
    const kept = Object.entries(options).filter(([key, entry]) => {
      const name = plain(key);
      let reason: string | null = null;
      if (RESERVED.has(name)) reason = "MiniMail sets this itself";
      else if (name === "zerodataretention" && entry !== true) reason = "zero data retention stays on";
      else if (sorting && name === "models") reason = "sorting uses one model: its cost estimate prices that one";
      if (reason) problems.push(`${at}.${namespace}.${key}: ${reason}.`);
      return !reason;
    });
    if (kept.length > 0) namespaces.push([namespace, Object.fromEntries(kept)]);
  }
  return namespaces.length > 0 ? Object.fromEntries(namespaces) : undefined;
}

export interface ReadFieldsOptions {
  /** Where the entry is, for the messages. */
  at: string;
  /** A sorting model is asked typed questions: only `providerOptions` reaches it. */
  sorting?: boolean;
}

/** The usable fields of one entry, and what is wrong with the rest, which is left out. */
export function readAiRequestFields(raw: unknown, { at, sorting = false }: ReadFieldsOptions): { fields: AiRequestFields; problems: string[] } {
  const problems: string[] = [];
  const fields: Record<string, unknown> = {};
  if (raw === undefined || raw === null) return { fields: {}, problems };
  if (!isObject(raw)) return { fields: {}, problems: [`${at}: must be an object.`] };
  for (const [written, value] of Object.entries(raw)) {
    const field = aiRequestField(written);
    if (!field) {
      problems.push(`${at}.${written}: not a field MiniMail accepts. Provider-specific fields go inside providerOptions.`);
      continue;
    }
    if (sorting && field !== "providerOptions") {
      problems.push(`${at}.${written}: sorting models take providerOptions only.`);
      continue;
    }
    const given = field === "stopSequences" && typeof value === "string" ? [value] : value;
    const [check, expected] = CHECKS[field];
    if (!check(given)) {
      problems.push(`${at}.${written}: must be ${expected}.`);
      continue;
    }
    if (field === "providerOptions") {
      const options = readProviderOptions(given as Record<string, Record<string, unknown>>, sorting, `${at}.${written}`, problems);
      if (options) fields[field] = options;
    } else {
      fields[field] = given;
    }
  }
  return { fields: fields as AiRequestFields, problems };
}

/** `over` on top of `base`, field by field, and option by option inside each provider's options. */
export function mergeAiRequestFields(base: AiRequestFields, over: AiRequestFields): AiRequestFields {
  const merged: AiRequestFields = { ...base, ...over };
  if (base.providerOptions && over.providerOptions) {
    const namespaces = new Set([...Object.keys(base.providerOptions), ...Object.keys(over.providerOptions)]);
    merged.providerOptions = Object.fromEntries(
      [...namespaces].map((name) => [name, { ...base.providerOptions![name], ...over.providerOptions![name] }]),
    );
  }
  return merged;
}

/** The settings a change really touched, from the change asked for and the one that takes it back. */
export function aiRequestTouched(wanted: AiRequestPatch, back: AiRequestPatch): string[] {
  const touched: string[] = [];
  const entry = (path: string, to: AiRequestEntryPatch | null, from: AiRequestEntryPatch | null | undefined) => {
    if (to === null) {
      if (from) touched.push(path);
      return;
    }
    for (const [key, value] of Object.entries(to)) {
      if (JSON.stringify(value) !== JSON.stringify(from?.[key as AiRequestField] ?? null)) touched.push(`${path}.${key}`);
    }
  };
  for (const feature of AI_REQUEST_FEATURES) {
    const to = wanted[feature];
    if (to !== undefined) entry(`aiRequest.${feature}`, to, back[feature]);
  }
  for (const [id, to] of Object.entries(wanted.tabs ?? {})) entry(`aiRequest.tabs.${id}`, to, back.tabs?.[id]);
  return touched;
}
