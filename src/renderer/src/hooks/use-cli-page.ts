import { useEffect, useRef } from "react";

import { api } from "@/lib/api";
import { handlePageRequest, type PageDeps } from "@/lib/cli-page";

/**
 * Lets the CLI use this page: the main process sends what an agent asked for, the page does it with its
 * own functions (so it gets an Undo and a Log row "via CLI") and answers. It announces itself when it
 * starts, and again after a reload, so the main process knows when it can ask.
 */
export function useCliPage(deps: PageDeps): void {
  const latest = useRef(deps);
  latest.current = deps;
  useEffect(() => {
    // Always the newest functions, since the page's state changes while a request is on its way.
    const current: PageDeps = {
      perform: (...args) => latest.current.perform(...args),
      settle: (...args) => latest.current.settle(...args),
      assignCategory: (...args) => latest.current.assignCategory(...args),
      saveCategories: (...args) => latest.current.saveCategories(...args),
      notifySettings: () => latest.current.notifySettings(),
      updateNotify: (change) => latest.current.updateNotify(change),
      links: {
        notifySettings: () => latest.current.links.notifySettings(),
        updateNotify: (change) => latest.current.links.updateNotify(change),
        changed: () => latest.current.links.changed(),
      },
      applyAiRequest: (patch) => latest.current.applyAiRequest(patch),
      ask: (card, askId) => latest.current.ask(card, askId),
      withdraw: (askId, reason) => latest.current.withdraw(askId, reason),
      unsubscribe: (rows) => latest.current.unsubscribe(rows),
      accounts: () => latest.current.accounts(),
      signedBody: (...args) => latest.current.signedBody(...args),
      draftText: {
        normalize: (...args) => latest.current.draftText.normalize(...args),
        plain: (...args) => latest.current.draftText.plain(...args),
      },
      attachmentContent: (messageId, attachmentId) => latest.current.attachmentContent(messageId, attachmentId),
      drafts: {
        list: () => latest.current.drafts.list(),
        save: (...args) => latest.current.drafts.save(...args),
        restore: (...args) => latest.current.drafts.restore(...args),
        remove: (...args) => latest.current.drafts.remove(...args),
        trashServer: (id) => latest.current.drafts.trashServer(id),
        newId: () => latest.current.drafts.newId(),
      },
    };
    const stop = api.cli.onPageRequest((id, request) => {
      handlePageRequest(request, current).then(
        (result) => api.cli.pageReply({ id, ok: true, result }),
        // expected: sent back to the main process, which tells the caller and records the failure.
        (error: unknown) => api.cli.pageReply({ id, ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
    });
    api.cli.pageReady();
    return stop;
  }, []);
}
