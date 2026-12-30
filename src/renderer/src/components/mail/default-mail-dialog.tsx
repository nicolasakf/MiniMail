import { useCallback, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";
import { toast } from "@/lib/toast";

/**
 * The offer to make MiniMail the default mail app, made once, right after the setup guide closes. `offer` opens
 * it only where there is something to ask: the installed app, and MiniMail not the default already.
 */
export function useDefaultMailOffer() {
  const [open, setOpen] = useState(false);

  const offer = useCallback(() => {
    api.defaultMail.get().then(
      (state) => setOpen(state.available && !state.isDefault),
      () => undefined, // expected: recorded by the main process; the choice stays in Settings.
    );
  }, []);
  const close = useCallback(() => setOpen(false), []);

  return { open, offer, close };
}

/** Nothing changes unless "Set as default" is pressed; the same choice stays in Settings, under Accounts. */
export function DefaultMailDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const accept = (): void => {
    onClose();
    api.defaultMail.set(true).then(
      // macOS answers before the person confirms its own question, so "not default yet" is not a failure.
      (state) => toast(state.isDefault ? "MiniMail is your default mail app." : "If macOS asks, confirm the change."),
      (error) => toast.error(error instanceof Error ? error.message : String(error)),
    );
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Make MiniMail your default mail app?</DialogTitle>
          <DialogDescription>
            Email links on web pages and in other apps will start a new message here. You can also do this later in Settings, under Accounts.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Not now
          </Button>
          <Button type="button" size="sm" onClick={accept}>
            Set as default
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
