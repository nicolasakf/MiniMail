import { forwardRef } from "react";

import { Button, type ButtonProps } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * A tooltip under (or over) one button. A greyed-out button gets no pointer events, so a `span` around it is what
 * shows the tip. `tip` may carry a shortcut or an explanation after the name.
 */
export function Tip({ tip, side = "top", disabled, children }: {
  tip: React.ReactNode;
  side?: "top" | "bottom";
  disabled?: boolean;
  children: React.ReactElement;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{disabled ? <span className="inline-flex">{children}</span> : children}</TooltipTrigger>
      <TooltipContent side={side}>{tip}</TooltipContent>
    </Tooltip>
  );
}

/** The icon key used along the composer's header and footer: flat until pointed at, raised and tinted while on. */
export const ToolButton = forwardRef<HTMLButtonElement, ButtonProps & { label: string; tipSide?: "top" | "bottom" }>(
  ({ label, tipSide, className, children, ...props }, ref) => (
    <Tip tip={label} side={tipSide} disabled={props.disabled}>
      <Button
        ref={ref}
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        className={cn(
          "size-9 rounded-xl aria-expanded:key-on aria-expanded:text-sidebar-primary aria-pressed:key-on aria-pressed:text-sidebar-primary",
          className,
        )}
        {...props}
      >
        {children}
      </Button>
    </Tip>
  ),
);
ToolButton.displayName = "ToolButton";
