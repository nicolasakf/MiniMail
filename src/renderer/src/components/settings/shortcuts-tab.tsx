import { useEffect, useState } from "react";

import { RotateCcw } from "lucide-react";

import {
  DEFAULT_SHORTCUTS,
  isAssignable,
  sameShortcut,
  SHORTCUT_COMMANDS,
  SHORTCUT_GROUPS,
  shortcutHint,
  shortcutOfPress,
  shortcutOwner,
  type Shortcut,
  type ShortcutCommand,
} from "@shared/shortcuts";

import { Button } from "@/components/ui/button";
import { KeyboardShortcutBadge, shortcutSequence } from "@/components/ui/keyboard-shortcut-badge";
import { FLAT_KEY } from "@/components/ui/keys";
import { Separator } from "@/components/ui/separator";
import { useIsMac } from "@/hooks/use-platform";
import { resetShortcuts, setShortcut, useShortcuts } from "@/hooks/use-shortcuts";
import { cn } from "@/lib/utils";

import { SettingsPageHeader, SettingsSectionTitle, SettingsSegmentedField } from "./fields";

const PRESSES: { value: "once" | "twice"; label: string }[] = [
  { value: "once", label: "Once" },
  { value: "twice", label: "Twice" },
];

/** Keys the system uses to quit, close, hide and minimize: they keep working while a key is awaited. */
const WINDOW_KEYS: ReadonlySet<string> = new Set(["q", "w", "h", "m"]);

/** The keys with a fixed meaning, listed for reference. Trash follows how often its own shortcut is pressed. */
function fixedShortcuts(trashTwice: boolean): { label: string; hints: string[] }[] {
  return [
    { label: "Move up or down", hints: ["↑", "↓"] },
    { label: "Open conversation", hints: ["↵"] },
    { label: "Move to Trash", hints: [trashTwice ? "⌫ ⌫" : "⌫"] },
    { label: "Back or close", hints: ["Esc"] },
    { label: "Next view", hints: ["Tab"] },
    { label: "Select all", hints: ["⌘A"] },
    { label: "Undo", hints: ["⌘Z"] },
    { label: "Next or previous match", hints: ["⌘G", "⌘⇧G"] },
    { label: "Send", hints: ["⌘↵"] },
  ];
}

/** A hint's keys; one pressed twice ("D D") shows as two badges. */
function Keys({ hint }: { hint: string }) {
  return (
    <span className="flex items-center gap-1">
      {hint.split(" ").map((press, index) => (
        <KeyboardShortcutBadge key={index} sequence={shortcutSequence(press)} />
      ))}
    </span>
  );
}

interface Replacing {
  command: ShortcutCommand;
  shortcut: Shortcut;
  owner: ShortcutCommand;
}

/**
 * Settings, Shortcuts: what each command answers to. A click on a shortcut waits for the next key;
 * giving one that another command has asks before taking it away.
 */
export function ShortcutsTab() {
  const isMac = useIsMac();
  const shortcuts = useShortcuts();
  const [recording, setRecording] = useState<ShortcutCommand | null>(null);
  const [refused, setRefused] = useState(false);
  const [replacing, setReplacing] = useState<Replacing | null>(null);

  const record = (command: ShortcutCommand | null) => {
    setRecording(command);
    setRefused(false);
    setReplacing(null);
  };

  /** Gives the command these keys, asking first when another command has them. */
  const give = (command: ShortcutCommand, shortcut: Shortcut) => {
    const owner = shortcutOwner(shortcuts, command.id, shortcut);
    record(null);
    if (owner) setReplacing({ command, shortcut, owner });
    else setShortcut(command.id, shortcut);
  };

  useEffect(() => {
    if (!recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Tab") {
        record(null); // moves on as usual
        return;
      }
      if ((isMac ? event.metaKey : event.ctrlKey) && WINDOW_KEYS.has(event.key.toLowerCase())) return;
      // Caught before the dialog and the app, so Escape does not close the page and ⌘, does nothing else.
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || ["Shift", "Control", "Meta", "Alt", "CapsLock"].includes(event.key)) return;
      if (event.key === "Escape") {
        record(null);
      } else if (event.key === "Backspace" || event.key === "Delete") {
        setShortcut(recording.id, null);
        record(null);
      } else {
        const press = shortcutOfPress(event, isMac);
        if (!press || !isAssignable(press)) {
          setRefused(true);
          return;
        }
        // How often it has to be pressed stays as it was.
        const twice = recording.confirmable && (shortcuts[recording.id] ?? recording.default).twice;
        give(recording, twice ? { ...press, twice: true } : press);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
    // record and give only read what these already list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recording, shortcuts, isMac]);

  const changed = SHORTCUT_COMMANDS.some(({ id }) => !sameShortcut(shortcuts[id], DEFAULT_SHORTCUTS[id]));

  const row = (command: ShortcutCommand) => {
    const shortcut = shortcuts[command.id];
    const hint = shortcutHint(shortcut);
    const isRecording = recording?.id === command.id;
    const asking = replacing?.command.id === command.id ? replacing : null;
    return (
      <div key={command.id} className="py-0.5">
        <div className="flex min-h-9 items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-sm">{command.label}</span>
          {command.confirmable && (
            <SettingsSegmentedField
              compact
              ariaLabel={`How often to press for ${command.label}`}
              value={shortcut?.twice ? "twice" : "once"}
              options={PRESSES}
              disabled={!shortcut}
              onValueChange={(value) => {
                if (!shortcut) return;
                const { twice: _twice, ...keys } = shortcut;
                setShortcut(command.id, value === "twice" ? { ...keys, twice: true } : keys);
              }}
            />
          )}
          <span className="flex size-8 shrink-0 items-center justify-center">
            {!sameShortcut(shortcut, DEFAULT_SHORTCUTS[command.id]) && (
              <Button
                size="icon"
                variant="ghost"
                className="size-8"
                aria-label={`Reset ${command.label}`}
                title="Reset"
                onClick={() => {
                  record(null);
                  give(command, command.default);
                }}
              >
                <RotateCcw />
              </Button>
            )}
          </span>
          <button
            type="button"
            aria-label={`Shortcut for ${command.label}: ${isRecording ? "press a key" : (hint ?? "none")}`}
            onClick={() => record(command)}
            onBlur={() => {
              if (isRecording) record(null);
            }}
            className={cn(
              "flex h-8 w-28 shrink-0 items-center justify-center text-xs text-muted-foreground outline-none",
              isRecording ? "corner-squircle key-on rounded-[10px] text-sidebar-primary" : cn(FLAT_KEY, "rounded-[10px] text-muted-foreground"),
            )}
          >
            {isRecording ? "Press a key" : hint ? <Keys hint={hint} /> : "None"}
          </button>
        </div>
        {isRecording && (
          <p role="status" className="pt-1 text-right text-xs text-muted-foreground">
            {refused ? <span className="text-amber">That key cannot be used. </span> : null}
            Esc cancels, ⌫ removes the shortcut.
          </p>
        )}
        {asking && (
          <div role="alert" className="flex items-center justify-end gap-2 pt-1 text-xs">
            <span className="text-amber">
              {shortcutHint({ ...asking.shortcut, twice: false })} is used by {asking.owner.label}.
            </span>
            <Button
              size="sm"
              variant="ghost"
              className="h-7"
              onClick={() => {
                setShortcut(asking.command.id, asking.shortcut);
                setReplacing(null);
              }}
            >
              Replace
            </Button>
            <Button size="sm" variant="ghost" className="h-7" onClick={() => setReplacing(null)}>
              Cancel
            </Button>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6">
      <SettingsPageHeader
        title="Shortcuts"
        action={
          <Button
            size="sm"
            variant="ghost"
            className="mr-8"
            disabled={!changed}
            onClick={() => {
              record(null);
              resetShortcuts();
            }}
          >
            Reset all
          </Button>
        }
      />

      {SHORTCUT_GROUPS.map(({ id, title }) => (
        <section key={id} className="max-w-2xl space-y-1">
          <SettingsSectionTitle title={title} />
          {SHORTCUT_COMMANDS.filter((command) => command.group === id).map(row)}
        </section>
      ))}

      <Separator />

      <section className="max-w-2xl space-y-1">
        <SettingsSectionTitle title="Fixed" />
        {fixedShortcuts((shortcuts.trash ?? DEFAULT_SHORTCUTS.trash)?.twice === true).map(({ label, hints }) => (
          <div key={label} className="flex min-h-8 items-center gap-3">
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{label}</span>
            <span className="flex w-28 shrink-0 items-center justify-center gap-1">
              {hints.map((hint) => (
                <Keys key={hint} hint={hint} />
              ))}
            </span>
          </div>
        ))}
      </section>
    </div>
  );
}
