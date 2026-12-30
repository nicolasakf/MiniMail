import { useEffect, useRef } from "react";

import type { MailLink } from "@shared/mailto";

import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/**
 * Opens what other apps asked to write (`mailto:` links). They wait in the main process until `ready`: with no
 * account there is nothing to send from, and the setup guide has the window until it is finished.
 */
export function useMailLinks({ ready, noAccount, open }: { ready: boolean; noAccount: boolean; open: (link: MailLink) => void }): void {
  const opener = useRef(open);
  opener.current = open;

  useEffect(() => {
    if (!ready) return;
    const take = (): void => {
      api.defaultMail.takeLinks().then(
        (links) => links.forEach((link) => opener.current(link)),
        () => undefined, // expected: recorded by the main process; the link stays waiting there.
      );
    };
    const stop = api.defaultMail.onLink(take);
    take();
    return stop;
  }, [ready]);

  useEffect(() => {
    if (!noAccount) return;
    return api.defaultMail.onLink(() => toast("Add an email account to write this message."));
  }, [noAccount]);
}
