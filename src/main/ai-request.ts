import {
  AI_REQUEST_FEATURES,
  aiRequestField,
  emptyAiRequest,
  mergeAiRequestFields,
  namesOfAiRequestField,
  readAiRequestFields,
  type AiRequestConfig,
  type AiRequestEntryPatch,
  type AiRequestFeature,
  type AiRequestField,
  type AiRequestFields,
  type AiRequestPatch,
} from "@shared/ai-request";

import { reportError } from "./events";
import type { SettingsSection } from "./settings-file";

const VERSION = 1;

type Raw = Record<string, unknown>;

const isObject = (value: unknown): value is Raw => !!value && typeof value === "object" && !Array.isArray(value);

/**
 * The `aiRequest` section of `settings.json`. It is written by hand as much as by the CLI, so it is read
 * again for every request, what cannot be used is left out and said once in the Log, and a change made
 * here keeps whatever else the person wrote. A `settings.json` without the section adds nothing.
 */
export class AiRequestStore {
  private seen: string | null = null;
  private config: AiRequestConfig = emptyAiRequest();

  constructor(private readonly section: SettingsSection) {}

  /** Everything that applies, by entry. */
  snapshot(): AiRequestConfig {
    this.refresh();
    return structuredClone(this.config);
  }

  for(feature: AiRequestFeature): AiRequestFields {
    this.refresh();
    return this.config[feature];
  }

  /** The fields of one tab's request: what it inherits from `feature`, with the tab's own on top. */
  forTab(tab: string, feature: "sorting" | "features"): AiRequestFields {
    this.refresh();
    const own = Object.hasOwn(this.config.tabs, tab) ? this.config.tabs[tab]! : {};
    // A tab's own fields follow the sorting rules too when its task is asked of the sorting model.
    const usable = feature === "sorting" ? readAiRequestFields({ providerOptions: own.providerOptions }, { at: "", sorting: true }).fields : own;
    return mergeAiRequestFields(this.config[feature], usable);
  }

  /** Makes the named changes and returns the change that takes them back. */
  apply(patch: AiRequestPatch): AiRequestPatch {
    this.refresh();
    const raw = this.section.read();
    if (isObject(raw) && typeof raw.version === "number" && raw.version > VERSION) {
      throw new Error("The AI request fields were saved by a newer version of MiniMail, so this change was not saved");
    }
    const next: Raw = { ...(isObject(raw) ? structuredClone(raw) : {}), version: VERSION };
    const undo: AiRequestPatch = {};

    const change = (holder: Raw, name: string, before: AiRequestFields, edit: AiRequestEntryPatch | null): AiRequestEntryPatch | null => {
      if (edit === null) {
        delete holder[name];
        return Object.keys(before).length > 0 ? before : null;
      }
      const entry: Raw = isObject(holder[name]) ? { ...(holder[name] as Raw) } : {};
      const back: Raw = {};
      for (const [written, value] of Object.entries(edit)) {
        const field = aiRequestField(written) as AiRequestField;
        back[field] = before[field] ?? null;
        for (const other of namesOfAiRequestField(field)) delete entry[other];
        if (value !== null) entry[field] = value;
      }
      if (Object.keys(entry).length > 0) holder[name] = entry;
      else delete holder[name];
      return back as AiRequestEntryPatch;
    };

    for (const feature of AI_REQUEST_FEATURES) {
      const edit = patch[feature];
      if (edit === undefined) continue;
      undo[feature] = change(next, feature, this.config[feature], edit);
    }
    if (patch.tabs) {
      const tabs: Raw = isObject(next.tabs) ? { ...next.tabs } : {};
      undo.tabs = {};
      for (const [id, edit] of Object.entries(patch.tabs)) undo.tabs[id] = change(tabs, id, this.config.tabs[id] ?? {}, edit);
      if (Object.keys(tabs).length > 0) next.tabs = tabs;
      else delete next.tabs;
    }
    this.section.write(next);
    return undo;
  }

  private refresh(): void {
    const raw = this.section.read();
    const text = JSON.stringify(raw) ?? "";
    if (text === this.seen) return;
    this.seen = text;
    const config = emptyAiRequest();
    const problems: string[] = [];
    if (raw !== undefined && !isObject(raw)) problems.push("aiRequest: must be an object.");
    else if (isObject(raw) && typeof raw.version === "number" && raw.version > VERSION) {
      problems.push("aiRequest: saved by a newer version of MiniMail.");
    } else if (isObject(raw)) {
      for (const name of Object.keys(raw)) {
        if (name !== "version" && name !== "tabs" && !(AI_REQUEST_FEATURES as readonly string[]).includes(name)) {
          problems.push(`aiRequest.${name}: not one of ${AI_REQUEST_FEATURES.join(", ")} or tabs.`);
        }
      }
      for (const feature of AI_REQUEST_FEATURES) {
        const read = readAiRequestFields(raw[feature], { at: `aiRequest.${feature}`, sorting: feature === "sorting" });
        config[feature] = read.fields;
        problems.push(...read.problems);
      }
      if (raw.tabs !== undefined && !isObject(raw.tabs)) problems.push("aiRequest.tabs: must be an object keyed by tab id.");
      else {
        for (const [id, entry] of Object.entries(isObject(raw.tabs) ? raw.tabs : {})) {
          const read = readAiRequestFields(entry, { at: `aiRequest.tabs.${id}` });
          config.tabs[id] = read.fields;
          problems.push(...read.problems);
        }
      }
    }
    this.config = config;
    // The paths name settings, never a value the person wrote.
    if (problems.length > 0) reportError("storage", "Some AI request fields in settings.json are not used", new Error(problems.join(" ")));
  }
}
