import type { ElementType } from "react";

import { Check, ChevronDown, Sparkles } from "lucide-react";

import { MENTION_LABEL, openInLabel, type MentionApp } from "@shared/mention";
import { shortcutHint } from "@shared/shortcuts";
import type { Thread } from "@shared/threads";

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ShortcutHint } from "@/components/ui/keyboard-shortcut-badge";
import { PLATE_SPLIT_HALF, PLATE_SPLIT_KEY } from "@/components/ui/keys";
import { useMention, type MentionState } from "@/hooks/use-mention";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { mentionThreads } from "@/lib/mention";
import { cn } from "@/lib/utils";

import { AgentLogo } from "./agent-logos";
import { Tip } from "./composer-ui";
import type { MenuEntry } from "./item-menu";

/** An app's logo, 16px unless `className` gives another size. */
function AppIcon({ app, className }: { app: MentionApp; className?: string }) {
  return <AgentLogo app={app.id} className={cn("size-4 shrink-0", className)} />;
}

/** One component per app, kept, so a menu that lists it does not draw it anew each time. */
const iconComponents = new Map<string, ElementType<{ className?: string }>>();
function iconOf(app: MentionApp): ElementType<{ className?: string }> {
  let component = iconComponents.get(app.id);
  if (!component) {
    component = ({ className }) => <AppIcon app={app} className={className} />;
    iconComponents.set(app.id, component);
  }
  return component;
}

/**
 * "Mention to AI" as a split button shaped like the composer's Send, in the panel's own color: the face opens the app used last, the arrow lists
 * the apps found on this computer, and choosing one opens it and puts it on the face. "toolbar" is the email view's,
 * "bar" the bulk bar's (a little lower).
 */
export function MentionButton({ threads, placement = "toolbar" }: { threads: readonly Thread[]; placement?: "toolbar" | "bar" }) {
  const { apps, face, ready, note } = useMention();
  const shortcuts = useShortcuts();
  const inBar = placement === "bar";
  const side = inBar ? "top" : "bottom";
  const usable = ready && face !== null;
  const faceButton = (
    <button
      type="button"
      disabled={!usable}
      onClick={() => face && void mentionThreads(threads, face)}
      aria-label={face ? openInLabel(face.label) : MENTION_LABEL}
      className={cn("grid w-10 place-items-center", PLATE_SPLIT_HALF)}
    >
      {face ? <AppIcon app={face} className={inBar ? "size-4" : "size-[18px]"} /> : <Sparkles className="size-4" />}
    </button>
  );
  const arrow = (
    <button
      type="button"
      disabled={!usable}
      aria-label="Choose an app"
      className={cn("grid w-8 place-items-center", PLATE_SPLIT_HALF)}
    >
      <ChevronDown className="size-4" />
    </button>
  );
  return (
    <div className={cn(PLATE_SPLIT_KEY, "electron-no-drag", inBar ? "h-8" : "h-9")}>
      <Tip
        tip={
          usable ? (
            <>
              {openInLabel(face.label)}
              {shortcutHint(shortcuts.openInApp) ? <ShortcutHint hint={shortcutHint(shortcuts.openInApp)!} /> : null}
            </>
          ) : (
            (note ?? MENTION_LABEL)
          )
        }
        side={side}
        disabled={!usable}
      >
        {faceButton}
      </Tip>
      <span aria-hidden className="groove-v my-1.5" />
      {usable ? (
        <DropdownMenu>
          <Tip tip="Open in…" side={side}>
            <DropdownMenuTrigger asChild>{arrow}</DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align={inBar ? "center" : "start"} side={side} className="min-w-40">
            {apps.map((app) => (
              <DropdownMenuItem key={app.id} onSelect={() => void mentionThreads(threads, app)}>
                <AppIcon app={app} />
                <span className="truncate">{openInLabel(app.label)}</span>
                {app.id === face.id && <Check className="ml-auto text-muted-foreground" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Tip tip={note ?? MENTION_LABEL} side={side} disabled>
          {arrow}
        </Tip>
      )}
    </div>
  );
}

/**
 * The same command in a conversation's context menu: one entry, with the apps in a sub-menu when there are several
 * (the app used last is ticked), or a plain entry for the only one. Greyed out, with the reason, when it cannot be used.
 */
export function mentionEntry({ apps, face, ready, note }: MentionState, threads: readonly Thread[], hint?: string): MenuEntry {
  if (!ready || !face) return { id: "mention", label: MENTION_LABEL, icon: Sparkles, disabled: true, note, run: () => undefined };
  if (apps.length === 1) return { id: "mention", label: openInLabel(face.label), icon: iconOf(face), ...(hint ? { hint } : {}), run: () => void mentionThreads(threads, face) };
  return {
    id: "mention",
    label: openInLabel(face.label),
    icon: iconOf(face),
    ...(hint ? { hint } : {}),
    run: () => undefined,
    children: apps.map(
      (app): MenuEntry => ({
        id: `mention:${app.id}`,
        label: app.label,
        icon: iconOf(app),
        current: app.id === face.id,
        run: () => void mentionThreads(threads, app),
      }),
    ),
  };
}
