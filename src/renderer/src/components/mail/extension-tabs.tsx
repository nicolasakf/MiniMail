import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronRight, CircleAlert, Ellipsis, FlaskConical, Pause, Pencil, Play, Plus, RefreshCw, RotateCcw, Settings2, ShieldCheck } from "lucide-react";

import {
  extensionLabels, tabPermissions, type AiEstimate, type AiGrant, type ExtensionAction, type ExtensionGrants, type ExtensionInfo,
  type ExtensionReply, type ExtensionRequest, type ExtensionView, type ExtractField, type ExtractLeafField,
} from "@shared/extensions";
import { PROVIDER_LABELS } from "@shared/ai-providers";
import { MENTION_APP_CHOICES, type MentionApp } from "@shared/mention";
import { formatCount } from "@shared/sort-estimate";
import { useMention } from "@/hooks/use-mention";
import { api } from "@/lib/api";
import { savePref } from "@/lib/saved-prefs";
import { toast } from "@/lib/toast";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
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
  /** What each tab last showed, so coming back to one draws it at once while it is checked again. In memory only. */
  const views = useRef(new Map<string, ExtensionView>()).current;
  const request = useCallback(async (input: ExtensionRequest) => {
    const reply = await api.extensions!.request(input);
    // A newly approved version, or a tab that is off or gone, has nothing to show from before.
    if (input.kind === "install") views.delete(input.id);
    for (const id of views.keys()) if (!reply.tabs.some((tab) => tab.id === id && tab.enabled)) views.delete(id);
    setTabs(reply.tabs);
    return reply;
  }, [views]);
  useEffect(() => {
    if (!api.extensions) return;
    const load = (checkDrafts = false) => void request({ kind: "list", checkDrafts }).catch(() => undefined); // expected: recorded by main
    const check = () => load(true);
    check();
    window.addEventListener("focus", check);
    const unsubscribe = api.extensions.onChanged(() => {
      load();
      refresh((value) => value + 1);
    });
    return () => {
      unsubscribe();
      window.removeEventListener("focus", check);
    };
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
  return { tabs, request, select, generation, start, views };
}
export type ExtensionTabs = ReturnType<typeof useExtensionTabs>;

function AgentChoices({ tabs, id }: { tabs: ExtensionTabs; id?: string }) {
  const { apps, face } = useMention();
  return (
    <>
      <DropdownMenuLabel>{id ? "Edit with" : "Create an extension with"}</DropdownMenuLabel>
      {!apps.length && <DropdownMenuItem disabled>Install {MENTION_APP_CHOICES}</DropdownMenuItem>}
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
            <span className={`ml-auto shrink-0 text-xs ${tab.draftStatus ? "text-amber" : "text-muted-foreground"}`}>
              {tab.draftStatus === "changed" ? "Unapplied draft" : tab.draftStatus === "unreadable" ? "Draft error"
                : tab.enabled ? "On" : tab.installed ? "Off" : "Draft"}
            </span>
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

function formatEstimate(estimate: Pick<AiEstimate, "estimatedMaxUsd" | "matched" | "gatedBy">): string {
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
  return `Estimated maximum of ${amount} for ${matches}${gated}`;
}

function Approval({ view, install, busy, applyLabel, update }: {
  view: ExtensionView; install: (value: ExtensionGrants) => void; busy: boolean; applyLabel: string; update: boolean;
}) {
  const { manifest } = view;
  const [grants, set] = useState<ExtensionGrants>(view.grants);
  const queryList = [...new Set([manifest.query.trim(), ...manifest.queries.map((q) => q.trim())].filter(Boolean))];
  const stats = view.previewStats;
  const estimates = new Map((view.estimates ?? []).map((item) => [item.taskId, item]));
  const mail = useRef<HTMLHeadingElement>(null);
  const tasks = useRef<HTMLHeadingElement>(null);
  const background = useRef<HTMLHeadingElement>(null);
  const missing = [
    !grants.readBody && manifest.ai.some((task) => task.input !== "snippet") && "message text",
    !grants.readAttachments && manifest.ai.some((task) => task.input === "body+attachments") && "attachment text",
  ].filter(Boolean);
  const mailAccess = [manifest.readBody && grants.readBody, manifest.downloadBody && grants.downloadBody,
    manifest.readAttachments && grants.readAttachments].filter(Boolean).length;
  const mailChoices = [manifest.readBody, manifest.downloadBody, manifest.readAttachments].filter(Boolean).length;
  const waiting = manifest.ai.find((task) => task.when && grants.ai.some((g) => g.id === task.id)
    && !grants.ai.some((g) => g.id === task.when?.task))?.when;
  const aiStatus = `${grants.ai.length} of ${manifest.ai.length} AI tasks on`;
  const optional = mailChoices || manifest.ai.length || manifest.background || manifest.actions.length;
  const history = grants.ai.filter((grant) => grant.mode === "all");
  const prices = history.map((grant) => estimates.get(grant.id)?.estimatedMaxUsd);
  const historyEstimate = stats && prices.every((price) => price != null)
    ? formatEstimate({ matched: stats.matched, estimatedMaxUsd: prices.reduce((sum, price) => sum + price, 0) })
    : "Cost estimate unavailable";
  const jump = (heading: HTMLHeadingElement | null) => {
    heading?.scrollIntoView({ block: "start" });
    heading?.focus({ preventScroll: true });
  };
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
    <aside aria-label="Tab permissions" className="flex w-[min(24rem,42%)] min-w-72 shrink-0 flex-col rounded-2xl text-sm plate-1">
      <div className="min-h-0 flex-1 overflow-y-auto">
        <header className="flex shrink-0 flex-col gap-2 px-5 pb-3 pt-4 edge-b">
          <h2 className="flex items-center gap-2 text-base font-semibold"><ShieldCheck className="size-5 text-sidebar-primary" />Permissions</h2>
          {update && <p>Applying this draft replaces the live tab’s permissions.</p>}
          {!!optional && <div className="flex gap-2">
            <Button size="sm" variant="ghost" className="flex-1 plate-2" onClick={() => set(tabPermissions(view, true))}>Allow all</Button>
            <Button size="sm" variant="ghost" className="flex-1 plate-2" onClick={() => set(tabPermissions(view, false))}>Revoke all</Button>
          </div>}
          {!!optional && <p className="text-xs text-muted-foreground">
            {!!manifest.ai.length && "Allow all runs available AI tasks on existing mail and may cost money. "}
            Revoke all keeps access to message summaries.
          </p>}
          {!!(mailChoices || manifest.ai.length || manifest.background) &&
            <div className="-mx-1 flex flex-wrap gap-1 text-xs">
              {!!mailChoices && <button className="rounded-lg px-2 py-1.5 plate-2 press-sink" onClick={() => jump(mail.current)}>Mail · {mailAccess}/{mailChoices}</button>}
              {!!manifest.ai.length && <button className="rounded-lg px-2 py-1.5 plate-2 press-sink" onClick={() => jump(tasks.current)}>AI · {grants.ai.length}/{manifest.ai.length}</button>}
              {!!manifest.actions.length && <span className="px-1 py-1.5">Actions · {grants.actions.length}/{new Set(manifest.actions).size}</span>}
              {manifest.background && <button className="rounded-lg px-2 py-1.5 plate-2 press-sink" onClick={() => jump(background.current)}>Background · {grants.background ? "On" : "Off"}</button>}
            </div>}
        </header>
        <div className="flex flex-col gap-3 px-5 py-4 [&_.groove-h]:shrink-0 [&_h3]:scroll-mt-4 [&_label]:font-medium">
          <h3 ref={mail} tabIndex={-1} className="font-semibold">Mail access</h3>
          <div className="space-y-1.5 text-xs text-muted-foreground">
            <p>Includes senders, recipients, subjects, previews and flags across all accounts. The tab can save private data on this Mac.</p>
            <details className="break-words">
              <summary className="cursor-pointer font-medium text-sidebar-primary">
                {stats ? `${formatCount(stats.matched)} matching messages in your mail` : "Which messages can this tab read?"}
              </summary>
              <p className="mt-1">{manifest.folders.join(", ")} · {queryList.length ? queryList.join(" OR ") : "All stored messages"}</p>
              {!!manifest.exclude.length && <p>Excludes {manifest.exclude.join(" · ")}</p>}
              {manifest.lookback && <p>Lookback · {manifest.lookback}</p>}
              {stats && <p>{formatCount(stats.stored)} stored · {formatCount(stats.withBody)} matches with text · {formatCount(stats.missingBody)} missing text · {formatCount(stats.withAttachments)} with attachments</p>}
            </details>
            {manifest.exchangeRates && <p>While open, MiniMail fetches public rates from Frankfurter.</p>}
          </div>
          {manifest.readBody && <>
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
            <p className="-mt-2 pl-[26px] text-xs text-muted-foreground">
              {manifest.bodyInScript === false ? "Only AI tasks receive the full text." : "Includes the full text of matching messages."} Sign-in codes and link paths stay hidden.
            </p>
            {manifest.downloadBody && <>
              <label className="flex items-center gap-2">
                <Checkbox disabled={!grants.readBody} checked={grants.downloadBody}
                  onCheckedChange={(value) => set({ ...grants, downloadBody: value === true })} />
                Download missing text automatically
              </label>
              <p className="-mt-2 pl-[26px] text-xs text-muted-foreground">
                {!grants.readBody && "Requires message text. "}Downloads older matches even outside your offline settings.
                {!grants.downloadBody && !!stats?.missingBody && ` ${formatCount(stats.missingBody)} matches lack text.`}
              </p>
              {manifest.downloadBodyWhen && (
                <p className="-mt-2 pl-[26px] text-xs text-muted-foreground">
                  Downloads only when {manifest.downloadBodyWhen.task} is {manifest.downloadBodyWhen.choice.join(" or ")}.
                </p>
              )}
            </>}
          </>}
          {manifest.readAttachments && <>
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
            <p className="-mt-2 pl-[26px] text-xs text-muted-foreground">Includes PDF, Office and text files. Excludes scripts and sign-in codes.</p>
          </>}
          {!!manifest.ai.length && <>
            <div className="groove-h" />
            <h3 ref={tasks} tabIndex={-1} className="font-semibold">AI tasks</h3>
            <p className="text-xs text-muted-foreground">Choose when each task runs. Each sends the sender, subject, date and selected text to the provider. New requests may cost money.</p>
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
                  <h4 className="font-medium">{task.id.replaceAll("_", " ")} <span className="text-xs font-normal text-muted-foreground">· {description} · {inputLabel}</span></h4>
                  <p className="text-xs text-muted-foreground">{PROVIDER_LABELS[route.provider]} · {route.model || "No model selected"}</p>
                  {task.when && (
                    <p className="text-xs text-muted-foreground">
                      Runs only when {task.when.task} is {task.when.choice.join(" or ")}
                      {task.when.minConfidence !== undefined ? ` (≥ ${Math.round(task.when.minConfidence * 100)}%)` : ""}.
                    </p>
                  )}
                  {estimate && <p className="text-xs text-muted-foreground">{formatEstimate(estimate)}</p>}
                  <details>
                    <summary className="cursor-pointer text-xs text-sidebar-primary">Task instructions</summary>
                    <p className="mt-1 whitespace-pre-wrap">{task.instructions}</p>
                    {task.kind === "choice" && Object.entries(task.criteria).map(([key, value]) =>
                      <p key={key} className="text-xs text-muted-foreground">{key} · {value}</p>)}
                    {task.kind === "extract" && Object.entries(task.fields).map(([key, value]) =>
                      <p key={key} className="text-xs text-muted-foreground">{key} · {describeExtractField(value)}</p>)}
                  </details>
                  <Select disabled={!route.available || needsText || needsAttachments}
                    value={selected?.mode ?? "off"} onValueChange={(mode) => {
                      const ai = grants.ai.filter((g) => g.id !== task.id);
                      if (mode !== "off") ai.push({ id: task.id, model: route.model, provider: route.provider, mode: mode as AiGrant["mode"] });
                      set({ ...grants, ai });
                    }}>
                    <SelectTrigger aria-label={`AI access for ${task.id}`}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="off">Off</SelectItem>
                      <SelectItem value="manual">When I click</SelectItem>
                      <SelectItem value="new">New Inbox matches</SelectItem>
                      <SelectItem value="all">All matches, including history</SelectItem>
                    </SelectContent>
                  </Select>
                  {!route.available ? <p className="text-xs">Check your key and model in Settings.</p> :
                    needsText && needsAttachments ? <p className="text-xs">Requires Read message text and Read safe attachment text.</p> :
                    needsText ? <p className="text-xs">Requires Read message text.</p> :
                    needsAttachments ? <p className="text-xs">Requires Read safe attachment text.</p> :
                    task.when && selected && !grants.ai.some((g) => g.id === task.when?.task) ?
                      <p className="text-xs text-amber">Waiting for {task.when.task}, which is off.</p> :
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
              <h3 ref={background} tabIndex={-1} className="font-semibold">Background</h3>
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
        </div>
      </div>
      <footer className="flex shrink-0 flex-col gap-3 px-5 py-4 edge-t">
        {!!manifest.ai.length && <button className="flex items-center gap-2 text-left" onClick={() => jump(missing.length ? mail.current : tasks.current)}>
          <span className="flex-1" aria-live="polite">
            <strong className="font-semibold">{aiStatus}</strong>
            <span className="block text-xs text-muted-foreground">
              {missing.length ? `Allow ${missing.join(" and ")} to unlock all task choices.`
                : waiting ? `A task is waiting for ${waiting.task}, which is off.`
                : grants.ai.length < manifest.ai.length ? "Choose when each task runs. Tasks left off won’t process your mail."
                : !history.length ? "Only tasks set to “All matches” process existing mail automatically." : null}
            </span>
            {!!history.length && <span className="block text-xs text-amber">Includes existing mail · {historyEstimate}</span>}
          </span>
          <ChevronRight className="size-4 text-sidebar-primary" />
        </button>}
        <Button disabled={busy || !!view.previewError} onClick={() => install(grants)}>{applyLabel}</Button>
      </footer>
    </aside>
  );
}

type ConfirmAction = "remove" | "resetState" | "clearCache" | null;

export function ExtensionPanel({ tabs, screen, back }: { tabs: ExtensionTabs; screen: ExtensionScreen; back: () => void }) {
  const { id, preview } = screen;
  const tab = tabs.tabs.find((item) => item.id === id);
  const [view, setView] = useState<ExtensionView | undefined>(() => preview ? undefined : tabs.views.get(id));
  const [error, setError] = useState("");
  const [userBusy, setUserBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [confirm, setConfirm] = useState<ConfirmAction>(null);
  const ticket = useRef(0);
  const userBusyRef = useRef(false);
  const { request, generation, views } = tabs;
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
      if (mine === ticket.current && reply.view) {
        if (!preview) views.set(id, reply.view);
        setView(reply.view);
      }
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
  }, [request, preview, id, views]);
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
  const update = tab?.draftStatus === "changed";
  const draftError = tab?.draftStatus === "unreadable";
  const manage = () => tabs.select({ id, preview: true });
  const applyLabel = !tab?.installed ? "Add to sidebar"
    : !tab.enabled ? "Apply and enable" : update ? "Apply update" : "Save permissions";

  return (
    <section className="flex min-h-0 flex-1 flex-col gap-3 pb-4 pr-4 pt-8">
      <header className="electron-window-drag flex items-center gap-2 pl-3">
        <CategoryIcon icon={view?.manifest.icon ?? tab?.icon} className="size-5 shrink-0" />
        <h1 className="min-w-0 truncate text-lg font-semibold">{view?.manifest.name ?? tab?.name}</h1>
        {preview && <span className="flex shrink-0 items-center gap-1.5 rounded-lg px-2.5 py-1 text-sm font-medium text-amber key-on">
          <FlaskConical className="size-4" />{update ? "Draft preview" : "Sample preview"}
        </span>}
        <span className="mr-auto min-w-0 text-xs text-muted-foreground">{!preview && view?.coverage}</span>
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
          {!preview && <Button variant="ghost" size="sm" onClick={manage}>
            <Settings2 />{!update && view && view.grants.ai.length < view.manifest.ai.length ? "Review permissions" : "Manage"}
          </Button>}
          {preview && tab?.enabled && <Button variant="ghost" size="sm" onClick={() => tabs.select({ id, preview: false })}>Back to live tab</Button>}
          {preview && <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label="Manage tab"><Ellipsis /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {tab?.installed && <DropdownMenuItem disabled={userBusy} onSelect={() => setConfirm("resetState")}>Reset state…</DropdownMenuItem>}
              {tab?.installed && <DropdownMenuItem disabled={userBusy} onSelect={() => setConfirm("clearCache")}>Clear AI cache…</DropdownMenuItem>}
              {tab?.enabled && <DropdownMenuItem disabled={userBusy} onSelect={() => void run({ kind: "disable", id }, "user")}>Disable</DropdownMenuItem>}
              <DropdownMenuItem className="text-destructive" onSelect={() => setConfirm("remove")}>Remove…</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
        </div>
      </header>
      {!preview && (update || draftError) && (
        <div role="status" className="mx-3 flex items-center gap-3 rounded-xl px-4 py-3 text-sm plate-1">
          {draftError ? <CircleAlert className="size-5 shrink-0 text-amber" /> : <Pencil className="size-5 shrink-0 text-amber" />}
          <div className="min-w-0 flex-1">
            <h2 className="font-semibold">{draftError ? "MiniMail couldn’t read the draft" : "This tab has unapplied changes"}</h2>
            <p className="text-muted-foreground">
              {draftError ? "The last approved version is still live. Open the draft to see the error."
                : "You’re using the last approved version. Review and apply the draft to make it live."}
            </p>
          </div>
          <Button size="sm" onClick={manage}>{draftError ? "Open draft" : "Review update"}<ChevronRight /></Button>
        </div>
      )}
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
        <div className="flex min-w-0 flex-1 flex-col">
          {preview && <div className="mx-3 mb-2 rounded-xl px-4 py-3 text-sm plate-1">
            <h2 className="font-semibold">
              {update ? "Unapplied draft · Sample data" : tab?.installed ? "Installed version · Sample data" : "New tab · Sample data"}
            </h2>
            <p className="text-muted-foreground">
              {update && tab?.enabled && "Your live tab still uses the last approved version. "}
              {view.previewError ? "Fix the preview error before applying changes." : <>
                Edits here are temporary. Review permissions, then select <strong className="font-medium text-foreground">{applyLabel}</strong>
                {tab?.enabled && !update ? " to change access." : " to use this version with your mail."}
              </>}
            </p>
          </div>}
          <ExtensionFrame view={view} preview={preview} click={(item) => {
            // Form commits (including blur) and a subsequent click can arrive together. Main
            // serializes these per tab, and the latest ticket paints the result of both.
            if (userBusyRef.current && !("event" in item)) return;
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
        </div>
        {preview && <Approval key={view.revision + JSON.stringify(view.routes)} view={view} busy={userBusy} applyLabel={applyLabel} update={update}
          install={async (grants) => {
            if (await run({ kind: "install", id, revision: view.revision, grants }, "user")) {
              tabs.select({ id, preview: false });
              if (update) toast("Update applied. This version is now live.");
            }
          }} />}
      </div>}
    </section>
  );
}
