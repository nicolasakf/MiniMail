import { useState, type ReactNode } from "react";

import { Check, ChevronDown } from "lucide-react";

import { accountLabel } from "@shared/accounts";
import type { Account } from "@shared/types";

import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useContactIndex } from "@/hooks/use-contact-index";
import { cn } from "@/lib/utils";
import { FLAT_KEY } from "@/components/ui/keys";

import { AccountMark } from "./account-mark";
import type { ComposerSession } from "./composer-session";
import { Tip } from "./composer-ui";
import { RecipientField } from "./recipient-field";

/**
 * One labelled line of the header. Tall enough for a single line; a long recipient list wraps below it.
 * A text line rises as a plate while it has the focus (`raise`); the From line holds only a menu, so it does not.
 */
export function FieldRow({ label, children, raise = true }: { label: string; children: ReactNode; raise?: boolean }) {
  return (
    <div className={cn("corner-squircle mx-3 flex gap-3 rounded-2xl px-2 transition-shadow", raise && "focus-within:plate-2")}>
      <span className="flex h-11 w-12 shrink-0 items-center text-[13px] text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

/** The account to send from, in the same menu the account switcher uses, with each account's logo. */
function FromPicker({ accounts, value, onChange }: {
  accounts: readonly Account[];
  value: string;
  onChange: (accountId: string) => void;
}) {
  const selected = accounts.find((account) => account.id === value);
  return (
    <DropdownMenu>
      <Tip tip="Send from another account" side="bottom">
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={`From: ${selected ? accountLabel(selected) : "none"}. Change account`}
          className={cn("-ml-2 my-1.5 flex h-8 max-w-full items-center gap-2 rounded-[10px] px-2 text-[13px] outline-none", FLAT_KEY)}
        >
          {selected ? (
            <>
              <AccountMark account={selected} size={18} />
              <span className="min-w-0 truncate font-medium">{accountLabel(selected)}</span>
              {selected.alias && <span className="min-w-0 truncate text-xs text-muted-foreground">{selected.email}</span>}
            </>
          ) : (
            <span className="text-muted-foreground">Choose account</span>
          )}
          <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="start" className="w-72">
        {accounts.map((account) => (
          <DropdownMenuItem key={account.id} onSelect={() => onChange(account.id)}>
            <span className="mr-2 flex w-6 shrink-0 justify-center">
              <AccountMark account={account} size={22} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate">{accountLabel(account)}</span>
              {account.alias && <span className="block truncate text-xs text-muted-foreground">{account.email}</span>}
            </span>
            {value === account.id && <Check className="size-4" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const LINK_BUTTON = "rounded-[10px] px-1.5 py-1 text-xs text-muted-foreground transition-colors hover:text-foreground";

/** From, To, Cc, Bcc and Subject. Suggestions drop over the body, so this sits above it and clips nothing. */
export function ComposerFields({ session, accounts, focusTo, onTabToBody }: {
  session: ComposerSession;
  accounts: readonly Account[];
  /** Whether the To box takes focus when the composer opens (a reply starts in the body instead). */
  focusTo: boolean;
  /** Tab from the Subject: the cursor goes to the message. */
  onTabToBody: () => void;
}) {
  const { fields, set } = session;
  const contacts = useContactIndex();
  // Cc and Bcc take focus when the user asks for them, not when a restored draft already shows them.
  const [revealed, setRevealed] = useState<"cc" | "bcc" | null>(null);

  return (
    <div className="relative z-20 shrink-0">
      {accounts.length > 1 && (
        <FieldRow label="From" raise={false}>
          <FromPicker accounts={accounts} value={fields.accountId} onChange={set.setAccountId} />
        </FieldRow>
      )}

      <FieldRow label="To">
        <RecipientField
          label="To"
          value={fields.to}
          onChange={set.setTo}
          text={fields.toText}
          onTextChange={set.setToText}
          contacts={contacts}
          accounts={accounts}
          autoFocus={focusTo}
          placeholder="name@example.com"
          trailing={
            <span className="flex gap-0.5">
              {!fields.showCc && (
                <Tip tip="Add Cc recipients" side="bottom"><button type="button" tabIndex={-1} className={LINK_BUTTON} onClick={() => { setRevealed("cc"); set.setShowCc(true); }}>Cc</button></Tip>
              )}
              {!fields.showBcc && (
                <Tip tip="Add Bcc recipients" side="bottom"><button type="button" tabIndex={-1} className={LINK_BUTTON} onClick={() => { setRevealed("bcc"); set.setShowBcc(true); }}>Bcc</button></Tip>
              )}
            </span>
          }
        />
      </FieldRow>

      {fields.showCc && (
        <FieldRow label="Cc">
          <RecipientField label="Cc" value={fields.cc} onChange={set.setCc} text={fields.ccText}
            onTextChange={set.setCcText} contacts={contacts} accounts={accounts} autoFocus={revealed === "cc"} tabStop={false} />
        </FieldRow>
      )}
      {fields.showBcc && (
        <FieldRow label="Bcc">
          <RecipientField label="Bcc" value={fields.bcc} onChange={set.setBcc} text={fields.bccText}
            onTextChange={set.setBccText} contacts={contacts} accounts={accounts} autoFocus={revealed === "bcc"} tabStop={false} />
        </FieldRow>
      )}

      <FieldRow label="Subject">
        <input
          aria-label="Subject"
          value={fields.subject}
          autoComplete="off"
          className="h-11 w-full bg-transparent text-sm font-medium outline-none placeholder:text-muted-foreground"
          onChange={(event) => set.setSubject(event.target.value)}
          onKeyDown={(event) => {
            // To, Subject, message: the next stop is the text, whatever sits between them in the page.
            if (event.key === "Tab" && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              onTabToBody();
            }
          }}
        />
      </FieldRow>
    </div>
  );
}
