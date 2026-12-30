import { useDefaultMail } from "@/hooks/use-default-mail";

import { SettingsSwitchField } from "./fields";

/** MiniMail as the default mail app, on or off. Off hands email links back to another mail app. */
export function DefaultMailField() {
  const { state, waiting, change } = useDefaultMail();
  if (!state) return null;
  return (
    <SettingsSwitchField
      id="default-mail"
      label="Default mail app"
      description={
        !state.available
          ? "Only the installed app can be chosen."
          : waiting
            ? "If macOS asks, confirm the change."
            : state.appName
              ? `Email links open in ${state.appName}.`
              : "No app opens email links."
      }
      checked={state.isDefault}
      disabled={!state.available}
      onCheckedChange={change}
    />
  );
}
