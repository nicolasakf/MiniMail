import { logoRequestFor } from "@shared/logos";

import type { Dragged } from "@/lib/category-drag";
import { contactLabel, normalizeSubject } from "@/lib/format";

import { SenderAvatar } from "./sender-avatar";

/** A sender dragged off a category, floating beside the pointer; several conversations float as a stack with their count. */
export function DragCard({ dragged }: { dragged: Dragged }) {
  const { lead, ids } = dragged;
  const several = ids.length > 1;
  return (
    <div className="relative mb-3 ml-3 mr-3 mt-3 w-72">
      {several && <div className="plate-1 absolute inset-0 translate-x-1.5 translate-y-1.5 rounded-2xl" />}
      <div className="corner-squircle plate-1 relative flex items-center gap-2.5 rounded-2xl px-3 py-2 shadow-float">
        <SenderAvatar contact={lead.latest.from} size={32} logo={logoRequestFor(lead.latest)} />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-semibold">{contactLabel(lead.latest.from)}</span>
          <span className="block truncate text-xs text-muted-foreground">{normalizeSubject(lead.latest.subject)}</span>
        </span>
        {several && <span className="plate-3 shrink-0 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums">{ids.length}</span>}
      </div>
    </div>
  );
}
