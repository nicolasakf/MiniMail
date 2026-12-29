import { useState, type Ref } from "react";

import { CircleAlert, Loader2, Paperclip } from "lucide-react";

import type { Account } from "@shared/types";

import { Button } from "@/components/ui/button";
import { contactLabel, formatFullDate } from "@/lib/format";
import type { OutgoingReply } from "@/lib/outgoing";
import { cn } from "@/lib/utils";

import { AccountMark } from "./account-mark";
import { MessageBody } from "./message-body";

/**
 * A reply that was just sent, shown as the next message of its conversation until the server's own copy
 * arrives. It says so while it is still going out, and when it did not.
 */
export function OutgoingCard({ reply, account, embedded, ref }: {
  reply: OutgoingReply;
  account: Account | undefined;
  embedded?: boolean;
  ref?: Ref<HTMLElement>;
}) {
  const [quotesShown, setQuotesShown] = useState(false);
  const { draft, status } = reply;
  const unsent = status === "failed" || status === "unconfirmed";
  const copied = draft.cc.map(contactLabel).join(", ");
  const files = (draft.attachments ?? []).filter((file) => !file.contentId);
  // Pictures in the text are still attachments of the draft, which the page can only show as data.
  const html = draft.html?.replace(/cid:([a-z0-9-]+@minimail\.local)/g, (source, cid: string) => {
    const picture = draft.attachments?.find((file) => file.contentId === cid);
    return picture ? `data:${picture.contentType};base64,${picture.contentBase64}` : source;
  });
  return (
    <article ref={ref} data-outgoing={status} className={cn("corner-squircle rounded-2xl", embedded ? "plate-2" : "plate-1")}>
      <div className="flex items-center gap-3 p-4">
        {account && <AccountMark account={account} size={36} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-2">
            <span className="min-w-0 truncate font-semibold">{contactLabel(reply.from)}</span>
            <span className="min-w-0 truncate text-xs text-muted-foreground">{reply.from.email}</span>
          </div>
          <p className="truncate text-xs text-muted-foreground">
            to {draft.to.map(contactLabel).join(", ")}
            {copied && `, cc ${copied}`}
          </p>
        </div>
        <span role="status" className={cn("flex shrink-0 items-center gap-1.5 text-xs", unsent ? "text-destructive" : "text-muted-foreground")}>
          {status === "sending" && <><Loader2 aria-hidden className="size-3.5 animate-spin" />Sending…</>}
          {status === "sent" && formatFullDate(new Date(reply.startedAt).toISOString())}
          {unsent && <><CircleAlert aria-hidden className="size-3.5" />{status === "failed" ? "Not sent" : "Not confirmed"}</>}
        </span>
      </div>
      <div className="space-y-4 px-4 pb-4">
        {unsent && (
          <div className="corner-squircle flex items-center gap-3 rounded-lg bg-destructive/10 p-3 text-sm">
            <span className="min-w-0 flex-1">{reply.error}</span>
            {reply.reopen && <Button type="button" size="sm" variant="outline" onClick={reply.reopen}>Reopen</Button>}
          </div>
        )}
        <div className={cn(status === "sending" && "opacity-60")}>
          <MessageBody
            message={{ html: html ?? null, text: draft.text, from: reply.from }}
            quotes={{ shown: quotesShown, onToggle: () => setQuotesShown((shown) => !shown) }}
          />
        </div>
        {files.length > 0 && (
          <ul aria-label="Attachments" className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
            {files.map((file, index) => (
              <li key={`${file.filename}:${index}`} className="flex items-center gap-1">
                <Paperclip aria-hidden className="size-3.5" />
                {file.filename}
              </li>
            ))}
          </ul>
        )}
      </div>
    </article>
  );
}
