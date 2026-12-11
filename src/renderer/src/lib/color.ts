/** Normalizes three- or six-digit hex (with or without "#") to uppercase `#RRGGBB`, or null. */
export function normalizeHexColor(input: string): string | null {
  const match = /^#?([\da-f]{3}|[\da-f]{6})$/i.exec(input.trim());
  if (!match) return null;
  const digits = match[1].length === 3 ? [...match[1]].map((digit) => digit + digit).join("") : match[1];
  return `#${digits.toUpperCase()}`;
}

/** The hue (0-360) of a hex color; grays have no hue and give 0. */
export function hexToHue(hex: string): number {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return 0;
  const [red, green, blue] = [1, 3, 5].map((start) => Number.parseInt(normalized.slice(start, start + 2), 16) / 255);
  const max = Math.max(red, green, blue);
  const delta = max - Math.min(red, green, blue);
  if (delta === 0) return 0;
  let hue: number;
  if (max === red) hue = 60 * (((green - blue) / delta) % 6);
  else if (max === green) hue = 60 * ((blue - red) / delta + 2);
  else hue = 60 * ((red - green) / delta + 4);
  return Math.round((hue + 360) % 360);
}

/** Hex for `hsl(hue saturation% lightness%)`, matching how categories are drawn (70% / 55%). */
export function hslToHex(hue: number, saturation = 70, lightness = 55): string {
  const s = saturation / 100;
  const l = lightness / 100;
  const a = s * Math.min(l, 1 - l);
  const channel = (n: number) => {
    const k = (n + hue / 30) % 12;
    const value = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(value * 255).toString(16).padStart(2, "0");
  };
  return `#${channel(0)}${channel(8)}${channel(4)}`.toUpperCase();
}

/** The `H S% L%` triple (the form the CSS color variables use) for a hex color, or null if it is not one. */
export function hexToHslTriple(hex: string): string | null {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return null;
  const [red, green, blue] = [1, 3, 5].map((start) => Number.parseInt(normalized.slice(start, start + 2), 16) / 255);
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  return `${hexToHue(normalized)} ${Math.round(saturation * 100)}% ${Math.round(lightness * 100)}%`;
}

/** Whether white or near-black text reads better on top of this hex color. */
export function readableTextOn(hex: string): "light" | "dark" {
  const normalized = normalizeHexColor(hex);
  if (!normalized) return "light";
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(normalized.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  return luminance > 0.4 ? "dark" : "light";
}

/** The `#RRGGBB` of a CSS color a browser reports for a style (`#abc`, `#aabbcc` or `rgb(...)`), or null for anything else. */
export function cssColorToHex(value: string): string | null {
  const hex = normalizeHexColor(value);
  if (hex) return hex;
  const match = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+[\d.%]+)?\s*\)$/i.exec(value.trim());
  if (!match) return null;
  const channels = match.slice(1, 4).map(Number);
  if (channels.some((channel) => channel > 255)) return null;
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
}

function luminanceOf(hex: string): number {
  const [red, green, blue] = [1, 3, 5].map((start) => {
    const channel = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/** The WCAG contrast ratio (1 to 21) between two hex colors. */
export function contrastRatio(first: string, second: string): number {
  const [light, dark] = [luminanceOf(normalizeHexColor(first) ?? "#000000"), luminanceOf(normalizeHexColor(second) ?? "#000000")].sort((a, b) => b - a);
  return (light + 0.05) / (dark + 0.05);
}

/** The text colors a highlight can carry: near-black or white, whichever has more contrast on it. */
export const INK_DARK = "#171717";
export const INK_LIGHT = "#FFFFFF";

/** The ink (text color) to write on `background`, so the text reads on it whatever page it is shown on. */
export function inkOn(background: string): string {
  const hex = normalizeHexColor(background);
  if (!hex) return INK_DARK;
  return contrastRatio(hex, INK_DARK) >= contrastRatio(hex, INK_LIGHT) ? INK_DARK : INK_LIGHT;
}
