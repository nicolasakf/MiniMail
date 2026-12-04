import { Ellipsis } from "lucide-react";

import { FLAT_KEY } from "@/components/ui/keys";
import { cn } from "@/lib/utils";

/** The ellipsis that folds and unfolds quoted history: under the reply in the composer, under each message in a conversation. */
export function QuoteToggle({ shown, onToggle, className }: { shown: boolean; onToggle: () => void; className?: string }) {
  const label = shown ? "Hide the quoted message" : "Show the quoted message";
  return (
    <button
      type="button"
      aria-expanded={shown}
      aria-label={label}
      title={label}
      className={cn(
        "inline-flex h-5 items-center rounded-md px-2 text-muted-foreground outline-none hover:text-foreground aria-expanded:key-on aria-expanded:text-sidebar-primary",
        FLAT_KEY,
        className,
      )}
      onClick={onToggle}
    >
      <Ellipsis className="size-4" />
    </button>
  );
}
