import { useState, type RefObject } from "react";

import { Check, ChevronDown, Pencil, Plus, Trash2 } from "lucide-react";

import { accountLabel } from "@shared/accounts";
import { defaultSignature } from "@shared/compose-library";
import type { Account } from "@shared/types";

import { AccountMark } from "@/components/mail/account-mark";
import { SignatureSheet, useSignatureLibrary, type Signature, type SignatureDraft } from "@/components/mail/compose-library";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cleanEditorHtml, plainBody } from "@/lib/rich-compose";

import { SettingsPageHeader, SettingsSectionTitle, SettingsSwitchField } from "./fields";

interface SignaturesTabProps {
  accounts: readonly Account[];
  /** Filled while a signature is being written, with what Esc does then (the dialog gets the key first). */
  escapeRef: RefObject<(() => void) | null>;
}

/** The signatures, which belong to no account, and the one each account's new messages start with. */
export function SignaturesTab({ accounts, escapeRef }: SignaturesTabProps) {
  const [editing, setEditing] = useState<SignatureDraft | null>(null);
  const [error, setError] = useState("");
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const { library, loaded, busy, signatures, remove, setDefault, setUse } = useSignatureLibrary(setError);

  if (editing) return <SignatureEditor draft={editing} escapeRef={escapeRef} onClose={() => setEditing(null)} />;

  return (
    <div className="flex max-w-2xl flex-col gap-4">
      <SettingsPageHeader
        title="Signatures"
        action={
          <Button variant="outline" size="sm" className="gap-1.5" disabled={!loaded} onClick={() => setEditing({ id: null, name: "", html: "" })}>
            <Plus /> New signature
          </Button>
        }
      />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

      {loaded && signatures.length === 0 && <p className="text-sm text-muted-foreground">No signatures.</p>}
      <ul className="space-y-2">
        {signatures.map((item) => (
          <li key={item.id} className="corner-squircle plate-1 flex items-start gap-3 rounded-2xl p-3">
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{item.name}</div>
              <p className="mt-0.5 line-clamp-3 whitespace-pre-line text-xs text-muted-foreground">{preview(item)}</p>
            </div>
            {confirmRemove === item.id ? (
              <div className="flex items-center gap-1">
                <Button size="sm" variant="ghost" onClick={() => setConfirmRemove(null)}>Keep</Button>
                <Button size="sm" variant="destructive" disabled={busy}
                  onClick={() => { setConfirmRemove(null); void remove(item.id); }}>
                  Remove
                </Button>
              </div>
            ) : (
              <div className="flex items-center">
                <Button size="icon" variant="ghost" className="size-8" aria-label={`Edit ${item.name}`}
                  onClick={() => setEditing({ id: item.id, name: item.name, html: item.html })}>
                  <Pencil />
                </Button>
                <Button size="icon" variant="ghost" className="size-8" aria-label={`Remove ${item.name}`}
                  onClick={() => setConfirmRemove(item.id)}>
                  <Trash2 />
                </Button>
              </div>
            )}
          </li>
        ))}
      </ul>

      {accounts.length > 0 && (
        <>
          <SettingsSectionTitle title="Default signature" info="New messages start with it." />
          <ul className="space-y-2">
            {accounts.map((account) => {
              const chosen = library ? defaultSignature(library, account.id) : null;
              const label = accountLabel(account);
              return (
                <li key={account.id} className="corner-squircle plate-1 flex items-center gap-3 rounded-2xl p-3">
                  <span className="flex size-9 shrink-0 items-center justify-center">
                    <AccountMark account={account} size={36} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium">{label}</div>
                    {account.alias && <div className="truncate text-xs text-muted-foreground">{account.email}</div>}
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="sm" className="max-w-56 gap-1.5" disabled={!loaded || busy || signatures.length === 0}
                        aria-label={`Default signature of ${label}: ${chosen?.name ?? "none"}`}>
                        <span className="min-w-0 truncate">{chosen?.name ?? "None"}</span>
                        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="min-w-48">
                      {[{ id: null, name: "None" }, ...signatures].map((item) => (
                        <DropdownMenuItem key={item.id ?? ""} onSelect={() => void setDefault(account.id, item.id)}>
                          <span className="min-w-0 flex-1 truncate">{item.name}</span>
                          {(chosen?.id ?? null) === item.id && <Check className="size-4" />}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                </li>
              );
            })}
          </ul>
          <div className="flex flex-col">
            <SettingsSwitchField id="signature-replies" label="Add to replies" checked={library?.addTo.replies ?? false}
              disabled={!loaded || busy} onCheckedChange={(on) => void setUse("replies", on)} />
            <SettingsSwitchField id="signature-forwards" label="Add to forwards" checked={library?.addTo.forwards ?? false}
              disabled={!loaded || busy} onCheckedChange={(on) => void setUse("forwards", on)} />
          </div>
        </>
      )}
    </div>
  );
}

/** The signature as plain lines, for the list. */
function preview(signature: Signature): string {
  return plainBody(cleanEditorHtml(signature.html, false)).trim();
}

function SignatureEditor({ draft, escapeRef, onClose }: {
  draft: SignatureDraft;
  escapeRef: RefObject<(() => void) | null>;
  onClose: () => void;
}) {
  const [error, setError] = useState("");
  const { busy, save } = useSignatureLibrary(setError);

  return (
    <div className="flex h-full min-h-[360px] max-w-2xl flex-col gap-4">
      <SettingsPageHeader title="Signatures" />
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <SignatureSheet
        className="corner-squircle plate-1 relative min-h-0 flex-1 rounded-2xl"
        draft={draft}
        busy={busy}
        escapeRef={escapeRef}
        onCancel={onClose}
        onSave={(next) => void save(next).then((saved) => { if (saved) onClose(); })}
      />
    </div>
  );
}
