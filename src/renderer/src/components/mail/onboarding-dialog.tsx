import { useEffect, useState } from "react";

import { Check, ChevronRight, CircleAlert, TriangleAlert } from "lucide-react";

import type { Account, AiStatus, Category, CategoryState } from "@shared/types";

import { Button } from "@/components/ui/button";
import { CliAllowField, CliSkillsSection } from "@/components/settings/cli-tab";
import { DefaultMailField } from "@/components/settings/default-mail-field";
import { SettingsSwitchField } from "@/components/settings/fields";
import { OlderMailField } from "@/components/settings/older-mail-field";
import { SystemNotificationsNote } from "@/components/settings/system-notifications-note";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCli } from "@/hooks/use-cli";
import { useNotificationSettings } from "@/hooks/use-notification-settings";
import { useSortEstimate } from "@/hooks/use-sort-estimate";
import { api } from "@/lib/api";
import { canContinue, continueHint, firstOpenStep, ONBOARDING_STEPS, type OnboardingStepId } from "@/lib/onboarding";
import { requestTestNotification, testFailureText } from "@/lib/test-notification";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

import { AccountsPanel } from "./accounts-panel";
import { CategoriesPanel } from "./categories-panel";
import { SortRangeField, useSortRangeChoice } from "./sort-range-field";
import { AiKeysList } from "./ai-keys-list";
import { SortEstimateCard } from "./sort-estimate-card";

interface OnboardingDialogProps {
  open: boolean;
  accounts: readonly Account[];
  categories: readonly Category[];
  ai: AiStatus | null;
  onAccountsChanged: () => void;
  onCategoryState: (state: CategoryState) => void;
  /** Closes the guide for good (finished or skipped). */
  onFinish: () => void;
}

/** The steps as a row: done ones carry a check, the current one is filled. */
function Stepper({ current }: { current: OnboardingStepId }) {
  const index = ONBOARDING_STEPS.findIndex((step) => step.id === current);
  return (
    <ol aria-label="Setup steps" className="flex items-center text-xs">
      {ONBOARDING_STEPS.map((step, position) => {
        const done = position < index;
        const active = position === index;
        return (
          <li
            key={step.id}
            aria-current={active ? "step" : undefined}
            // The current step never shrinks, so its title is not cut off when the row is full.
            className={cn("flex items-center gap-1.5", position > 0 && (active ? "flex-[1_0_auto]" : "min-w-0 flex-1"))}
          >
            {position > 0 && <span aria-hidden="true" className={cn("groove-h mx-2 min-w-2 flex-1", (done || active) && "bg-primary")} />}
            <span
              aria-hidden="true"
              className={cn(
                "flex size-5 shrink-0 items-center justify-center rounded-full text-[11px] font-medium",
                (done || active) && "grain bg-primary text-primary-foreground shadow-raise-3",
                !done && !active && "shadow-raise-3 text-muted-foreground",
              )}
            >
              {done ? <Check className="size-3" /> : position + 1}
            </span>
            {/* Only the current step shows its title: the others stay numbers, and keep their name for screen readers. */}
            <span
              className={cn(
                "overflow-hidden whitespace-nowrap transition-[max-width,opacity] duration-200",
                active ? "max-w-40 font-medium opacity-100" : "max-w-0 opacity-0",
              )}
            >
              {step.title}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function StepIntro({ title, children }: { title: string; children: string }) {
  return (
    <div className="space-y-1">
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="text-sm text-muted-foreground">{children}</p>
    </div>
  );
}

/**
 * Notifications: MiniMail shows them only when the system allows it. Turning the switch on shows a test
 * notification, which is also what makes macOS list MiniMail under Notifications in System Settings (an app
 * is listed only after it has shown one); the button below opens System Settings.
 */
function NotificationsStep({ allowed, onAllowedChange }: { allowed: boolean; onAllowedChange: (allowed: boolean) => void }) {
  const { update } = useNotificationSettings();
  /** Why the test did not show, under the switch (no toast: the system notification is the answer when it works). */
  const [problem, setProblem] = useState<string | null>(null);
  const change = (next: boolean) => {
    onAllowedChange(next);
    setProblem(null);
    void update((current) => ({ ...current, enabled: next }));
    if (next) {
      void requestTestNotification().then((result) => {
        if (result.status === "shown") return;
        // Off again, so turning it on tries once more after the person allowed it in System Settings.
        onAllowedChange(false);
        setProblem(testFailureText(result));
      });
    }
  };
  return (
    <div className="space-y-5 px-6 py-5">
      <StepIntro title="Get notified about new mail">
        MiniMail shows a system notification when new mail arrives. Which mail, and how it looks, is set in Settings, under Notifications.
      </StepIntro>
      <div className="space-y-2">
        <SettingsSwitchField
          id="onboarding-notifications"
          label="Allow notifications"
          description="On: shows a test notification."
          checked={allowed}
          onCheckedChange={change}
        />
        {problem && (
          <p role="alert" className="flex items-start gap-1.5 text-xs text-destructive">
            <CircleAlert className="mt-0.5 size-3.5 shrink-0" /> {problem}
          </p>
        )}
      </div>
      <SystemNotificationsNote />
    </div>
  );
}

/** MiniMail as the default mail app: nothing changes unless the button is pressed. */
function DefaultMailStep() {
  return (
    <div className="space-y-5 px-6 py-5">
      <StepIntro title="Open email links in MiniMail">
        As your default mail app, MiniMail starts a new message when you click an email address on a web page or in another app.
      </StepIntro>
      <DefaultMailField />
    </div>
  );
}

/**
 * The Email step's Advanced section, closed until opened: whether the mail older than the newest messages of each
 * folder downloads. It is the same switch as Settings, Advanced, and it is off until turned on.
 */
function EmailAdvanced() {
  const [open, setOpen] = useState(false);
  return (
    <section className="space-y-3 edge-t pt-3" aria-label="Advanced">
      <button
        type="button"
        aria-expanded={open}
        aria-controls="onboarding-advanced"
        onClick={() => setOpen((value) => !value)}
        className="flex items-center gap-1.5 rounded-sm text-sm font-semibold outline-none"
      >
        <ChevronRight className={cn("size-4 text-muted-foreground transition-transform", open && "rotate-90")} />
        Advanced
      </button>
      {open && (
        <div id="onboarding-advanced" className="corner-squircle rounded-2xl plate-2 p-4">
          <OlderMailField id="onboarding-older-mail" />
        </div>
      )}
    </section>
  );
}

/**
 * The last step: let an AI agent on this computer read mail through the `minimail` command. It is the
 * same switch as the CLI page in Settings (they share `CliAllowField`, which also asks about installing
 * the skill), and nothing happens until the person turns it on.
 */
function AgentStep() {
  const { state, update } = useCli();
  return (
    <div className="space-y-5 px-6 py-5">
      <StepIntro title="Connect MiniMail with your AI agent">
        Let an AI agent on this computer, like Claude Code or Codex, read and tidy your mail and write drafts. It asks you first before sending, unsubscribing or answering invitations, and never sees sign-in codes.
      </StepIntro>
      {api.system.demo && (
        <p className="corner-squircle rounded-xl shadow-pressed px-3 py-2 text-xs text-muted-foreground">Browser demo: nothing is installed on this computer.</p>
      )}
      <CliAllowField id="onboarding-cli" state={state} update={update} />
      {state?.settings.enabled && (
        <div className="corner-squircle plate-2 rounded-2xl px-3.5 py-2">
          <CliSkillsSection state={state} update={update} compact />
        </div>
      )}
      <p className="text-xs text-muted-foreground">Everything about it is in Settings, under CLI.</p>
    </div>
  );
}

/**
 * The first-run setup guide, a dialog in the middle of the window: connect an email account, add the
 * AI provider and its key, and (optionally) look over the categories mail is sorted into, allow notifications, make
 * MiniMail the default mail app and connect an AI agent. Each step uses
 * the same parts as Settings, so nothing here works differently from there. It cannot be closed by
 * accident (no Escape, no click outside): "Skip setup" is the way out, and finishing it is remembered.
 *
 * On a fresh install nothing is sorted yet (`ai.held`): the categories step says what the first sort
 * costs and starts it with "Start sorting".
 */
export function OnboardingDialog({
  open,
  accounts,
  categories,
  ai,
  onAccountsChanged,
  onCategoryState,
  onFinish,
}: OnboardingDialogProps) {
  const keySaved = ai?.configured ?? false;
  const [step, setStep] = useState<OnboardingStepId>(() => firstOpenStep(accounts.length, keySaved));
  /** Edits to the categories that are not saved: leaving the step would lose them, so it waits. */
  const [unsavedCategories, setUnsavedCategories] = useState(false);
  /** The notifications switch, kept here so going Back and forth between steps does not reset it. */
  const [notificationsAllowed, setNotificationsAllowed] = useState(false);
  /** No provider has a key, so nothing can sort mail by the categories yet. */
  const noAiKey = ai !== null && !Object.values(ai.keys).some(Boolean);
  const position = ONBOARDING_STEPS.findIndex((candidate) => candidate.id === step);
  const last = position === ONBOARDING_STEPS.length - 1;
  const previous = ONBOARDING_STEPS[position - 1];
  const next = ONBOARDING_STEPS[position + 1];
  /** Mail is waiting for the person to start the first sort. */
  const holding = step === "categories" && keySaved && (ai?.held ?? false) && accounts.length > 0;
  const choice = useSortRangeChoice();
  // The page reloads the categories now and then: only a change of what they say asks again.
  const { estimate, failed } = useSortEstimate(
    holding && choice.range ? { range: choice.range } : null,
    JSON.stringify([categories.map(({ name, criteria }) => [name, criteria]), accounts.length, ai?.sortProvider, ai?.model, ai?.sortFolders]),
  );
  const [starting, setStarting] = useState(false);

  const startSorting = async () => {
    setStarting(true);
    try {
      onCategoryState(await api.categories.setSortingHeld(false, choice.range ?? undefined));
      if (next) setStep(next.id);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      setStarting(false);
    }
  };

  return (
    <Dialog open={open}>
      <DialogContent
        hideCloseButton
        className="flex h-[90vh] max-h-[840px] w-[90vw] max-w-2xl flex-col gap-0 overflow-hidden p-0"
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Set up MiniMail</DialogTitle>
          <DialogDescription>Connect an email account, connect an AI provider, look over your categories, check that notifications are allowed and, if you like, make MiniMail the default mail app and connect an AI agent.</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 px-6 pb-2 pt-5">
          <p className="text-sm font-semibold">Welcome to MiniMail</p>
          <Stepper current={step} />
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {step === "account" && (
            <div className="space-y-5 px-6 py-5">
              <StepIntro title="Connect your email">
                Add the account whose mail you want here. You can add more accounts later.
              </StepIntro>
              <AccountsPanel startAdding accounts={accounts} onChanged={onAccountsChanged} />
              <EmailAdvanced />
            </div>
          )}

          {step === "ai" && (
            <div className="space-y-5 px-6 py-5">
              <StepIntro title="Connect an AI provider">
                MiniMail sorts your mail into categories with an AI model, reached through the Vercel AI Gateway, OpenRouter or TypeSafe&apos;s own API. Each provider has its own key, stored encrypted on this computer; one of them sorts your mail. Without a key, mail is still sorted by simple rules.
              </StepIntro>
              {api.system.demo && (
                <p className="corner-squircle rounded-xl shadow-pressed px-3 py-2 text-xs text-muted-foreground">
                  Browser demo: nothing leaves this page, so any key of 8 characters or more works.
                </p>
              )}
              <AiKeysList ai={ai} onState={onCategoryState} />
            </div>
          )}

          {step === "categories" && (
            <div className="space-y-4 px-6 py-5">
              <StepIntro title="Make the categories yours">
                Mail is filed into these categories. Each one is described in plain language, and the AI sorts by that description. Keep them, or rename, rewrite, add and remove them.
              </StepIntro>
              {noAiKey && (
                <div
                  role="alert"
                  className="corner-squircle flex flex-wrap items-center gap-x-3 gap-y-2 rounded-2xl bg-[color-mix(in_srgb,hsl(var(--amber))_11%,hsl(var(--background)))] px-4 py-3 text-sm shadow-raise-2"
                >
                  <TriangleAlert className="size-4 shrink-0 text-amber" />
                  <p className="min-w-0 flex-1">No AI key is set. Until there is one, mail is sorted by simple rules, not by these descriptions.</p>
                  {/* Rises like any key, but keeps the alert's tint instead of the plain panel color. */}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="hover:bg-[color-mix(in_srgb,hsl(var(--amber))_11%,hsl(var(--background)))]"
                    disabled={unsavedCategories}
                    onClick={() => setStep("ai")}
                  >
                    Add a key
                  </Button>
                </div>
              )}
              <CategoriesPanel embedded categories={categories} ai={ai} onState={onCategoryState} onDirtyChange={setUnsavedCategories} />
              {unsavedCategories && <p className="text-xs text-muted-foreground">Save or revert your changes to carry on.</p>}
              <p className="text-xs text-muted-foreground">You can change them any time in Settings, under Categories.</p>
            </div>
          )}

          {step === "notifications" && <NotificationsStep allowed={notificationsAllowed} onAllowedChange={setNotificationsAllowed} />}

          {step === "default-mail" && <DefaultMailStep />}

          {step === "agent" && <AgentStep />}
        </div>

        {holding && (
          <div className="space-y-2 px-6 py-2">
            <SortRangeField id="onboarding-sort-range" choice={choice} inline />
            <SortEstimateCard estimate={estimate} failed={failed} />
          </div>
        )}

        <div className="flex items-center gap-2 px-6 pb-4 pt-2">
          <Button type="button" variant="ghost" size="sm" className="-ml-2 text-muted-foreground" onClick={() => onFinish()}>
            Skip setup
          </Button>
          <div className="ml-auto flex items-center gap-2">
            {previous && (
              <Button type="button" variant="ghost" size="sm" disabled={unsavedCategories} onClick={() => setStep(previous.id)}>
                Back
              </Button>
            )}
            {last ? (
              <Button type="button" size="sm" disabled={unsavedCategories} onClick={() => onFinish()}>
                Start using MiniMail
              </Button>
            ) : holding ? (
              // Leaving this step is what starts the sort, so there is no "Skip step" beside it.
              <Button type="button" size="sm" disabled={unsavedCategories || starting || !choice.range} onClick={() => void startSorting()}>
                Start sorting
              </Button>
            ) : (
              <>
                {continueHint(step, accounts.length, keySaved) && (
                  <span className="text-xs text-muted-foreground">{continueHint(step, accounts.length, keySaved)}</span>
                )}
                <Button type="button" variant="ghost" size="sm" disabled={unsavedCategories} onClick={() => next && setStep(next.id)}>
                  Skip step
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!canContinue(step, accounts.length, keySaved) || unsavedCategories}
                  onClick={() => next && setStep(next.id)}
                >
                  Continue
                </Button>
              </>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
