import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Pause, Pencil, Play, Plus, RefreshCw, RotateCcw, Settings2 } from "lucide-react";

import {
  extensionLabels, type AiEstimate, type AiGrant, type ExtensionAction, type ExtensionGrants, type ExtensionInfo,
  type ExtensionReply, type ExtensionRequest, type ExtensionView, type ExtractField, type ExtractLeafField,
} from "@shared/extensions";
import { PROVIDER_LABELS } from "@shared/ai-providers";
import type { MentionApp } from "@shared/mention";
import { formatCount } from "@shared/sort-estimate";
import { useMention } from "@/hooks/use-mention";
import { api } from "@/lib/api";
import { savePref } from "@/lib/saved-prefs";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FLAT_KEY } from "@/components/ui/keys";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AgentLogo } from "./agent-logos";
import { CategoryIcon } from "./category-icon";
import { ExtensionFrame } from "./extension-frame";

export interface ExtensionScreen { id: string; preview: boolean }

export function useExtensionTabs(select: (screen: ExtensionScreen) => void) {
  const [tabs, setTabs] = useState<ExtensionInfo[]>([]);
  const [generation, refresh] = useState(0);
  const request = useCallback(async (input: ExtensionRequest) => {
    const reply = await api.extensions!.request(input);
    setTabs(reply.tabs);
    return reply;
  }, []);
  useEffect(() => {
    if (!api.extensions) return;
    const load = () => void request({ kind: "list" }).catch(() => undefined); // expected: recorded by main
    load();
    return api.extensions.onChanged(() => {
      load();
      refresh((value) => value + 1);
    });
  }, [request]);
  const start = async (app: MentionApp, id?: string) => {
    try {
      const reply = await request({ kind: "start", app: app.id, id });
      savePref("mentionApp", app.id);
      select({ id: reply.selected!, preview: true });
    } catch (error) {
      toast.error("Could not start the tab", { description: String(error) });
    }
  };
  return { tabs, request, select, generation, start };
}
export type ExtensionTabs = ReturnType<typeof useExtensionTabs>;

function AgentChoices({ tabs, id }: { tabs: ExtensionTabs; id?: string }) {
  const { apps, face } = useMention();
  return (
    <>
      <DropdownMenuLabel>{id ? "Edit with" : "Create an extension with"}</DropdownMenuLabel>
      {!apps.length && <DropdownMenuItem disabled>Install Claude, ChatGPT or Cursor</DropdownMenuItem>}
      {apps.map((app) => (
        <DropdownMenuItem key={app.id} onSelect={() => void tabs.start(app, id)}>
          <AgentLogo app={app.id} className="size-4" />
          {app.id === "claude" ? "Claude Code" : app.label}
          {app.id === face?.id && <Check className="ml-auto text-muted-foreground" />}
        </DropdownMenuItem>
      ))}
    </>
  );
}

export function AddExtension({ tabs }: { tabs: ExtensionTabs }) {
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label="Add a sidebar tab" className={`electron-no-drag grid size-9 shrink-0 place-items-center rounded-full ${FLAT_KEY}`}>
              <Plus className="size-5" />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="right">Add a sidebar tab</TooltipContent>
      </Tooltip>
      <DropdownMenuContent side="right" align="start" className="max-h-[var(--radix-dropdown-menu-content-available-height)] w-60 overflow-y-auto">
        <AgentChoices tabs={tabs} />
        {!!tabs.tabs.length && <><DropdownMenuSeparator /><DropdownMenuLabel>Manage tabs</DropdownMenuLabel></>}
        {tabs.tabs.map((tab) => (
          <DropdownMenuItem key={tab.id} onSelect={() => tabs.select({ id: tab.id, preview: true })}>
            <CategoryIcon icon={tab.icon} /><span className="truncate">{tab.name}</span>
            <span className="ml-auto text-xs text-muted-foreground">{tab.enabled ? "On" : tab.installed ? "Off" : "Draft"}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function describeLeafField(field: ExtractLeafField): string {
  if (typeof field === "string") return field;
  const base = field.type === "enum" ? `enum(${field.values.join(", ")})` : field.type;
  return field.description ? `${base} — ${field.description}` : base;
}

function describeExtractField(field: ExtractField): string {
  if (typeof field === "string") return field;
  if (field.type === "array") {
    const items = typeof field.items === "string"
      ? field.items
      : field.items.type === "enum"
        ? `enum(${field.items.values.join(", ")})`
        : `{ ${Object.keys(field.items.fields).join(", ")} }`;
    const base = `array<${items}>`;
    return field.description ? `${base} — ${field.description}` : base;
  }
  return describeLeafField(field);
}

function formatEstimate(estimate: AiEstimate): string {
  const matches = `${formatCount(estimate.matched)} ${estimate.matched === 1 ? "match" : "matches"}`;
  if (estimate.estimatedMaxUsd === null) {
    return `Estimate unavailable for ${matches}`;
  }
  const amount = estimate.estimatedMaxUsd === 0
    ? "$0.00"
    : estimate.estimatedMaxUsd < 0.01
      ? "<$0.01"
      : `$${(Math.ceil(estimate.estimatedMaxUsd * 100 - 1e-9) / 100).toFixed(2)}`;
  const gated = estimate.gatedBy ? ` (upper bound before ${estimate.gatedBy} filter)` : "";
  return `Estimated max: ${amount} for ${matches}${gated}`;
}

function Approval({ view, install, busy, installed }: {
  view: ExtensionView; install: (value: ExtensionGrants) => void; busy: boolean; installed: boolean;
}) {
  const { manifest } = view;
  const [grants, set] = useState<ExtensionGrants>(view.grants);
  const queryList = [...new Set([manifest.query.trim(), ...manifest.queries.map((q) => q.trim())].filter(Boolean))];
  const stats = view.previewStats;
  const estimates = new Map((view.estimates ?? []).map((item) => [item.taskId, item]));
  function actions(key: "actions" | "backgroundActions") {
    return [...new Set(manifest[key])].map((action) => {
      const selected = grants[key].includes(action);
      return (
        <label key={action} className="flex items-center gap-2">
          <Checkbox checked={selected} onCheckedChange={() => set({ ...grants,
            [key]: selected ? grants[key].filter((item) => item !== action) : [...grants[key], action] })} />
          {extensionLabels[action]}
        </label>
      );
    });
  }
  return (
    <aside className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto rounded-2xl p-5 text-sm plate-1">
      <h2 className="font-semibold">Review access</h2>
      <p>Read senders, recipients, subjects, previews and flags across all accounts.</p>
      <div className="flex flex-col gap-1 break-words text-muted-foreground">
        <p>{manifest.folders.join(", ")} · {queryList.length ? queryList.join(" OR ") : "All stored messages"}</p>
        {!!manifest.exclude.length && <p className="text-xs">Excluding: {manifest.exclude.join(" · ")}</p>}
        {manifest.lookback && <p className="text-xs">Lookback: {manifest.lookback}</p>}
      </div>
      {stats && (
        <p className="text-xs text-muted-foreground">
          Matches {formatCount(stats.matched)} of {formatCount(stats.stored)} stored messages · {formatCount(stats.withBody)} with text · {formatCount(stats.missingBody)} missing text · {formatCount(stats.withAttachments)} with attachments
        </p>
      )}
      <p>{installed ? "Read and update this tab’s saved data." : "Save private tab data on this Mac."}</p>
      {manifest.readBody && <>
        <div className="groove-h" />
        <label className="flex items-center gap-2">
          <Checkbox checked={grants.readBody} onCheckedChange={(value) => {
            const allowed = value === true;
            set({
              ...grants, readBody: allowed, downloadBody: false,
              ai: allowed ? grants.ai : grants.ai.filter((g) => !manifest.ai.some((t) => t.id === g.id && t.input !== "snippet")),
            });
          }} />
          Read message text
        </label>
        <p className="text-muted-foreground">Includes the full text of matching messages. Sign-in codes and link paths stay hidden.</p>
        {manifest.bodyInScript === false && <p className="text-xs text-muted-foreground">Message text is used by AI tasks only.</p>}
        {manifest.downloadBody && <>
          <label className="flex items-center gap-2">
            <Checkbox disabled={!grants.readBody} checked={grants.downloadBody}
              onCheckedChange={(value) => set({ ...grants, downloadBody: value === true })} />
            Download missing text automatically
          </label>
          <p className="text-muted-foreground">Fetches matching messages from your mail server, including older mail outside your offline settings.</p>
          {manifest.downloadBodyWhen && (
            <p className="text-xs text-muted-foreground">
              Downloads only when {manifest.downloadBodyWhen.task} is {manifest.downloadBodyWhen.choice.join(" or ")}.
            </p>
          )}
        </>}
      </>}
      {manifest.readAttachments && <>
        {!manifest.readBody && <div className="groove-h" />}
        <label className="flex items-center gap-2">
          <Checkbox checked={grants.readAttachments} onCheckedChange={(value) => {
            const allowed = value === true;
            set({
              ...grants, readAttachments: allowed,
              ai: allowed ? grants.ai : grants.ai.filter((g) => !manifest.ai.some((t) => t.id === g.id && t.input === "body+attachments")),
            });
          }} />
          Read safe attachment text
        </label>
        <p className="text-muted-foreground">Extracts text from PDF, Office and text attachments. Scripts and sign-in codes stay excluded.</p>
      </>}
      {!!manifest.ai.length && <>
        <div className="groove-h" />
        <h3 className="font-medium">AI tasks</h3>
        <p className="text-muted-foreground">Each task sends the sender, subject, date and selected text to the provider. You may be charged for each new request.</p>
        {manifest.ai.map((task, index) => {
          const route = view.routes.find((r) => r.id === task.id) ?? view.routes[index];
          if (!route) return null;
          const needsText = task.input !== "snippet" && !grants.readBody;
          const needsAttachments = task.input === "body+attachments" && !grants.readAttachments;
          const selected = grants.ai.find((g) => g.id === task.id);
          const estimate = estimates.get(task.id);
          const description = task.kind === "choice" ? "Classify" : task.kind === "extract" ? "Extract fields" : "Generate text";
          const inputLabel = task.input === "body+attachments"
            ? "Message text & attachments"
            : task.input === "body"
              ? "Message text"
              : "Preview";
          return (
            <div key={task.id} className="flex flex-col gap-2 break-words">
              <h4 className="font-medium">{description} · {inputLabel}</h4>
              <p className="text-xs text-muted-foreground">{PROVIDER_LABELS[route.provider]} · {route.model || "No model selected"}</p>
              {task.when && (
                <p className="text-xs text-muted-foreground">
                  Runs only when {task.when.task} is {task.when.choice.join(" or ")}
                  {task.when.minConfidence !== undefined ? ` (≥ ${Math.round(task.when.minConfidence * 100)}%)` : ""}.
                </p>
              )}
              {estimate && <p className="text-xs text-muted-foreground">{formatEstimate(estimate)}</p>}
              <details>
                <summary className="cursor-pointer">{task.id}</summary>
                <p className="mt-1 whitespace-pre-wrap">{task.instructions}</p>
                {task.kind === "choice" && Object.entries(task.criteria).map(([key, value]) =>
                  <p key={key} className="text-xs text-muted-foreground">{key} · {value}</p>)}
                {task.kind === "extract" && Object.entries(task.fields).map(([key, value]) =>
                  <p key={key} className="text-xs text-muted-foreground">{key} · {describeExtractField(value)}</p>)}
              </details>
              <select aria-label={`AI access for ${task.id}`} disabled={!route.available || needsText || needsAttachments}
                className="w-full appearance-auto rounded-lg border border-border bg-background p-2 disabled:opacity-60" value={selected?.mode ?? "off"}
                onChange={(e) => {
                  const ai = grants.ai.filter((g) => g.id !== task.id);
                  if (e.target.value !== "off") ai.push({ id: task.id, model: route.model, provider: route.provider, mode: e.target.value as AiGrant["mode"] });
                  set({ ...grants, ai });
                }}>
                <option value="off">Off</option>
                <option value="manual">When I click</option>
                <option value="new">New Inbox matches</option>
                <option value="all">All matches, including history</option>
              </select>
              {!route.available ? <p className="text-xs">Check your key and model in Settings.</p> :
                needsText && needsAttachments ? <p className="text-xs">Requires Read message text and Read safe attachment text.</p> :
                needsText ? <p className="text-xs">Requires Read message text.</p> :
                needsAttachments ? <p className="text-xs">Requires Read safe attachment text.</p> :
                selected?.mode === "all" ? <p className="text-xs">Runs automatically on every matching message, including older mail as it downloads.</p> : null}
            </div>
          );
        })}
        {grants.background && grants.ai.some((g) => g.mode !== "manual") &&
          <p className="text-xs">Automatic AI tasks also run while this tab is closed.</p>}
      </>}
      {!!manifest.actions.length && <><div className="groove-h" /><h3 className="font-medium">When you click a button</h3>{actions("actions")}</>}
      {manifest.background && (
        <>
          <div className="groove-h" />
          <label className="flex items-center gap-2">
            <Checkbox checked={grants.background} onCheckedChange={(value) => set({
              ...grants, background: !!value, schedule: false, backgroundActions: [], notifications: false,
            })} />
            Update in the background
          </label>
          {manifest.schedule === "daily" && (
            <>
              <label className="flex items-center gap-2">
                <Checkbox disabled={!grants.background} checked={grants.schedule}
                  onCheckedChange={(value) => set({ ...grants, schedule: !!value })} />
                Run daily schedule check
              </label>
              <p className="text-muted-foreground">Runs once a day while MiniMail is awake.</p>
            </>
          )}
          {grants.background && (manifest.notifications || !!manifest.backgroundActions.length) && (
            <>
              <h3 className="font-medium">Automatically on new Inbox mail</h3>
              {manifest.notifications && <label className="flex items-center gap-2">
                <Checkbox checked={grants.notifications} onCheckedChange={(value) => set({ ...grants, notifications: !!value })} />
                Show notifications
              </label>}
              {actions("backgroundActions")}
            </>
          )}
        </>
      )}
      <Button className="mt-auto shrink-0" disabled={busy} onClick={() => install(grants)}>
        {installed ? "Apply and enable" : "Add to sidebar"}
      </Button>
    </aside>
  );
}

type ConfirmAction = "remove" | "resetState" | "clearCache" | null;

export function ExtensionPanel({ tabs, screen, back }: { tabs: ExtensionTabs; screen: ExtensionScreen; back: () => void }) {
  const { id, preview } = screen;
  const tab = tabs.tabs.find((item) => item.id === id);
  const [view, setView] = useState<ExtensionView>();
  const [error, setError] = useState("");
  const [userBusy, setUserBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmAction>(null);
  const ticket = useRef(0);
  const userBusyRef = useRef(false);
  const { request, generation } = tabs;
  const run = useCallback(async (input: ExtensionRequest, source: "user" | "background" = "user"): Promise<ExtensionReply | null> => {
    if (source === "background" && userBusyRef.current) return null;
    const mine = ++ticket.current;
    if (source === "user") {
      userBusyRef.current = true;
      setUserBusy(true);
      setRefreshing(false);
    } else {
      setRefreshing(true);
    }
    setError("");
    try {
      const reply = await request(input);
      if (mine === ticket.current && reply.view) setView(reply.view);
      return reply;
    } catch (cause) {
      // expected: IPC recorded the failure, show it next to the draft.
      if (mine === ticket.current) {
        setError(cause instanceof Error ? cause.message : String(cause));
        if (preview) setView(undefined);
      }
      return null;
    } finally {
      if (mine === ticket.current) {
        if (source === "user") {
          userBusyRef.current = false;
          setUserBusy(false);
        } else {
          setRefreshing(false);
        }
      }
    }
  }, [request, preview]);
  const renderedGeneration = useRef<number | undefined>(undefined);
  const reload = useCallback((source: "user" | "background" = "background") =>
    void run({ kind: preview ? "preview" : "render", id }, source), [id, run, preview]);
  useEffect(() => {
    if (preview) return;
    return () => {
      renderedGeneration.current = undefined;
      void api.extensions?.request({ kind: "leave", id }).catch(() => undefined); // expected: IPC logs failures in main
    };
  }, [id, preview]);
  // Body saves and AI completions may arrive faster than a large tab renders. Coalesce background redraws
  // without blocking or dropping user interactions, which preempt stale background refreshes via `ticket`.
  const changes = preview ? 0 : generation;
  useEffect(() => {
    if (userBusy || refreshing || changes === renderedGeneration.current) return;
    renderedGeneration.current = changes;
    reload("background");
  }, [userBusy, refreshing, changes, reload]);
  useEffect(() => {
    if (!preview) return;
    const onFocus = () => {
      if (!userBusyRef.current) reload("background");
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [preview, reload]);
  const confirmAction = async () => {
    if (confirm === "remove") {
      if (await run({ kind: "remove", id }, "user")) back();
    } else if (confirm === "resetState") {
      const reply = await run({ kind: "resetState", id }, "user");
      if (reply) {
        setConfirm(null);
        toast("Tab state reset");
        if (!reply.view) reload("user");
      }
    } else if (confirm === "clearCache") {
      const reply = await run({ kind: "clearCache", id }, "user");
      if (reply) {
        setConfirm(null);
        toast("AI cache cleared");
        if (!reply.view) reload("user");
      }
    }
  };
  const action = async (message: string, command?: ExtensionAction) => {
    if (!command) await run({ kind: "open", id, message }, "user");
    else if (await run({ kind: "act", id, message, action: command }, "user")) reload("user");
  };
  const controlAI = async (command: Extract<ExtensionRequest, { kind: "pauseAI" | "resumeAI" | "retryAI" }>) => {
    const reply = await run(command, "user");
    if (reply && !reply.view) reload("user");
  };

  const aiProgress = !preview ? view?.aiProgress : undefined;
  const showAiProgress = Boolean(
    aiProgress && (aiProgress.pending > 0 || aiProgress.running > 0 || aiProgress.failed > 0 || aiProgress.paused),
  );
  const aiDone = aiProgress ? Math.max(0, aiProgress.total - aiProgress.pending - aiProgress.running - aiProgress.failed) : 0;
  const aiRatio = aiProgress && aiProgress.total > 0 ? `${formatCount(aiDone)}/${formatCount(aiProgress.total)}` : "";
  const aiStatus = aiProgress
    ? [
        aiProgress.paused ? (aiRatio ? `AI paused · ${aiRatio}` : "AI paused") : (aiRatio ? `AI ${aiRatio}` : "AI"),
        aiProgress.failed > 0 ? `${formatCount(aiProgress.failed)} failed` : "",
      ].filter(Boolean).join(" · ")
    : "";
  const busy = userBusy || refreshing;

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 pb-4 pr-4 pt-8">
      <header className="electron-window-drag flex items-center gap-2 pl-3">
        <CategoryIcon icon={view?.manifest.icon ?? tab?.icon} className="size-5 shrink-0" />
        <h1 className="min-w-0 truncate text-lg font-semibold">{view?.manifest.name ?? tab?.name}</h1>
        <span className="mr-auto min-w-0 text-xs text-muted-foreground">{preview ? "Sample mail · Preview" : view?.coverage}</span>
        <div className="electron-no-drag flex items-center gap-1">
          {showAiProgress && aiProgress && (
            <>
              <span className="px-1.5 text-xs text-muted-foreground">{aiStatus}</span>
              {aiProgress.paused ? (
                <Button variant="ghost" size="sm" disabled={userBusy} onClick={() => void controlAI({ kind: "resumeAI", id })}>
                  <Play />Resume
                </Button>
              ) : (aiProgress.pending > 0 || aiProgress.running > 0) ? (
                <Button variant="ghost" size="sm" disabled={userBusy} onClick={() => void controlAI({ kind: "pauseAI", id })}>
                  <Pause />Pause
                </Button>
              ) : null}
              {aiProgress.failed > 0 && (
                <Button variant="ghost" size="sm" disabled={userBusy} onClick={() => void controlAI({ kind: "retryAI", id })}>
                  <RotateCcw />Retry failed
                </Button>
              )}
            </>
          )}
          <Button variant="ghost" size="icon" disabled={userBusy} onClick={() => preview ? reload("user") : void run({ kind: "render", id, retry: true }, "user")} aria-label="Refresh tab">
            <RefreshCw className={busy ? "animate-spin" : ""} />
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="sm"><Pencil />Edit with…</Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end"><AgentChoices tabs={tabs} id={id} /></DropdownMenuContent>
          </DropdownMenu>
          {!preview && <Button variant="ghost" size="sm" onClick={() => tabs.select({ id, preview: true })}><Settings2 />Manage</Button>}
          {preview && tab?.enabled && <Button variant="ghost" size="sm" onClick={() => tabs.select({ id, preview: false })}>Back to tab</Button>}
        </div>
      </header>
      {preview && <div className="flex flex-wrap items-center gap-2 pl-3 text-sm">
        <span className="mr-auto text-muted-foreground">Return here after editing to review the draft. Mail actions are off in preview.</span>
        {tab?.installed && <Button size="sm" variant="ghost" disabled={userBusy} onClick={() => setConfirm("resetState")}>Reset state</Button>}
        {tab?.installed && <Button size="sm" variant="ghost" disabled={userBusy} onClick={() => setConfirm("clearCache")}>Clear AI cache</Button>}
        {tab?.enabled && <Button size="sm" variant="ghost" disabled={userBusy} onClick={() => void run({ kind: "disable", id }, "user")}>Disable</Button>}
        <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setConfirm("remove")}>Remove…</Button>
      </div>}
      {confirm && <div className="flex items-center gap-3 rounded-xl p-3 text-sm plate-1">
        <span className="mr-auto">
          {confirm === "remove"
            ? "Remove this tab, its draft and its saved data? This cannot be undone."
            : confirm === "resetState"
              ? "Clear this tab’s saved state? This cannot be undone."
              : "Clear cached AI results for this tab? Future runs will re-request them."}
        </span>
        <Button variant="ghost" size="sm" autoFocus onClick={() => setConfirm(null)}>Cancel</Button>
        <Button variant={confirm === "remove" ? "destructive" : "default"} size="sm" disabled={userBusy} onClick={() => void confirmAction()}>
          {confirm === "remove" ? "Remove" : confirm === "resetState" ? "Reset state" : "Clear AI cache"}
        </Button>
      </div>}
      {(error || tab?.problem) && <p role="alert" className="break-words px-3 text-sm text-destructive">{error || tab?.problem}</p>}
      {preview && view?.previewError && (
        <div role="alert" className="mx-3 rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <p className="font-medium">Preview error</p>
          <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{view.previewError}</pre>
        </div>
      )}
      {view && <div className="flex min-h-0 flex-1 gap-3">
        <ExtensionFrame view={view} preview={preview} click={(item) => {
          if (userBusyRef.current) return;
          if ("event" in item) {
            void run({
              kind: preview ? "preview" : "render",
              id,
              event: item.event,
              ...(item.values !== undefined ? { values: item.values } : {}),
            }, "user");
          } else if ("task" in item) {
            void run({ kind: "infer", id, message: item.message, task: item.task, revision: view.revision }, "user");
          } else if (!preview) {
            void action(item.message, item.action);
          }
        }} />
        {preview && <Approval key={view.revision + JSON.stringify(view.routes)} view={view} busy={userBusy} installed={!!tab?.installed} install={async (grants) => {
          if (await run({ kind: "install", id, revision: view.revision, grants }, "user")) tabs.select({ id, preview: false });
        }} />}
      </div>}
    </section>
  );
}
