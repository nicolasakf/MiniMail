import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { Bell, Keyboard, Palette, PenLine, SlidersHorizontal, Sparkles, SquareTerminal, Tags, User, Users, type LucideIcon } from "lucide-react";

import type { Account, AiStatus, Category, CategoryState } from "@shared/types";

import { AccountsPanel } from "@/components/mail/accounts-panel";
import { CategoriesPanel } from "@/components/mail/categories-panel";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FLAT_KEY_IN } from "@/components/ui/keys";
import { cn } from "@/lib/utils";

import { AdvancedTab } from "./advanced-tab";
import { AiFeaturesTab } from "./ai-features-tab";
import { CliTab } from "./cli-tab";
import { AppearanceTab } from "./appearance-tab";
import { DefaultMailField } from "./default-mail-field";
import { NotificationsTab } from "./notifications-tab";
import { SendersTab } from "./senders-tab";
import { ShortcutsTab } from "./shortcuts-tab";
import { SignaturesTab } from "./signatures-tab";

export const SETTINGS_TABS = ["appearance", "accounts", "signatures", "categories", "ai-features", "senders", "notifications", "shortcuts", "cli", "advanced"] as const;
export type SettingsTab = (typeof SETTINGS_TABS)[number];

const NAV: { id: SettingsTab; title: string; icon: LucideIcon }[] = [
  { id: "appearance", title: "Appearance", icon: Palette },
  { id: "accounts", title: "Accounts", icon: Users },
  { id: "signatures", title: "Signatures", icon: PenLine },
  { id: "categories", title: "Categories", icon: Tags },
  { id: "ai-features", title: "AI Features", icon: Sparkles },
  { id: "senders", title: "Senders", icon: User },
  { id: "notifications", title: "Notifications", icon: Bell },
  { id: "shortcuts", title: "Shortcuts", icon: Keyboard },
  { id: "cli", title: "CLI", icon: SquareTerminal },
  { id: "advanced", title: "Advanced", icon: SlidersHorizontal },
];

interface SettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The page to show when the dialog opens. */
  initialTab: SettingsTab;
  /** Open the Accounts page on the add-account picker. */
  startAdding: boolean;
  accounts: readonly Account[];
  categories: readonly Category[];
  ai: AiStatus | null;
  onAccountsChanged: () => void;
  onCategoryState: (state: CategoryState) => void;
  /** Filled with whether something is being written that closing the dialog would lose. */
  unsavedRef: React.RefObject<(() => boolean) | null>;
}

function NavButton({
  title,
  icon: Icon,
  active,
  flag,
  onClick,
}: {
  title: string;
  icon: LucideIcon;
  active: boolean;
  /** A small amber dot with this accessible name, for a page that needs attention. */
  flag?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex h-8 w-full items-center gap-2 rounded-[10px] p-2 text-left text-sm outline-none",
        // The sidebar is a level-2 plate, so a page under the pointer rises one level higher.
        active ? "corner-squircle press-sink key-on font-medium text-sidebar-primary" : cn(FLAT_KEY_IN, "hover:plate-3"),
      )}
    >
      <Icon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {flag && <span role="img" aria-label={flag} title={flag} className="size-2 shrink-0 rounded-full bg-amber" />}
    </button>
  );
}

/**
 * Everything that used to live in the account menu, on pages: appearance, accounts, categories,
 * and notifications. The layout follows Orion's settings dialog: a floating sidebar of pages
 * beside the page itself.
 */
export function SettingsDialog({
  open,
  onOpenChange,
  initialTab,
  startAdding,
  accounts,
  categories,
  ai,
  onAccountsChanged,
  onCategoryState,
  unsavedRef,
}: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  /** Pages already opened stay mounted (hidden), so unsaved category edits survive a look at another page. */
  const [visited, setVisited] = useState<ReadonlySet<SettingsTab>>(() => new Set([initialTab]));
  const renaming = useRef(false);
  const signatureEscape = useRef<(() => void) | null>(null);
  const unsavedCategories = useRef(false);

  useEffect(() => {
    unsavedRef.current = () => open && (renaming.current || signatureEscape.current !== null || unsavedCategories.current);
  }, [open, unsavedRef]);

  useEffect(() => {
    if (!open) return;
    unsavedCategories.current = false;
    setTab(initialTab);
    setVisited(new Set([initialTab]));
  }, [open, initialTab]);

  const setRenaming = useCallback((value: boolean) => {
    renaming.current = value;
  }, []);
  const setCategoriesDirty = useCallback((dirty: boolean) => {
    unsavedCategories.current = dirty;
  }, []);

  const show = (next: SettingsTab) => {
    setTab(next);
    setVisited((previous) => new Set(previous).add(next));
  };

  const page = (id: SettingsTab, content: ReactNode) =>
    visited.has(id) ? (
      <div key={id} hidden={tab !== id} className={tab === id ? "min-h-full" : undefined}>
        {content}
      </div>
    ) : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex h-[85vh] w-[90vw] max-w-4xl flex-col gap-0 overflow-hidden p-0"
        onEscapeKeyDown={(event) => {
          // Escape while an account alias is being edited cancels the edit; the dialog stays open.
          if (renaming.current) event.preventDefault();
          // While a signature is being written, Escape never closes the dialog over it.
          if (tab === "signatures" && signatureEscape.current) {
            event.preventDefault();
            signatureEscape.current();
          }
          // Escape in a box whose suggestions are open only closes them.
          const target = event.target;
          if (target instanceof HTMLElement && target.getAttribute("aria-expanded") === "true") event.preventDefault();
        }}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Appearance, accounts, signatures, categories, AI features, senders, notifications, keyboard shortcuts, the command line for AI agents and advanced choices.</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 gap-3 p-3">
          <nav
            aria-label="Settings pages"
            className="corner-squircle plate-2 flex w-60 shrink-0 flex-col gap-2 overflow-hidden rounded-2xl p-2 text-sidebar-foreground"
          >
            <div className="flex h-12 items-center px-2 text-sm font-semibold">Settings</div>
            <div className="flex flex-col gap-1">
              {NAV.map((item) => (
                <NavButton
                  key={item.id}
                  title={item.title}
                  icon={item.icon}
                  active={tab === item.id}
                  flag={item.id === "categories" && ai !== null && !ai.configured ? "AI sorting is off" : undefined}
                  onClick={() => show(item.id)}
                />
              ))}
            </div>
          </nav>
          {/* The scrollbar starts below the dialog's close button, which sits in the top right corner. */}
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto p-6 [&::-webkit-scrollbar-track]:mt-8">
            {page("appearance", <AppearanceTab />)}
            {page(
              "accounts",
              <div className="flex max-w-2xl flex-col gap-6">
                <AccountsPanel
                  startAdding={startAdding}
                  accounts={accounts}
                  onChanged={onAccountsChanged}
                  onRenamingChange={setRenaming}
                />
                <div className="edge-t pt-3">
                  <DefaultMailField />
                </div>
              </div>,
            )}
            {page("signatures", <SignaturesTab accounts={accounts} escapeRef={signatureEscape} />)}
            {page("categories", <CategoriesPanel categories={categories} ai={ai} onState={onCategoryState} onDirtyChange={setCategoriesDirty} />)}
            {page("ai-features", <AiFeaturesTab ai={ai} onState={onCategoryState} />)}
            {page("senders", <SendersTab accounts={accounts} />)}
            {page("notifications", <NotificationsTab accounts={accounts} categories={categories} onOpenSenders={() => show("senders")} />)}
            {/* Unmounted when another page shows, so a half-recorded shortcut does not keep catching keys. */}
            {tab === "shortcuts" && page("shortcuts", <ShortcutsTab />)}
            {page("cli", <CliTab />)}
            {page("advanced", <AdvancedTab />)}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
