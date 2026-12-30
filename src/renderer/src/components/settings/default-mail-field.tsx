import { Check } from "lucide-react";

import { Button } from "@/components/ui/button";
import { useDefaultMail } from "@/hooks/use-default-mail";

import { SettingsLabel } from "./fields";

/**
 * MiniMail as the default mail app, in Settings and in the setup guide. A button rather than a switch: macOS
 * takes the choice away only when another app is chosen, which that app (or Mail's own settings) does.
 */
export function DefaultMailField() {
  const { state, asked, makeDefault } = useDefaultMail();
  if (!state) return null;
  return (
    <div className="flex items-center justify-between gap-4 py-1">
      <div className="min-w-0 space-y-0.5">
        <SettingsLabel label="Default mail app" />
        <p className="text-xs text-muted-foreground">
          {!state.available
            ? "Only the installed app can be chosen."
            : asked
              ? "If macOS asks, confirm the change."
              : "Email links in other apps open in MiniMail."}
        </p>
      </div>
      {state.isDefault ? (
        <p role="status" className="flex shrink-0 items-center gap-1.5 text-sm text-muted-foreground">
          <Check className="size-4" /> MiniMail is the default
        </p>
      ) : (
        <Button type="button" size="sm" className="shrink-0" disabled={!state.available} onClick={makeDefault}>
          Set as default
        </Button>
      )}
    </div>
  );
}
