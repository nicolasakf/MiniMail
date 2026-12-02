import { useTheme } from "next-themes";
import { useEffect } from "react";

import type { ColorMode } from "@shared/types";

import { registerColorMode } from "@/lib/color-mode";

/** Lets the CLI change the color mode: it hands the theme library's setter to `lib/color-mode`. Draws nothing. */
export function ColorModeBridge() {
  const { setTheme } = useTheme();
  useEffect(() => registerColorMode((mode: ColorMode) => setTheme(mode)), [setTheme]);
  return null;
}
