import { Check, ChartColumn, CircleAlert, Download, LoaderCircle, Mail, NotebookPen, RefreshCw, Send, Settings, type LucideIcon } from "lucide-react";

import { accountLabel } from "@shared/accounts";
import type { AppEvent } from "@shared/events";
import { hintText, shortcutHint, type ShortcutId } from "@shared/shortcuts";
import type { Account, MailFolder, HistoryState } from "@shared/types";
import { updateButton } from "@shared/updates";

import { AddExtension, type ExtensionTabs } from "./extension-tabs";
import { categoryMenuIcon } from "./category-icon";
import { LogPopover } from "@/components/mail/log-popover";
import { FLAT_KEY } from "@/components/ui/keys";
import { ShortcutHint } from "@/components/ui/keyboard-shortcut-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsMac } from "@/hooks/use-platform";
import { useShortcutHints } from "@/hooks/use-shortcut-hints";
import { useShortcuts } from "@/hooks/use-shortcuts";
import { useUpdateState } from "@/hooks/use-update-state";
import { FOLDER_TITLES, historyLabel } from "@/lib/format";
import { runUpdateStep } from "@/lib/updates";
import { cn } from "@/lib/utils";

/**
 * Shown only while an update is waiting, downloading or ready to restart: one button for the step it is at (the wording
 * of `updateButton`, the same as in Settings), in the full highlight color so it draws the eye.
 */
function UpdateButton() {
  const state = useUpdateState();
  const button = updateButton(state);
  if (!button || state.status === "idle" || state.status === "current" || state.status === "checking") return null;
  const busy = state.status === "downloading" || state.status === "installing";
  const Icon = busy ? LoaderCircle : state.status === "downloaded" ? RefreshCw : Download;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={button.label}
          disabled={button.disabled}
          onClick={() => void runUpdateStep(button.step)}
          className={cn(
            "electron-no-drag relative flex size-9 items-center justify-center rounded-full",
            FLAT_KEY,
            // A raised insert in the full highlight color, like the folder you are in and the Compose button.
            "grain bg-sidebar-primary text-sidebar-primary-foreground shadow-raise-1 hover:bg-sidebar-primary",
          )}
        >
          <Icon className={cn("size-5", busy && "animate-spin")} />
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{button.label}</TooltipContent>
    </Tooltip>
  );
}

interface RailButtonProps {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  onClick?: () => void;
  /** Its shortcut (⌘1…⌘4 by default): named in the tooltip, and over the icon while the command key is held. */
  shortcut?: string;
  showHint?: boolean;
  /** A count shown on the corner of the icon; nothing shows at 0. */
  badge?: number;
  /** What the count is of, said after it in the tooltip when the label does not tell. */
  badgeNote?: string;
}

function RailButton({ icon: Icon, label, active = false, onClick, shortcut, showHint = false, badge = 0, badgeNote }: RailButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-current={active ? "page" : undefined}
          onClick={onClick}
          className={cn(
            "electron-no-drag relative flex size-9 items-center justify-center rounded-full",
            FLAT_KEY,
            // The folder you are in is a raised insert in the full highlight color, like the Compose button.
            active && "grain bg-sidebar-primary text-sidebar-primary-foreground shadow-raise-1 hover:bg-sidebar-primary",
          )}
        >
          <Icon className={cn("size-5 transition-opacity", showHint && "opacity-25")} />
          {showHint && shortcut && (
            <span
              aria-hidden
              className="absolute inset-0 flex items-center justify-center text-xs font-semibold tabular-nums"
            >
              {shortcut}
            </span>
          )}
          {badge > 0 && (
            <span
              aria-hidden
              className={cn(
                "absolute -right-1 -top-1 min-w-4 rounded-full px-1 text-center text-[10px] font-semibold leading-4 tabular-nums shadow-raise-3",
                // On the highlighted (current) folder the badge flips so it still stands out.
                active ? "bg-background text-sidebar-primary" : "bg-sidebar-primary text-sidebar-primary-foreground",
              )}
            >
              {badge}
            </span>
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">
        {label}
        {badge > 0 && ` (${badge}${badgeNote ? ` ${badgeNote}` : ""})`}
        {shortcut && <ShortcutHint hint={shortcut} />}
      </TooltipContent>
    </Tooltip>
  );
}

const FOLDER_BUTTONS: { folder: MailFolder; icon: LucideIcon }[] = [
  { folder: "drafts", icon: NotebookPen },
  { folder: "sent", icon: Send },
];

interface RailProps {
  folder: MailFolder;
  /** The Dashboard is on screen instead of a folder. */
  dashboard: boolean;
  extensions?: ExtensionTabs;
  activeExtension?: string;
  onOpenDashboard: () => void;
  accounts: readonly Account[];
  onNavigate: (folder: MailFolder) => void;
  /** Drafts saved on this computer, across every account; shown as a badge on the Drafts button. */
  drafts?: number;
  /** Messages waiting to be sent later, across every account; shown as a badge on the Sent button. */
  scheduled?: number;
  /** The settings dialog opens from the button at the bottom. */
  onOpenSettings: () => void;
  /** AI sorting is off (no key); flagged on the settings button. */
  aiOff: boolean;
  /** Conversations the AI is still sorting; a spinner above Settings shows while this is above 0. */
  sorting?: number;
  /** How far a sort of stored mail is, while one runs. It takes the place of the count above. */
  storedSort?: { done: number; total: number };
  /**
   * The servers are still answering a list. `downloading`: nothing is on screen yet, the mail is
   * being downloaded; `checking`: the copy saved on this computer is shown meanwhile. The same
   * spinner as sorting, so there is one place to look.
   */
  syncing?: "downloading" | "checking";
  /** While `syncing`: the accounts whose server has not answered yet. The others have. */
  pendingAccounts?: ReadonlySet<string>;
  /** The accounts whose older mail is downloading, with how far each is. The same spinner, with a count. */
  history?: HistoryState["accounts"];
  /** The accounts whose last list failed; the spinner's card says they could not be reached. */
  failedAccounts?: ReadonlySet<string>;
  /** The Retry that belongs to an event raised by this page, if one is still available. */
  retryFor: (event: AppEvent) => (() => void) | undefined;
}

const SYNCING_TEXT = {
  downloading: "Downloading your mail from the server. It will appear here as it arrives.",
  checking: "Checking the server. What you see is the copy saved on this computer; it updates when the server answers.",
} as const;

/** One line per account in the spinner's card: waiting, answered, or failed. */
function AccountSyncList({
  accounts,
  pending,
  failed,
}: {
  accounts: readonly Account[];
  pending: ReadonlySet<string>;
  failed: ReadonlySet<string>;
}) {
  if (accounts.length < 2) return null;
  return (
    <ul className="mt-1.5 space-y-0.5">
      {accounts.map((account) => {
        const state = pending.has(account.id) ? "loading" : failed.has(account.id) ? "failed" : "loaded";
        return (
          <li key={account.id} className="flex items-center gap-1.5">
            {state === "loading" ? (
              <LoaderCircle aria-hidden className="size-3 shrink-0 animate-spin" />
            ) : state === "failed" ? (
              <CircleAlert aria-hidden className="size-3 shrink-0 text-amber" />
            ) : (
              <Check aria-hidden className="size-3 shrink-0 text-success" />
            )}
            <span className="min-w-0 flex-1 truncate">{accountLabel(account)}</span>
            <span className="shrink-0 opacity-70">
              {state === "loading" ? "Checking" : state === "failed" ? "Failed" : "Up to date"}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function storedSortLabel({ done, total }: { done: number; total: number }): string {
  return `Sorting your mail: ${done.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`;
}

function activityLabel(
  sorting: number,
  syncing: "downloading" | "checking" | undefined,
  history: HistoryState["accounts"],
  storedSort?: { done: number; total: number },
  tabDownloads?: string,
): string {
  const parts: string[] = [];
  if (tabDownloads) parts.push(tabDownloads);
  if (history.length > 0) parts.push(historyLabel(history));
  if (syncing) parts.push(syncing === "downloading" ? "Downloading your mail" : "Checking for new mail");
  if (storedSort) parts.push(storedSortLabel(storedSort));
  else if (sorting > 0) parts.push(`Sorting ${sorting} new ${sorting === 1 ? "email" : "emails"}`);
  return parts.join(". ");
}

/** Slim left navigation: inbox, folder shortcuts, and the settings button. */
export function Rail({
  folder,
  dashboard,
  extensions,
  activeExtension,
  onOpenDashboard,
  onNavigate,
  drafts = 0,
  scheduled = 0,
  onOpenSettings,
  aiOff,
  sorting = 0,
  storedSort,
  syncing,
  pendingAccounts,
  failedAccounts,
  accounts,
  retryFor,
  history = [],
}: RailProps) {
  const isMac = useIsMac();
  const hints = useShortcutHints(isMac);
  const shortcuts = useShortcuts();
  const settingsHint = shortcutHint(shortcuts.settings);
  const pending = extensions?.tabs.reduce((count, tab) => count + tab.downloading, 0) ?? 0;
  const tabDownloads = pending ? `Downloading message text for sidebar tabs · ${pending} left` : undefined;
  /** The folder's shortcut as text, and whether it uses ⌘ / Ctrl: only those show while that key is held. */
  const shortcut = (id: ShortcutId) => {
    const chosen = shortcuts[id];
    const hint = shortcutHint(chosen);
    return { shortcut: hint === undefined ? undefined : hintText(hint, isMac), showHint: hints && Boolean(chosen?.mod) };
  };

  return (
    // The outer wrapper insets the rail from the window edges (top clears the macOS traffic lights).
    <div className="electron-window-drag flex shrink-0 pb-3 pl-3 pr-3 pt-12">
      <nav aria-label="Folders" className="flex w-[48px] flex-col items-center py-3">
        <div className="flex min-h-0 w-full flex-col items-center gap-1.5 overflow-y-auto py-1 [&>button]:shrink-0">
          <RailButton
            icon={ChartColumn}
            label="Dashboard"
            active={dashboard}
            onClick={onOpenDashboard}
            {...shortcut("dashboard")}
          />
          <span aria-hidden className="groove-h my-1.5 w-6" />
          <RailButton
            icon={Mail}
            label={FOLDER_TITLES.inbox}
            active={!activeExtension && !dashboard && folder === "inbox"}
            onClick={() => onNavigate("inbox")}
            {...shortcut("inboxFolder")}
          />
          {FOLDER_BUTTONS.map(({ folder: target, icon }) => (
            <RailButton
              key={target}
              icon={icon}
              label={FOLDER_TITLES[target]}
              active={!activeExtension && !dashboard && folder === target}
              onClick={() => onNavigate(target)}
              badge={target === "drafts" ? drafts : scheduled}
              badgeNote={target === "sent" ? "scheduled" : undefined}
              {...shortcut(target === "drafts" ? "draftsFolder" : "sentFolder")}
            />
          ))}
          {extensions && <>
            <span aria-hidden className="groove-h my-1.5 w-6 shrink-0" />
            {extensions.tabs.filter((tab) => tab.enabled).map((tab) => (
              <RailButton key={tab.id} icon={categoryMenuIcon(tab.icon)} label={tab.name} active={activeExtension === tab.id}
                badge={tab.badge} onClick={() => extensions.select({ id: tab.id, preview: false })} />
            ))}
            <AddExtension tabs={extensions} />
          </>}
        </div>

        <div className="mt-auto flex flex-col items-center gap-3">
          {(sorting > 0 || storedSort || syncing || history.length > 0 || tabDownloads) && (
            <Tooltip>
              <TooltipTrigger asChild>
                <div
                  role="status"
                  aria-label={activityLabel(sorting, syncing, history, storedSort, tabDownloads)}
                  className="electron-no-drag relative flex size-9 items-center justify-center rounded-full text-sidebar-primary"
                >
                  <LoaderCircle className="size-5 animate-spin" />
                  {sorting > 0 && !storedSort && (
                    <span className="absolute -right-0.5 -top-0.5 min-w-4 rounded-full bg-sidebar-primary px-1 text-center text-[10px] font-semibold leading-4 text-sidebar-primary-foreground shadow-raise-3">
                      {sorting > 99 ? "99+" : sorting}
                    </span>
                  )}
                </div>
              </TooltipTrigger>
              <TooltipContent side="right" className="max-w-64">
                {tabDownloads && <p>{tabDownloads}</p>}
                {syncing && <p>{SYNCING_TEXT[syncing]}</p>}
                {syncing && (
                  <AccountSyncList
                    accounts={accounts}
                    pending={pendingAccounts ?? new Set()}
                    failed={failedAccounts ?? new Set()}
                  />
                )}
                {history.length > 0 && <p>{historyLabel(history)}</p>}
                {storedSort && <p>{storedSortLabel(storedSort)}. Stop it under Settings, Categories, Sort mail again.</p>}
                {sorting > 0 && !storedSort && (
                  <p>
                    Sorting {sorting} new {sorting === 1 ? "email" : "emails"} into your categories. They will appear
                    there when done.
                  </p>
                )}
              </TooltipContent>
            </Tooltip>
          )}
          <UpdateButton />
          <LogPopover retryFor={retryFor} />
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label="Settings"
                onClick={onOpenSettings}
                className={`electron-no-drag relative flex size-9 items-center justify-center rounded-full outline-none ${FLAT_KEY}`}
              >
                <Settings className="size-5" />
                {aiOff && (
                  <span
                    className="absolute right-0 top-0 size-2.5 rounded-full bg-amber shadow-raise-3 ring-2 ring-background"
                    aria-label="AI categorization is off"
                  />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">
              Settings
              {settingsHint && <ShortcutHint hint={settingsHint} />}
            </TooltipContent>
          </Tooltip>
        </div>
      </nav>
    </div>
  );
}
