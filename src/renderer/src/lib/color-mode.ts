import type { ColorMode } from "@shared/types";

import { savedPref, savePref } from "@/lib/saved-prefs";

/**
 * The color mode library keeps its own state and only a component under its provider can change it, so that
 * component (`ColorModeBridge`) hands its setter here, for what changes the mode without a click on the picker.
 */
let setter: ((mode: ColorMode) => void) | null = null;

export function registerColorMode(set: (mode: ColorMode) => void): () => void {
  setter = set;
  return () => {
    if (setter === set) setter = null;
  };
}

/** The color mode now: the saved choice, or following the system. */
export const currentColorMode = (): ColorMode => savedPref("theme") ?? "system";

/** Switches the mode on screen and remembers it, as the picker in Settings does. */
export function applyColorMode(mode: ColorMode): void {
  setter?.(mode);
  savePref("theme", mode);
}
