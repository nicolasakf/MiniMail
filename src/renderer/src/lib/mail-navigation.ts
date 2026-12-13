import type { GroupKind } from "@shared/focus-list";
import type { DashboardSelection } from "@/components/mail/dashboard";

/** A position within the current folder or Dashboard. Mail is always looked up again by id. */
export interface MailLocation {
  drill: DashboardSelection | null;
  group: GroupKind | null;
  threadId: string | null;
  full: boolean;
  query: string;
}

/** A pane inside a category or Dashboard list closes with its list. A full-screen reader has its own step. */
export function backStep(page: MailLocation): "thread" | "group" | "drill" | null {
  if (page.full || (page.threadId && !page.group && !page.drill)) return "thread";
  if (page.group) return "group";
  if (page.drill) return "drill";
  return null;
}

/** Forward is only valid on the page Back landed on. Opening anything else starts a new path. */
export function canReturnTo(current: MailLocation, next: MailLocation): boolean {
  if (current.threadId) return false;
  switch (backStep(next)) {
    case "thread":
      return current.group === next.group && current.drill === next.drill && current.query === next.query;
    case "group":
      return !current.group && current.drill === next.drill && current.query === next.query;
    case "drill":
      return !current.group && !current.drill && !current.query;
    case null:
      return false;
  }
}
