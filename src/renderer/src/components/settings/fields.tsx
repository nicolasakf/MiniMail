import type { ReactNode } from "react";

import { Info } from "lucide-react";

import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/** Title at the top of each settings page (Orion's tab header). An optional `action` sits at its right end. */
export function SettingsPageHeader({ title, action }: { title: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-4">
      <h2 className="text-lg font-semibold">{title}</h2>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  );
}

export function InfoIcon({ info, label }: { info: ReactNode; label: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={`About ${label}`}
          className="inline-flex shrink-0 rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none"
        >
          <Info className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-xs text-xs leading-relaxed">
        {info}
      </TooltipContent>
    </Tooltip>
  );
}

/** A label with an optional info icon that explains the setting on hover. */
export function SettingsLabel({
  htmlFor,
  label,
  info,
}: {
  htmlFor?: string;
  label: string;
  info?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5">
      <Label htmlFor={htmlFor}>{label}</Label>
      {info ? <InfoIcon info={info} label={label} /> : null}
    </div>
  );
}

/** Heading of a group of settings, with an optional info icon. */
export function SettingsSectionTitle({ title, info }: { title: string; info?: ReactNode }) {
  return (
    <div className="flex items-center gap-1.5">
      <h3 className="text-sm font-bold">{title}</h3>
      {info ? <InfoIcon info={info} label={title} /> : null}
    </div>
  );
}

interface SwitchFieldProps {
  id: string;
  label: string;
  /** Shown under the label. Keep it to a sentence. */
  description?: string;
  info?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/** A bordered row with a label on the left and a switch on the right, for yes/no settings. */
export function SettingsSwitchField({
  id,
  label,
  description,
  info,
  checked,
  disabled,
  onCheckedChange,
}: SwitchFieldProps) {
  return (
    <div
      className={cn(
        "flex items-center justify-between gap-4 py-1",
        disabled && "opacity-60",
      )}
    >
      <div className="min-w-0 space-y-0.5">
        <SettingsLabel htmlFor={id} label={label} info={info} />
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      <Switch id={id} checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  );
}

interface SegmentedFieldProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: readonly { value: T; label: string }[];
  disabled?: boolean;
  /** Only as wide as its choices, every one as wide as the longest label, instead of filling the line. */
  compact?: boolean;
  onValueChange: (value: T) => void;
}

/** Short mutually-exclusive choices as a segmented control (Orion's SettingsTabsField). */
export function SettingsSegmentedField<T extends string>({
  ariaLabel,
  value,
  options,
  disabled,
  compact,
  onValueChange,
}: SegmentedFieldProps<T>) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => onValueChange(next as T)}
      aria-label={ariaLabel}
      className={compact ? "shrink-0" : "w-full"}
    >
      <TabsList
        className={cn("h-9 content-center", compact ? "inline-grid grid-flow-col auto-cols-fr" : "grid w-full")}
        style={compact ? undefined : { gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {options.map((option) => (
          <TabsTrigger key={option.value} value={option.value} disabled={disabled} className="h-7 px-2 text-xs">
            {option.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

/** A setting laid out as one row: its label and note on the left, its control on the right. */
export function SettingsRow({
  label,
  info,
  description,
  children,
}: {
  label: string;
  info?: ReactNode;
  description?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid items-start gap-2 sm:grid-cols-[8rem_minmax(0,1fr)] sm:gap-4">
      <div className="space-y-1 pt-1">
        <SettingsLabel label={label} info={info} />
        {description && <p className="text-xs text-muted-foreground">{description}</p>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
