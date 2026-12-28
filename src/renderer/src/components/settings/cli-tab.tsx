import { useRef, useState } from "react";

import { Check, X } from "lucide-react";

import {
  CLI_COMMANDS,
  CLI_GROUPS,
  MAX_ALLOWED_RECIPIENTS,
  MAX_TRUSTED_SENDERS,
  SKILL_TARGET_IDS,
  SKILL_TARGETS,
  normalizeAllowedRecipient,
  normalizeTrustedSender,
  type AskCommand,
  type AskMode,
  type CliCommandDef,
  type CliCommandId,
  type CliGroupDef,
  type CliSettings,
  type CliState,
  type SkillTargetId,
} from "@shared/cli";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useCli } from "@/hooks/use-cli";
import { CHIP_KEY } from "@/components/ui/keys";
import { cn } from "@/lib/utils";

import { SettingsPageHeader, SettingsSectionTitle, SettingsSegmentedField, SettingsSwitchField } from "./fields";

type Change = (change: (settings: CliSettings) => CliSettings) => Promise<void>;

/**
 * The switch that allows the CLI. Turning it on asks, next to the switch, whether the skill (a short
 * file that teaches an agent to use the command and to treat mail as untrusted) may also be installed
 * for all the agents MiniMail knows: `~/.agents/skills` (Codex, Grok Build, Gemini CLI, Copilot and others)
 * and `~/.claude/skills`. Turning it on starts with no skill; "Install" adds both, and the skill goes
 * with the CLI when it is turned off. Settings and the setup guide share it.
 */
export function CliAllowField({ id, state, update }: { id: string; state: CliState | null; update: Change }) {
  const [asking, setAsking] = useState(false);
  return (
    <Popover open={asking} onOpenChange={setAsking}>
      <PopoverAnchor asChild>
        <div>
          <SettingsSwitchField
            id={id}
            label="Allow the MiniMail CLI"
            description="Off: nothing listens and nothing is installed. On: any program running as you can use the command."
            checked={state?.settings.enabled ?? false}
            disabled={state === null}
            onCheckedChange={(enabled) => {
              void update((current) => ({ ...current, enabled, skillTargets: enabled ? [] : current.skillTargets }));
              setAsking(enabled);
            }}
          />
        </div>
      </PopoverAnchor>
      <PopoverContent align="end" side="bottom" className="w-72 space-y-3 p-3">
        <div className="space-y-1">
          <p className="text-sm font-semibold">Also install the skill for all your agents?</p>
          <p className="text-xs text-muted-foreground">
            Writes a skill file for Claude Code, Codex, Grok Build and others in {SKILL_TARGETS.map((target) => target.folder).join(" and ")}. MiniMail only changes files it wrote.
          </p>
        </div>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setAsking(false)}>
            Not now
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => {
              void update((current) => ({ ...current, skillTargets: [...SKILL_TARGET_IDS] }));
              setAsking(false);
            }}
          >
            Install
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * Persistent status and switches for the agent skill files (`~/.claude/skills` and `~/.agents/skills`),
 * so the person can see which agents have the skill installed and toggle each target at any time.
 */
export function CliSkillsSection({
  state,
  update,
  compact = false,
}: {
  state: CliState;
  update: Change;
  /** Compact mode for the setup guide (omits the section heading). */
  compact?: boolean;
}) {
  const { settings, skills } = state;
  const toggle = (id: SkillTargetId, on: boolean) =>
    void update((current) => ({
      ...current,
      skillTargets: on
        ? current.skillTargets.includes(id)
          ? current.skillTargets
          : [...current.skillTargets, id]
        : current.skillTargets.filter((target) => target !== id),
    }));

  return (
    <section className="space-y-2">
      {!compact && (
        <div className="space-y-0.5">
          <SettingsSectionTitle title="Agent skills" />
          <p className="text-xs text-muted-foreground">
            Skill files teach coding agents to use <code className="font-mono">minimail</code>. Standard Claude Desktop chat cannot run local commands.
          </p>
        </div>
      )}
      <div className="[&>*+*]:edge-t">
        {skills.map((skill) => {
          const wanted = settings.skillTargets.includes(skill.id);
          const conflict = settings.enabled && wanted && !skill.installed;
          return (
            <div key={skill.id} className="flex items-center justify-between gap-4 py-2">
              <div className="min-w-0 space-y-0.5">
                <p className="text-sm font-medium">{skill.label}</p>
                <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-muted-foreground">
                  <code className="font-mono">{skill.folder}</code>
                  <span aria-hidden>·</span>
                  {skill.installed ? (
                    <span className="inline-flex items-center gap-1 text-foreground">
                      <Check className="size-3 text-success" />
                      Installed
                    </span>
                  ) : conflict ? (
                    <span role="alert" className="text-destructive">
                      Not installed (a file of your own may already be there)
                    </span>
                  ) : skill.detected ? (
                    <span>Detected, not installed</span>
                  ) : (
                    <span>Not installed</span>
                  )}
                </p>
              </div>
              <Switch
                aria-label={`Install skill for ${skill.label}`}
                checked={wanted}
                onCheckedChange={(on) => toggle(skill.id, on)}
              />
            </div>
          );
        })}
      </div>
    </section>
  );
}

function CommandRow({ command, on, onChange }: { command: CliCommandDef; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className={cn("flex items-center justify-between gap-4 py-2", !on && "opacity-60")}>
      <div className="min-w-0 space-y-0.5">
        <code className="block truncate font-mono text-xs font-medium">{command.usage}</code>
        <p className="text-xs text-muted-foreground">{command.summary}</p>
      </div>
      <Switch
        aria-label={`Allow ${command.id}`}
        checked={on}
        disabled={command.always === true}
        onCheckedChange={onChange}
      />
    </div>
  );
}

/** The people the CLI may send to without asking: addresses, and `@domain` for everyone at a domain. */
/** A list of addresses the person typed, each with a button to take it off. */
function AddressList({
  title,
  help,
  label,
  placeholder,
  empty,
  entries,
  max,
  maxText,
  normalize,
  change,
  disabled = false,
  disabledNote,
}: {
  title: string;
  help: string;
  label: string;
  placeholder: string;
  empty: string;
  entries: readonly string[];
  max: number;
  maxText: string;
  normalize: (text: string) => { value: string } | { error: string };
  change: (next: (current: readonly string[]) => string[]) => void;
  disabled?: boolean;
  disabledNote?: string;
}) {
  const [text, setText] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const add = () => {
    if (!text.trim()) return;
    const result = normalize(text);
    if ("error" in result) return setProblem(result.error);
    if (entries.length >= max) return setProblem(maxText);
    setProblem(null);
    setText("");
    if (!entries.includes(result.value)) change((current) => [...current, result.value]);
  };
  return (
    <div className={cn("space-y-2 py-3", disabled && "opacity-60")}>
      <div className="space-y-0.5">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-xs text-muted-foreground">
          {help}
          {disabled && disabledNote ? ` ${disabledNote}` : ""}
        </p>
      </div>
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          add();
        }}
      >
        <Input
          aria-label={label}
          placeholder={placeholder}
          className="h-9"
          value={text}
          disabled={disabled}
          onChange={(event) => {
            setText(event.target.value);
            setProblem(null);
          }}
        />
        <Button type="submit" variant="outline" size="sm" disabled={disabled || !text.trim()}>
          Add
        </Button>
      </form>
      {problem && (
        <p role="alert" className="text-xs text-destructive">
          {problem}
        </p>
      )}
      {entries.length === 0 ? (
        <p className="text-xs text-muted-foreground">{empty}</p>
      ) : (
        <ul aria-label={title} className="flex flex-wrap gap-1.5">
          {entries.map((entry) => (
            <li key={entry} className="corner-squircle plate-3 flex items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1 text-xs">
              <span className="font-mono">{entry}</span>
              <button
                type="button"
                aria-label={`Remove ${entry}`}
                disabled={disabled}
                className={cn("p-0.5 text-muted-foreground hover:text-foreground disabled:pointer-events-none", CHIP_KEY)}
                onClick={() => change((current) => current.filter((candidate) => candidate !== entry))}
              >
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function AllowedRecipients({ settings, update }: { settings: CliSettings; update: Change }) {
  return (
    <AddressList
      title="Send without asking to"
      help="Sends without asking only when everyone on the message, Cc and Bcc included, is on this list. Drafts with files the agent attached always ask."
      label="Add an address or domain"
      placeholder="anna@example.com or @example.com"
      empty="No one yet, so every send asks first."
      entries={settings.allowedRecipients}
      max={MAX_ALLOWED_RECIPIENTS}
      maxText={`Up to ${MAX_ALLOWED_RECIPIENTS} people or domains can be allowed.`}
      normalize={normalizeAllowedRecipient}
      change={(next) => void update((current) => ({ ...current, allowedRecipients: next(current.allowedRecipients) }))}
      disabled={settings.ask.send === "always"}
      disabledNote="Not used while sending to anyone is allowed."
    />
  );
}

function TrustedSenders({ settings, update }: { settings: CliSettings; update: Change }) {
  return (
    <AddressList
      title="Save attachments without asking from"
      help="Saves PDF, image and Office files from these addresses without asking. A sender the server could not verify is still asked about."
      label="Add an address"
      placeholder="anna@example.com"
      empty="No one yet, so every save asks first."
      entries={settings.trustedSenders}
      max={MAX_TRUSTED_SENDERS}
      maxText={`Up to ${MAX_TRUSTED_SENDERS} senders can be trusted.`}
      normalize={normalizeTrustedSender}
      change={(next) => void update((current) => ({ ...current, trustedSenders: next(current.trustedSenders) }))}
    />
  );
}

/** Asked before sending to anyone is allowed: the safer answer is the one that has the focus. */
function AnyoneDialog({ open, onChosen, onAnyone }: { open: boolean; onChosen: () => void; onAnyone: () => void }) {
  const safe = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onChosen()}>
      {/* The dialog would focus the first button, which is the risky one: the safe one gets the focus. */}
      <DialogContent
        className="max-w-md"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          safe.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Let the CLI send to anyone without asking?</DialogTitle>
          <DialogDescription>
            If an email tricks your agent, it could send your mail or files to a stranger, and a sent message can&apos;t be taken back. Allowing only the people you choose is safer.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" onClick={onAnyone}>
            Allow anyone
          </Button>
          <Button ref={safe} type="button" onClick={onChosen}>
            Allow only chosen people
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Asked before sign-in codes are given to the CLI without asking: the safer answer is the one that has the focus. */
function CodesDialog({ open, onKeep, onAlways }: { open: boolean; onKeep: () => void; onAlways: () => void }) {
  const safe = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onKeep()}>
      {/* The dialog would focus the first button, which is the risky one: the safe one gets the focus. */}
      <DialogContent
        className="max-w-md"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          safe.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Give sign-in codes to the CLI without asking?</DialogTitle>
          <DialogDescription>
            Sign-in and reset codes let anyone who has them into your accounts. With this on, mail that carries a code is no longer withheld from your agent, and an email written to trick it can make it pass the code on.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" onClick={onAlways}>
            Always give codes
          </Button>
          <Button ref={safe} type="button" onClick={onKeep}>
            Keep asking
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const ASK_OPTIONS: Record<AskCommand, readonly { value: AskMode; label: string }[]> = {
  send: [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }, { value: "always", label: "Anyone" }],
  unsubscribe: [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }, { value: "always", label: "Always" }],
  invitation: [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }, { value: "always", label: "Always" }],
  code: [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }, { value: "always", label: "Always" }],
  delete: [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }],
  "save-attachment": [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }],
  "categories delete": [{ value: "off", label: "Off" }, { value: "ask", label: "Ask" }],
};

/** The commands that cannot be undone: each is off, asks first (the default), or goes ahead. Sending also has the list of people it may go to. */
function AskGroup({ group, settings, update }: { group: CliGroupDef; settings: CliSettings; update: Change }) {
  const [askAnyone, setAskAnyone] = useState(false);
  const [askCodes, setAskCodes] = useState(false);
  const commands = (CLI_COMMANDS as readonly CliCommandDef[]).filter((command) => command.group === group.id);
  const set = (command: AskCommand, mode: AskMode) => update((current) => ({ ...current, ask: { ...current.ask, [command]: mode } }));
  return (
    <section className="space-y-1">
      <div className="space-y-0.5">
        <SettingsSectionTitle title={group.title} />
        <p className="text-xs text-muted-foreground">{group.description}</p>
      </div>
      <div className="[&>*+*]:edge-t">
        {commands.map((entry) => {
          const command = entry.id as AskCommand;
          return (
            <div key={command}>
              <div className="flex items-center justify-between gap-4 py-2">
                <div className="min-w-0 space-y-0.5">
                  <code className="block truncate font-mono text-xs font-medium">{entry.usage}</code>
                  <p className="text-xs text-muted-foreground">{entry.summary}</p>
                  {command === "send" && settings.ask.send === "always" && (
                    <p className="text-xs text-amber">Sending to anyone is allowed without asking.</p>
                  )}
                </div>
                <div className="w-56 shrink-0">
                  <SettingsSegmentedField
                    ariaLabel={`When the CLI uses ${command}`}
                    value={settings.ask[command]}
                    options={ASK_OPTIONS[command]}
                    onValueChange={(mode) => {
                      if (mode === "always" && command === "send") setAskAnyone(true);
                      else if (mode === "always" && command === "code") setAskCodes(true);
                      else void set(command, mode);
                    }}
                  />
                </div>
              </div>
              {command === "send" && settings.ask.send !== "off" && <AllowedRecipients settings={settings} update={update} />}
              {command === "save-attachment" && settings.ask["save-attachment"] !== "off" && <TrustedSenders settings={settings} update={update} />}
            </div>
          );
        })}
      </div>
      <AnyoneDialog
        open={askAnyone}
        onChosen={() => {
          setAskAnyone(false);
          if (settings.ask.send === "always") void set("send", "ask");
        }}
        onAnyone={() => {
          setAskAnyone(false);
          void set("send", "always");
        }}
      />
      <CodesDialog
        open={askCodes}
        onKeep={() => {
          setAskCodes(false);
          if (settings.ask.code === "always") void set("code", "ask");
        }}
        onAlways={() => {
          setAskCodes(false);
          void set("code", "always");
        }}
      />
    </section>
  );
}

function Group({ group, settings, update }: { group: CliGroupDef; settings: CliSettings; update: Change }) {
  if (group.id === "ask") return <AskGroup group={group} settings={settings} update={update} />;
  const commands = (CLI_COMMANDS as readonly CliCommandDef[]).filter((command) => command.group === group.id);
  const switchable = commands.filter((command) => command.always !== true);
  const isOn = (command: CliCommandDef) => command.always === true || !settings.disabled.includes(command.id as CliCommandId);
  const allOn = switchable.every(isOn);
  const setCommand = (command: CliCommandDef, on: boolean) =>
    update((current) => ({
      ...current,
      disabled: on ? current.disabled.filter((id) => id !== command.id) : [...current.disabled, command.id as CliCommandId],
    }));
  const setGroup = (on: boolean) =>
    update((current) => ({
      ...current,
      disabled: on
        ? current.disabled.filter((id) => !switchable.some((command) => command.id === id))
        : [...new Set([...current.disabled, ...switchable.map((command) => command.id as CliCommandId)])],
    }));
  return (
    <section className="space-y-1">
      <div className="flex items-center justify-between gap-4">
        <div className="space-y-0.5">
          <SettingsSectionTitle title={group.title} />
          <p className="text-xs text-muted-foreground">{group.description}</p>
        </div>
        {switchable.length > 0 && (
          <Switch aria-label={`Allow every ${group.title.toLowerCase()} command`} checked={allOn} onCheckedChange={setGroup} />
        )}
      </div>
      <div className="[&>*+*]:edge-t">
        {commands.map((command) => (
          <CommandRow key={command.id} command={command} on={isOn(command)} onChange={(on) => void setCommand(command, on)} />
        ))}
      </div>
    </section>
  );
}

/** Asked before links are shown in full: the safer answer is the one that has the focus. */
function FullLinksDialog({ open, onKeep, onShow }: { open: boolean; onKeep: () => void; onShow: () => void }) {
  const safe = useRef<HTMLButtonElement>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onKeep()}>
      {/* The dialog would focus the first button, which is the risky one: the safe one gets the focus. */}
      <DialogContent
        className="max-w-md"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          safe.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Show full links to the CLI?</DialogTitle>
          <DialogDescription>
            Password reset and sign-in links let anyone who has them into your accounts. With full links, your agent decides on its own which links are safe, and an email written to trick it can make it open one.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="outline" onClick={onShow}>
            Show full links
          </Button>
          <Button ref={safe} type="button" onClick={onKeep}>
            Keep links hidden
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The CLI page: whether AI agents on this computer may read mail through the `minimail` command, which
 * commands they have, and the skill that teaches them to use it. Everything is checked by MiniMail
 * itself when a command arrives; this page only chooses what it allows.
 */
export function CliTab() {
  const { state, update } = useCli();
  const [askLinks, setAskLinks] = useState(false);
  if (!state) return <SettingsPageHeader title="CLI" />;
  const { settings } = state;
  const off = !settings.enabled;

  return (
    <div className="space-y-6">
      <SettingsPageHeader title="CLI" />
      <p className="max-w-2xl text-sm text-muted-foreground">
        AI agents on this computer, such as Claude Code or Codex, can use the <code className="font-mono text-xs">minimail</code> command. They can only do what is switched on here. {settings.ask.code === "always" ? "Messages with sign-in codes are given without asking." : "Messages with sign-in codes are withheld."}
      </p>

      <div className="max-w-2xl space-y-3">
        <CliAllowField id="cli-enabled" state={state} update={update} />
      </div>

      <div className={cn("max-w-2xl space-y-6", off && "pointer-events-none opacity-50")} aria-disabled={off}>
        <SettingsSwitchField
          id="cli-path"
          label="Use minimail in your terminal"
          description={`Adds a link at ${state.pathLink.path}, which must be on your PATH.`}
          checked={settings.pathLink}
          onCheckedChange={(pathLink) => void update((current) => ({ ...current, pathLink }))}
        />
        {settings.enabled && settings.pathLink && !state.pathLink.installed && (
          <p role="alert" className="-mt-3 text-xs text-destructive">
            The link was not added. The Log says why (a file of your own may already be there).
          </p>
        )}
        <Separator />
        <CliSkillsSection state={state} update={update} />
        <Separator />
        {CLI_GROUPS.map((group) => (
          <Group key={group.id} group={group} settings={settings} update={update} />
        ))}

        <SettingsSwitchField
          id="cli-hide-links"
          label="Hide links in mail"
          description="Shows each link as [link host]."
          checked={settings.hideLinks}
          onCheckedChange={(hide) => (hide ? void update((current) => ({ ...current, hideLinks: true })) : setAskLinks(true))}
        />
        {!settings.hideLinks && (
          <p className="-mt-3 text-xs text-amber">
            Full links are shown to the agent.
          </p>
        )}

      </div>

      <FullLinksDialog
        open={askLinks}
        onKeep={() => setAskLinks(false)}
        onShow={() => {
          setAskLinks(false);
          void update((current) => ({ ...current, hideLinks: false }));
        }}
      />
    </div>
  );
}
