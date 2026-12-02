import { TriangleAlert } from "lucide-react";

import { MAIL_WINDOW } from "@shared/mail-window";

import { useOfflineSettings } from "@/hooks/use-offline-settings";

import { SettingsSwitchField } from "./fields";

/**
 * What downloading older mail can cost, shown for as long as it is on. The same card in the setup guide and in
 * Settings, so what the person is told does not depend on where they turned it on.
 */
export function OlderMailWarning() {
  return (
    <div
      role="status"
      className="corner-squircle flex items-start gap-3 rounded-2xl bg-[color-mix(in_srgb,hsl(var(--amber))_11%,hsl(var(--background)))] px-4 py-3 text-sm shadow-raise-2"
    >
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber" />
      <ul className="min-w-0 list-disc space-y-1.5 pl-4">
        <li>A very large or very old mailbox can use up your email provider&apos;s daily download limit.</li>
        <li>
          If any mail is left over, MiniMail tries again every 24 hours. That can get in the way of receiving new mail for a while.
        </li>
      </ul>
    </div>
  );
}

/**
 * The switch for downloading older mail, with the warning under it while it is on. Off by default on a fresh install.
 * Turning it off stops the download; the mail already downloaded stays.
 */
export function OlderMailField({ id }: { id: string }) {
  const { settings, update } = useOfflineSettings();
  const on = settings?.downloadOlder ?? false;
  return (
    <div className="space-y-3">
      <SettingsSwitchField
        id={id}
        label="Download older mail"
        description={`Downloads the mail older than the newest ${MAIL_WINDOW} of each folder, in the background. Turning it off keeps the mail already downloaded.`}
        checked={on}
        disabled={settings === null}
        onCheckedChange={(downloadOlder) => void update((current) => ({ ...current, downloadOlder }))}
      />
      {on && <OlderMailWarning />}
    </div>
  );
}
