import { useState } from "react";

import { ChevronDown, CircleDollarSign } from "lucide-react";

import { PROVIDER_LABELS } from "@shared/ai-providers";
import { formatCount, formatDollars, rangeLabel, sortEstimateHeadline, type SortEstimate } from "@shared/sort-estimate";
import { reachesBack } from "@shared/sort-range";

import { FOLDER_STYLE } from "@/lib/folder-style";
import { cn } from "@/lib/utils";

function plural(count: number, word: string, words = `${word}s`): string {
  return `${formatCount(count)} ${count === 1 ? word : words}`;
}

/** "Inbox", or "Inbox, Archive and Trash". */
function names(list: readonly string[]): string {
  return list.length < 2 ? (list[0] ?? "") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/** One line of the math: what it is, how it is made, and what comes out. */
function Line({ label, how, value, total = false }: { label: string; how: string; value: string; total?: boolean }) {
  return (
    <div className={cn("flex items-baseline gap-3 py-1", total && "edge-t mt-1 pt-2 font-semibold")}>
      <dt className="min-w-0 flex-1">
        {label}
        <span className="block text-xs font-normal text-muted-foreground">{how}</span>
      </dt>
      <dd className="shrink-0 text-right tabular-nums">{value}</dd>
    </div>
  );
}

function Details({ estimate }: { estimate: SortEstimate }) {
  const folders = estimate.folders.map((folder) => FOLDER_STYLE[folder].label);
  const later = folders.filter((_, index) => estimate.folders[index] !== "inbox");
  const price = estimate.pricePerMillion;
  const provider = PROVIDER_LABELS[estimate.provider];
  return (
    <div className="space-y-2">
      <dl>
        <Line
          label="Expected conversations, at most"
          how={`${plural(estimate.accounts, "account")}, ${plural(estimate.folders.length, "folder")}, ${rangeLabel(estimate.range)}`}
          value={formatCount(estimate.conversations)}
        />
        <Line
          label="Estimated input tokens each"
          how={`Your ${plural(estimate.categories, "category", "categories")}, plus sender, subject and up to 500 characters`}
          value={`about ${formatCount(estimate.tokensPerConversation)}`}
        />
        <Line
          label="Estimated input tokens in all"
          how={`${formatCount(estimate.conversations)} × ${formatCount(estimate.tokensPerConversation)}`}
          value={formatCount(estimate.tokens)}
        />
        <Line
          label="Price per million input tokens"
          how={`${estimate.model} on ${provider}${price === null ? "" : "; output is free"}`}
          value={price === null ? "not known" : `$${price}`}
        />
        {price !== null && estimate.cost !== null && (
          <Line
            total
            label="Estimated total, at most"
            how={`${formatCount(estimate.tokens)} ÷ 1,000,000 × $${price}`}
            value={formatDollars(estimate.cost)}
          />
        )}
      </dl>
      <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
        <li>This is an estimate. A folder not downloaded yet is counted by its messages, so we expect it to cost less.</li>
        {reachesBack(estimate.range) && <li>Older mail is sorted as it downloads, its previews first. It can be stopped.</li>}
        {!reachesBack(estimate.range) && later.length > 0 && folders.length > later.length && (
          <li>
            The Inbox is sorted now, {names(later)} when MiniMail first loads {later.length === 1 ? "it" : "them"}.
          </li>
        )}
        <li>
          Mail that arrives later is sorted too
          {price === null ? "." : `. We expect about $${((estimate.tokensPerConversation * price) / 1_000_000).toFixed(5)} a conversation.`}
        </li>
        <li>{provider} bills your key for what is actually used. Other AI features are not counted.</li>
      </ul>
    </div>
  );
}

/**
 * What the first sort costs, as an alert card that opens: closed it is one line, open it shows the
 * whole calculation. `estimate` is null while it is being worked out.
 */
export function SortEstimateCard({ estimate, failed }: { estimate: SortEstimate | null; failed: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <section
      aria-label="Cost of the first sort"
      className="corner-squircle rounded-2xl bg-[color-mix(in_srgb,hsl(var(--amber))_11%,hsl(var(--background)))] text-sm shadow-raise-2"
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls="sort-estimate-details"
        disabled={!estimate}
        onClick={() => setOpen((value) => !value)}
        className="corner-squircle flex w-full items-center gap-3 rounded-2xl px-4 py-3 text-left outline-none focus-visible:shadow-raise-2-glow"
      >
        <CircleDollarSign className="size-4 shrink-0 text-amber" />
        <span role="status" className="min-w-0 flex-1 font-medium">
          {estimate ? sortEstimateHeadline(estimate) : failed ? "The cost of sorting could not be estimated" : "Estimating the cost of sorting…"}
        </span>
        {estimate && <ChevronDown aria-hidden="true" className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")} />}
      </button>
      {open && estimate && (
        <div id="sort-estimate-details" className="max-h-[min(20rem,38vh)] overflow-y-auto px-4 pb-3">
          <Details estimate={estimate} />
        </div>
      )}
    </section>
  );
}
