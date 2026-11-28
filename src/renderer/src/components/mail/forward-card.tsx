import { useEffect, useRef, useState } from "react";

import { Loader2 } from "lucide-react";

import type { DraftAttachment, MessageDetail } from "@shared/types";

import { Button } from "@/components/ui/button";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { api } from "@/lib/api";
import { forwardFilesProblem, loadForwardFiles } from "@/lib/compose";
import { formatBytes } from "@/lib/composer-state";
import { toast } from "@/lib/toast";

type Forwardable = Pick<MessageDetail, "id" | "attachments">;

function ForwardChoices({ message, onForward }: { message: Forwardable; onForward: (files: DraftAttachment[]) => void }) {
  const [loading, setLoading] = useState(false);
  const withFiles = useRef<HTMLButtonElement>(null);
  const withoutFiles = useRef<HTMLButtonElement>(null);
  // Closing the card while the files download abandons the forward.
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);

  const { attachments } = message;
  const problem = forwardFilesProblem(attachments);
  const size = formatBytes(attachments.reduce((sum, file) => sum + file.size, 0));
  useEffect(() => {
    (problem ? withoutFiles : withFiles).current?.focus();
  }, [problem]);

  const include = async () => {
    setLoading(true);
    try {
      const files = await loadForwardFiles(message, api.mail.attachmentContent);
      if (open.current) onForward(files);
    } catch (error) {
      if (!open.current) return;
      setLoading(false);
      toast.error("Couldn't attach the files", { description: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div className="space-y-1.5">
      <p className="text-xs font-semibold leading-snug">Forward with attachments?</p>
      <p className="break-words text-[11px] leading-relaxed text-muted-foreground">
        {attachments.length === 1 ? attachments[0]!.filename : `${attachments.length} files`} · {size}
        {problem && <span className="block">{problem}</span>}
      </p>
      <div className="flex items-center justify-end gap-1.5 pt-0.5">
        <Button ref={withoutFiles} variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={loading} onClick={() => onForward([])}>
          Without
        </Button>
        <Button ref={withFiles} size="sm" className="h-7 gap-1.5 px-2 text-xs" disabled={loading || problem !== null} onClick={() => void include()}>
          {loading && <Loader2 aria-hidden className="size-3.5 animate-spin" />}
          With attachments
        </Button>
      </div>
    </div>
  );
}

/**
 * Asks, next to the Forward button, whether the original's files go too. `message` is null when
 * there is nothing to ask; `onForward` gets the files to attach (none for "Without").
 */
export function ForwardCard({ message, onDismiss, onForward, children }: {
  message: Forwardable | null;
  onDismiss: () => void;
  onForward: (files: DraftAttachment[]) => void;
  children: React.ReactNode;
}) {
  // After a choice the composer takes the focus, so the card must not give it back to the button.
  const chosen = useRef(false);
  return (
    <Popover open={message !== null} onOpenChange={(next) => { if (!next) onDismiss(); }}>
      <PopoverAnchor asChild>
        <span className="flex">{children}</span>
      </PopoverAnchor>
      <PopoverContent
        align="end"
        side="bottom"
        aria-label="Forward with attachments?"
        className="w-64 p-2.5"
        onOpenAutoFocus={(event) => {
          chosen.current = false;
          // The choices focus the button themselves: the first in order is not the usual answer.
          event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (chosen.current) event.preventDefault();
        }}
      >
        {message && (
          <ForwardChoices
            message={message}
            onForward={(files) => {
              chosen.current = true;
              onForward(files);
            }}
          />
        )}
      </PopoverContent>
    </Popover>
  );
}
