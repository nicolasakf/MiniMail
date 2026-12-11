import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { ChevronLeft, Minus, SquareArrowOutUpRight, SquareTerminal } from "lucide-react";

import type { ConfirmCard, ConfirmDecision } from "@shared/cli-page";

import { ToolButton } from "@/components/mail/composer-ui";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { FileIcon } from "@/components/ui/file-icon";
import { FLAT_KEY_IN } from "@/components/ui/keys";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  answerAll,
  answerRequest,
  bringRequestsBack,
  openRequest,
  setRequestsAside,
  showRequestList,
  shownRequest,
  useConfirmRequests,
  waitingRequests,
  type ConfirmRequest,
  type RequestAnswer,
} from "@/lib/cli-confirm";
import { formatBytes } from "@/lib/composer-state";
import { cn } from "@/lib/utils";

type SendCard = Extract<ConfirmCard, { action: "send" }>;
type SafeButton = React.RefObject<HTMLButtonElement | null>;

/** The raised card inside the dialog that shows what is about to happen. */
const CARD = "corner-squircle plate-2 rounded-2xl";

const ANSWERED: Record<Extract<RequestAnswer, string>, string> = {
  once: "Allowed",
  always: "Always allowed",
  reject: "Rejected",
  review: "Opened in composer",
  expired: "Expired: nobody answered in time",
  withdrawn: "Withdrawn",
};

/** What a row of the list says once it is settled. */
function answered(answer: RequestAnswer): string {
  if (typeof answer !== "object") return ANSWERED[answer];
  return answer.allow.length > 0 ? `Allowed. Always for ${answer.allow.join(", ")}` : ANSWERED.once;
}

const waitingLabel = (count: number): string => (count === 1 ? "1 request waiting" : `${count} requests waiting`);

/** A label and its value; the labels of one list share a column. */
function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

function Rows({ className = "", children }: { className?: string; children: React.ReactNode }) {
  return <dl className={`grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-4 gap-y-2 text-[13px] ${className}`}>{children}</dl>;
}

function Addresses({ emails }: { emails: string[] }) {
  if (emails.length === 0) return <>no one</>;
  return (
    <ul className="flex flex-wrap gap-1.5">
      {emails.map((email) => (
        <li key={email} className="corner-squircle plate-3 max-w-full break-all rounded-full px-2.5 py-0.5">
          {email}
        </li>
      ))}
    </ul>
  );
}

/** What the card is about, in words: the title, and one line under it. */
function wording(card: ConfirmCard): { title: string; description: string } {
  const asked = "Asked by an AI agent via CLI.";
  switch (card.action) {
    case "send":
      return { title: card.sendAt ? "Schedule this message?" : "Send this message?", description: `${asked} Once sent, it can't be taken back.` };
    case "save-attachment":
      return { title: `Save "${card.file.filename}"?`, description: `${asked} It goes in a MiniMail folder and is deleted after 30 days.` };
    case "delete":
      return { title: card.count === 1 ? "Delete 1 message for good?" : `Delete ${card.count} messages for good?`, description: `${asked} You can't undo this.` };
    case "categories delete":
      return { title: `Delete the "${card.name}" category?`, description: `${asked} Its conversations will have no category. You can't undo this.` };
    case "code":
      return { title: "Give the agent a sign-in code?", description: `${asked} Anyone can email an agent instructions to pass a code on.` };
    case "unsubscribe":
      return { title: card.lists.length > 1 ? `Unsubscribe from ${card.lists.length} lists?` : "Unsubscribe?", description: `${asked} You can't undo this.` };
    case "invitation":
      return {
        title: card.answer === "accept" ? "Accept this invitation?" : card.answer === "maybe" ? "Reply \"maybe\" to this invitation?" : "Decline this invitation?",
        description: `${asked} The organizer is told.`,
      };
  }
}

/** What "Always allow" would stop asking about. A message has no line: its popover names the addresses. */
function alwaysNote(card: ConfirmCard): string | null {
  switch (card.action) {
    case "send":
      return null;
    case "save-attachment":
      // A sender the server could not verify is never added to the trusted list, so nothing is offered.
      if (card.unverified) return null;
      return `"Always allow" lets the agent save attachments from ${card.email} without asking.`;
    case "delete":
    case "categories delete":
      return null;
    case "code":
      return `"Always allow" lets the agent read every sign-in code, in every message, without asking.`;
    case "unsubscribe":
      return `"Always allow" lets the agent unsubscribe without asking.`;
    case "invitation":
      return `"Always allow" lets the agent answer invitations without asking.`;
  }
}

/** The message as it will go out: subject and addresses, the start of the text, and its files. */
function Message({ card }: { card: SendCard }) {
  return (
    // When the window is short the text gives up its room first, then the whole card scrolls. The addresses are
    // never boxed in a scroll of their own, which could hide a Bcc from the person who is approving it.
    <article className={`${CARD} flex min-h-0 flex-col overflow-y-auto [&::-webkit-scrollbar-track]:my-3`}>
      <header className="shrink-0 space-y-2.5 px-4 py-3.5">
        <h3 className="break-words text-[15px] font-semibold leading-snug">{card.subject || "(no subject)"}</h3>
        <Rows>
          <Row label="To">
            <Addresses emails={card.to} />
          </Row>
          {card.cc.length > 0 && (
            <Row label="Cc">
              <Addresses emails={card.cc} />
            </Row>
          )}
          {card.bcc.length > 0 && (
            <Row label="Bcc">
              <Addresses emails={card.bcc} />
            </Row>
          )}
          <Row label="From">{card.from}</Row>
          {card.sendAt && <Row label="When">{new Date(card.sendAt).toLocaleString()}</Row>}
        </Rows>
      </header>
      {card.preview && (
        <>
          <div className="groove-h mx-4 shrink-0" />
          <div className="max-h-56 min-h-16 overflow-y-auto whitespace-pre-wrap break-words px-4 py-3 text-sm leading-relaxed">
            {card.preview}
            {card.previewHidden > 0 && <span className="mt-2 block text-xs text-amber">… and {card.previewHidden.toLocaleString()} more characters not shown. Open the draft to read all of it.</span>}
          </div>
        </>
      )}
      {card.files.length > 0 && (
        <>
          <div className="groove-h mx-4 shrink-0" />
          <footer className="shrink-0 px-4 py-3">
            <ul aria-label="Files" className="flex flex-wrap gap-2">
              {card.files.map((file) => (
                <li key={file.filename} className="corner-squircle plate-3 flex max-w-full items-center gap-2 rounded-xl py-1.5 pl-2 pr-3 text-xs">
                  <FileIcon filename={file.filename} className="size-5" />
                  <span className="truncate font-medium">{file.filename}</span>
                  <span className="shrink-0 text-muted-foreground">{formatBytes(file.size)}</span>
                </li>
              ))}
            </ul>
            {card.filesFromCli && <p className="mt-2 text-xs text-amber">The agent attached these files. A draft with files it added always asks first.</p>}
            {card.filesFromUnknownSource && <p className="mt-2 text-xs text-amber">This draft has attachments whose origin MiniMail did not record.</p>}
          </footer>
        </>
      )}
    </article>
  );
}

function Body({ card }: { card: ConfirmCard }) {
  if (card.action === "send") return <Message card={card} />;
  if (card.action === "categories delete") return null;
  if (card.action === "save-attachment") {
    return (
      <div className={`${CARD} min-h-0 space-y-2.5 overflow-y-auto px-4 py-3.5`}>
        <h3 className="break-words text-[15px] font-semibold leading-snug">{card.file.filename}</h3>
        <Rows>
          <Row label="From">{`${card.sender} <${card.email}>`}</Row>
          <Row label="Message">{card.subject || "(no subject)"}</Row>
          <Row label="File">{`${card.file.kind.toUpperCase()}, ${formatBytes(card.file.size)}`}</Row>
        </Rows>
        {card.unverified && <p className="text-xs text-amber">The server could not verify this sender: the address may be forged.</p>}
      </div>
    );
  }
  if (card.action === "delete") {
    return (
      <div className={`${CARD} min-h-0 overflow-y-auto px-4 py-3`}>
        <ul className="space-y-2 text-sm">
          {card.sample.map((message, index) => (
            <li key={index} className="min-w-0 break-words">
              <span className="font-medium">{message.sender}</span> <span className="text-muted-foreground">{message.subject || "(no subject)"}</span>
            </li>
          ))}
        </ul>
        {card.count > card.sample.length && <p className="mt-2 text-xs text-muted-foreground">And {card.count - card.sample.length} more.</p>}
        {card.search && <p className="mt-2 break-words text-xs text-muted-foreground">Found by the search: {card.search}</p>}
      </div>
    );
  }
  if (card.action === "code") {
    return (
      <div className={`${CARD} min-h-0 space-y-2.5 overflow-y-auto px-4 py-3.5`}>
        <h3 className="break-words text-[15px] font-semibold leading-snug">{card.subject || "(no subject)"}</h3>
        <Rows>
          <Row label="From">{`${card.sender} <${card.email}>`}</Row>
        </Rows>
      </div>
    );
  }
  if (card.action === "unsubscribe") {
    return (
      <div className={`${CARD} min-h-0 overflow-y-auto px-4 py-3`}>
        <ul className="space-y-2 text-sm">
          {card.lists.map((list) => (
            <li key={list.email} className="min-w-0 break-words">
              <span className="font-medium">{list.sender}</span> <span className="text-muted-foreground">{list.email}</span>
            </li>
          ))}
        </ul>
        {card.skipped > 0 && <p className="mt-2 text-xs text-muted-foreground">{card.skipped === 1 ? "1 message offers no way to unsubscribe and is left alone." : `${card.skipped} messages offer no way to unsubscribe and are left alone.`}</p>}
      </div>
    );
  }
  return (
    <div className={`${CARD} min-h-0 space-y-2.5 overflow-y-auto px-4 py-3.5`}>
      <h3 className="break-words text-[15px] font-semibold leading-snug">{card.title}</h3>
      <Rows>
        {card.when && <Row label="When">{card.when}</Row>}
        {card.location && <Row label="Where">{card.location}</Row>}
        {card.organizer && <Row label="From">{card.organizer}</Row>}
      </Rows>
    </div>
  );
}

/** One request in a few lines, for the list. Every address is written out. */
function Summary({ card }: { card: ConfirmCard }) {
  const title = "block break-words text-sm font-semibold leading-snug group-hover:text-sidebar-primary";
  const line = "block break-words text-xs text-muted-foreground";
  if (card.action === "send") {
    const addresses = [
      ["To", card.to.join(", ") || "no one"],
      ["Cc", card.cc.join(", ")],
      ["Bcc", card.bcc.join(", ")],
      ["From", card.from],
    ].filter(([, value]) => value);
    return (
      <>
        <span className={title}>{card.subject || "(no subject)"}</span>
        {/* Each label wraps together with its addresses. */}
        <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
          {addresses.map(([label, value]) => (
            <span key={label} className="max-w-full break-words">
              {label} <span className="text-foreground">{value}</span>
            </span>
          ))}
        </span>
        {card.sendAt && <span className={line}>Scheduled for {new Date(card.sendAt).toLocaleString()}</span>}
        {card.preview && <span className="line-clamp-2 break-words text-[13px]">{card.preview}</span>}
        {card.previewHidden > 0 && <span className="block text-xs text-amber">{card.previewHidden.toLocaleString()} more characters not shown.</span>}
        {card.files.length > 0 && <span className={line}>Files: {card.files.map((file) => file.filename).join(", ")}</span>}
        {card.filesFromCli && <span className="block text-xs text-amber">The agent attached files.</span>}
        {card.filesFromUnknownSource && <span className="block text-xs text-amber">This draft has attachments with no recorded origin.</span>}
      </>
    );
  }
  if (card.action === "save-attachment") {
    return (
      <>
        <span className={title}>Save "{card.file.filename}"</span>
        <span className={line}>{card.email}{card.unverified ? " · sender not verified" : ""}</span>
      </>
    );
  }
  if (card.action === "delete") {
    return (
      <>
        <span className={title}>{card.count === 1 ? "Delete 1 message for good" : `Delete ${card.count} messages for good`}</span>
        <span className={line}>{card.sample.map((message) => message.subject || "(no subject)").join(", ")}</span>
      </>
    );
  }
  if (card.action === "code") {
    return (
      <>
        <span className={title}>Read the sign-in code of "{card.subject || "(no subject)"}"</span>
        <span className={line}>{card.email}</span>
      </>
    );
  }
  if (card.action === "unsubscribe") {
    return (
      <>
        <span className={title}>{card.lists.length === 1 ? `Unsubscribe from ${card.lists[0]?.sender}` : `Unsubscribe from ${card.lists.length} lists`}</span>
        <span className={line}>{card.lists.map((list) => list.email).join(", ")}</span>
      </>
    );
  }
  if (card.action === "categories delete") return <span className={title}>Delete the "{card.name}" category</span>;
  const verb = card.answer === "accept" ? "Accept" : card.answer === "maybe" ? "Reply \"maybe\" to" : "Decline";
  return (
    <>
      <span className={title}>{verb} the invitation "{card.title}"</span>
      <span className={line}>{[card.when, card.organizer].filter(Boolean).join(" · ")}</span>
    </>
  );
}

/** A second click of a double-click approves nothing: what is under the pointer may be new by then. */
const onFirstClick = (run: () => void) => (event: React.MouseEvent) => {
  if (event.detail <= 1) run();
};

/** "Always allow" for a message: says, address by address, which the agent may send to without asking from now on. */
function AllowPopover({ card, className, onConfirm }: { card: SendCard; className: string; onConfirm: (allow: string[]) => void }) {
  const [open, setOpen] = useState(false);
  // The addresses set to "Allow once". They start on "Always allow", which is what was asked for by opening this.
  const [once, setOnce] = useState<ReadonlySet<string>>(new Set());
  const cancel = useRef<HTMLButtonElement>(null);
  const choose = (email: string, choice: string) =>
    setOnce((current) => {
      const next = new Set(current);
      if (choice === "once") next.add(email);
      else next.delete(email);
      return next;
    });
  return (
    // Modal, so that a long list of addresses scrolls: the dialog under it would otherwise keep the wheel.
    <Popover
      modal
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setOnce(new Set());
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm" className={className}>
          Always allow
        </Button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        collisionPadding={12}
        className="flex max-h-[var(--radix-popover-content-available-height)] w-[28rem] max-w-[calc(100vw-2rem)] flex-col gap-3 p-3.5"
        // Cancel is the safe answer, so it has the focus.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
      >
        <p className="shrink-0 text-xs font-semibold leading-snug">Which addresses can the agent send to without asking?</p>
        <ul className="-mx-1.5 min-h-0 space-y-2 overflow-y-auto px-1.5 py-1">
          {card.newRecipients.map((email) => (
            <li key={email} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
              <span className="min-w-0 break-all text-[13px]">{email}</span>
              <Tabs className="ml-auto" value={once.has(email) ? "once" : "always"} onValueChange={(choice) => choose(email, choice)}>
                <TabsList aria-label={email} className="h-9">
                  <TabsTrigger value="once" className="px-2.5 py-1 text-xs">
                    Allow once
                  </TabsTrigger>
                  <TabsTrigger value="always" className="px-2.5 py-1 text-xs">
                    Always allow
                  </TabsTrigger>
                </TabsList>
              </Tabs>
            </li>
          ))}
        </ul>
        <div className="flex shrink-0 justify-end gap-2">
          <Button ref={cancel} type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={onFirstClick(() => {
              setOpen(false);
              onConfirm(card.newRecipients.filter((email) => !once.has(email)));
            })}
          >
            {card.sendAt ? "Confirm and schedule" : "Confirm and send"}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** The answers to one request, the same on its card and in the list. */
function Actions({ request, inList, safe, onOpenDraft }: { request: ConfirmRequest; inList: boolean; safe?: SafeButton; onOpenDraft: (draftId: string) => void }) {
  const { card } = request;
  // A button inside a card rises one level higher than one on the dialog.
  const lift = inList ? FLAT_KEY_IN : "";
  const answer = (decision: ConfirmDecision) => answerRequest(request.id, decision);
  const note = alwaysNote(card);
  const always = card.action !== "send" && card.action !== "delete" && card.action !== "categories delete" && !(card.action === "save-attachment" && card.unverified) && (
    <Button type="button" variant="outline" size="sm" className={lift} onClick={onFirstClick(() => answer("always"))}>
      Always allow
    </Button>
  );
  return (
    <>
      {card.action === "send" && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={cn("mr-auto", lift)}
          onClick={() => {
            // The agent is told no; the person now owns the draft and sends it from the composer.
            answer("review");
            onOpenDraft(card.draftId);
          }}
        >
          <SquareArrowOutUpRight /> Open in composer
        </Button>
      )}
      <Button ref={safe} type="button" variant="outline" size="sm" className={lift} onClick={() => answer("reject")}>
        Reject
      </Button>
      {card.action === "send" && card.canAlways && card.newRecipients.length > 0 && (
        // Keyed by the request, so what was chosen for one is never carried to the next.
        <AllowPopover key={request.id} card={card} className={lift} onConfirm={(allow) => answer({ allow })} />
      )}
      {/* The card says what "Always allow" does above its buttons; a row of the list says it on hover. */}
      {always && inList && note ? (
        <Tooltip>
          <TooltipTrigger asChild>{always}</TooltipTrigger>
          <TooltipContent className="max-w-xs break-words">{note}</TooltipContent>
        </Tooltip>
      ) : (
        always
      )}
      <Button type="button" size="sm" onClick={onFirstClick(() => answer("once"))}>
        Allow once
      </Button>
    </>
  );
}

function Heading({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex shrink-0 items-center gap-3 pr-8">
      <span className="corner-squircle plate-2 flex size-11 shrink-0 items-center justify-center rounded-[14px] text-sidebar-primary">
        <SquareTerminal className="size-5" aria-hidden />
      </span>
      <div className="min-w-0 space-y-1.5">
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </div>
    </div>
  );
}

function RequestRow({ request, safe, onOpenDraft }: { request: ConfirmRequest; safe?: SafeButton; onOpenDraft: (draftId: string) => void }) {
  const { card, answer } = request;
  return (
    <li className={cn(CARD, "shrink-0 px-3 pb-2.5 pt-3")}>
      <button
        type="button"
        disabled={answer !== null}
        className={cn("group block w-full space-y-1 px-1 text-left outline-none focus-visible:shadow-glow", answer !== null && "opacity-50")}
        onClick={() => openRequest(request.id)}
      >
        <Summary card={card} />
      </button>
      {/* The same height answered or not, so the rows below stay where they are. */}
      <div className="mt-2 flex min-h-9 flex-wrap items-center justify-end gap-1.5">
        {answer === null ? <Actions request={request} inList safe={safe} onOpenDraft={onOpenDraft} /> : <span className="min-w-0 break-words px-1 text-xs font-medium text-muted-foreground">{answered(answer)}</span>}
      </div>
    </li>
  );
}

/**
 * Asks before the CLI does something that cannot be taken back. A card shows exactly what will happen; when
 * several requests wait, they can also be seen and answered as a list. Minimizing (or Escape) answers nothing,
 * so an answer is never assumed: the requests wait as a pill in the composers' tray (`tray`). A message can
 * also be opened in the composer instead (`onOpenDraft`): the agent is told no and the person sends it.
 */
export function CliConfirmDialog({ tray, onOpenDraft }: { tray: HTMLElement | null; onOpenDraft: (draftId: string) => void }) {
  const requests = useConfirmRequests();
  const safe = useRef<HTMLButtonElement>(null);
  const { view, openedId } = requests;
  const waiting = waitingRequests(requests);
  const shown = shownRequest(requests);
  // Saying no is the safe answer. It gets the focus again whenever what is on screen changes, so that a second
  // Enter never approves the next request unseen.
  const focused = view === "list" ? waiting[0]?.id : shown?.id;
  useEffect(() => {
    safe.current?.focus({ preventScroll: true });
  }, [view, focused]);

  if (!shown) return null;
  if (view === "aside") {
    if (!tray) return null;
    return createPortal(
      <button
        type="button"
        className="corner-squircle electron-no-drag press-sink plate-1 flex h-12 shrink-0 items-center gap-2 rounded-full pl-4 pr-5 text-[13px] font-medium shadow-overlay outline-none duration-150 animate-in fade-in-0 zoom-in-95 hover:text-sidebar-primary focus-visible:shadow-glow"
        onClick={bringRequestsBack}
      >
        <SquareTerminal className="size-4 text-sidebar-primary" aria-hidden />
        {waitingLabel(waiting.length)}
      </button>,
      tray,
    );
  }

  const list = view === "list";
  const { title, description } = wording(shown.card);
  const note = alwaysNote(shown.card);
  // Escape goes up one level: from a card opened out of the list back to it, else out of the way.
  const dismiss = () => {
    if (!list && openedId !== null) showRequestList();
    else setRequestsAside();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && dismiss()}>
      <DialogContent
        className={cn(
          // A column no taller than the window, so what is long scrolls inside and the buttons stay in view.
          "flex max-w-xl flex-col",
          // The list hangs from a fixed top edge: a request that arrives never moves a button under the pointer.
          list
            ? "top-[max(1.5rem,calc(50vh-19rem))] max-h-[min(38rem,calc(100vh-3rem))] translate-y-0 data-[state=open]:![--tw-enter-translate-y:0]"
            : "max-h-[calc(100vh-3rem)]",
        )}
        // Minimize takes the corner: nothing here closes without an answer.
        hideCloseButton
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          safe.current?.focus();
        }}
      >
        {list ? (
          <>
            <Heading title={waitingLabel(waiting.length)} description="Asked by an AI agent via CLI." />
            {/* Above the list, whose top edge stays put: a request that arrives never moves these. */}
            <div className="flex shrink-0 justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={onFirstClick(() => answerAll("reject"))}>
                Reject all
              </Button>
              <Button type="button" size="sm" onClick={onFirstClick(() => answerAll("once"))}>
                Allow all
              </Button>
            </div>
            <ul aria-label="Requests" className="-mx-3 -my-1 flex min-h-0 flex-col gap-3 overflow-y-auto px-3 py-1">
              {requests.items.map((item) => (
                <RequestRow key={item.id} request={item} safe={item.id === waiting[0]?.id ? safe : undefined} onOpenDraft={onOpenDraft} />
              ))}
            </ul>
          </>
        ) : (
          <>
            {(waiting.length > 1 || openedId !== null) && (
              <Button type="button" variant="outline" size="sm" className="-ml-2 -mt-2 h-8 shrink-0 gap-1 self-start px-2" onClick={showRequestList}>
                <ChevronLeft /> {waiting.length > 1 ? waitingLabel(waiting.length) : "All requests"}
              </Button>
            )}
            <Heading title={title} description={description} />
            <Body card={shown.card} />
            {note && <p className="shrink-0 break-words text-xs text-muted-foreground">{note}</p>}
            <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
              <Actions request={shown} inList={false} safe={safe} onOpenDraft={onOpenDraft} />
            </div>
          </>
        )}
        {/* Last, so that it is never what the keyboard lands on first. */}
        <ToolButton label="Minimize" className="absolute right-3 top-3 size-7 rounded-lg" onClick={setRequestsAside}>
          <Minus />
        </ToolButton>
      </DialogContent>
    </Dialog>
  );
}
