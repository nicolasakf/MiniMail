import { useSyncExternalStore } from "react";

import { hexToHslTriple, normalizeHexColor, readableTextOn } from "./color";
import { EMAIL_BACKGROUNDS, type EmailBackground } from "./email-html";
import { savedPref, savePref, subscribePref } from "./saved-prefs";

/**
 * Display choices: how large the text is, the highlight color, what lists show. Saved in
 * `settings.json` with the other choices (`saved-prefs.ts`), read before the first paint and applied
 * to the page then, so the app never flashes at the wrong size.
 */

export const TEXT_SIZES = ["small", "default", "large", "larger"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];

/** The root font size as a percentage of the browser's 16px; every rem-based size follows. */
export const TEXT_SIZE_PERCENT: Record<TextSize, number> = {
  small: 87.5,
  default: 100,
  large: 112.5,
  larger: 125,
};

/** How the Smart view lays out its categories: one row each, or a grid of cards listing their senders. */
export const CATEGORY_LAYOUTS = ["horizontal", "vertical"] as const;
export type CategoryLayout = (typeof CATEGORY_LAYOUTS)[number];

/** How wide the email column is allowed to grow in the reading pane. */
export const EMAIL_WIDTHS = ["compact", "default", "wide", "wider"] as const;
export type EmailWidth = (typeof EMAIL_WIDTHS)[number];

/** The widest the email column gets, in rem. */
export const EMAIL_WIDTH_REM: Record<EmailWidth, number> = {
  compact: 48,
  default: 52.8,
  wide: 64,
  wider: 76.8,
};

export interface Appearance {
  textSize: TextSize;
  /** Show the first words of each message after its subject in lists. */
  showPreviews: boolean;
  categoryLayout: CategoryLayout;
  /** Show the selected conversation beside the list instead of replacing it. */
  splitView: boolean;
  /** Width in px of the list beside the reading pane (split view). */
  splitListWidth: number;
  /** Highlight color as `#RRGGBB`, or null for the built-in blue. */
  accentColor: string | null;
  /** The widest the email column grows when reading a conversation. */
  emailWidth: EmailWidth;
  /** Whether messages are shown on white, or on the theme's own color (recolored in the dark theme when they bring no dark styling). */
  emailBackground: EmailBackground;
}

/** The built-in highlight blue, as the picker shows it (the light theme's selection blue). */
export const DEFAULT_ACCENT_COLOR = "#2563EB";

export const DEFAULT_APPEARANCE: Appearance = {
  textSize: "default",
  showPreviews: true,
  categoryLayout: "vertical",
  splitView: false,
  splitListWidth: 400,
  accentColor: null,
  emailWidth: "default",
  emailBackground: "theme",
};

/** The layout lists actually use: the split view has no room for a grid of cards, so it is always horizontal. */
export function effectiveCategoryLayout(appearance: Appearance): CategoryLayout {
  return appearance.splitView ? "horizontal" : appearance.categoryLayout;
}

/** The appearance in a saved value: each choice is checked on its own, and one that is not valid takes the default. */
export function parseAppearance(saved: Partial<Record<keyof Appearance, unknown>>): Appearance {
  return {
    textSize: TEXT_SIZES.includes(saved.textSize as TextSize) ? (saved.textSize as TextSize) : DEFAULT_APPEARANCE.textSize,
    showPreviews: typeof saved.showPreviews === "boolean" ? saved.showPreviews : DEFAULT_APPEARANCE.showPreviews,
    categoryLayout: CATEGORY_LAYOUTS.includes(saved.categoryLayout as CategoryLayout)
      ? (saved.categoryLayout as CategoryLayout)
      : DEFAULT_APPEARANCE.categoryLayout,
    splitView: typeof saved.splitView === "boolean" ? saved.splitView : DEFAULT_APPEARANCE.splitView,
    splitListWidth:
      typeof saved.splitListWidth === "number" && saved.splitListWidth >= 200 && saved.splitListWidth <= 2000
        ? Math.round(saved.splitListWidth)
        : DEFAULT_APPEARANCE.splitListWidth,
    accentColor: typeof saved.accentColor === "string" ? normalizeHexColor(saved.accentColor) : DEFAULT_APPEARANCE.accentColor,
    emailWidth: EMAIL_WIDTHS.includes(saved.emailWidth as EmailWidth) ? (saved.emailWidth as EmailWidth) : DEFAULT_APPEARANCE.emailWidth,
    emailBackground: EMAIL_BACKGROUNDS.includes(saved.emailBackground as EmailBackground)
      ? (saved.emailBackground as EmailBackground)
      : DEFAULT_APPEARANCE.emailBackground,
  };
}

/** The saved choices, read again only when they change (a stable value for the screen). */
let parsedFrom: unknown;
let parsed: Appearance = DEFAULT_APPEARANCE;
function current(): Appearance {
  const saved = savedPref("appearance");
  if (saved !== parsedFrom) {
    parsedFrom = saved;
    parsed = saved === null ? DEFAULT_APPEARANCE : parseAppearance(saved);
  }
  return parsed;
}

/** The CSS variables the highlight color drives: selection, unread dots and counts, links, focus rings. */
const ACCENT_VARIABLES = ["--sidebar-primary", "--sidebar-primary-foreground", "--sidebar-ring", "--unread"] as const;

function applyAccent(accentColor: string | null): void {
  const style = document.documentElement.style;
  const triple = accentColor ? hexToHslTriple(accentColor) : null;
  if (!accentColor || !triple) {
    // Back to the theme's own blue, which differs between light and dark.
    for (const name of ACCENT_VARIABLES) style.removeProperty(name);
    return;
  }
  style.setProperty("--sidebar-primary", triple);
  style.setProperty("--sidebar-ring", triple);
  style.setProperty("--unread", triple);
  style.setProperty("--sidebar-primary-foreground", readableTextOn(accentColor) === "dark" ? "0 0% 9%" : "0 0% 100%");
}

function applyToPage(appearance: Appearance): void {
  document.documentElement.style.fontSize = `${TEXT_SIZE_PERCENT[appearance.textSize]}%`;
  document.documentElement.dataset.emailBackground = appearance.emailBackground;
  applyAccent(appearance.accentColor);
}

/** Applies the saved text size, highlight color and email background; called once before the app renders, and again when another window changes them. */
export function applyAppearance(): void {
  applyToPage(current());
}

export function setAppearance(patch: Partial<Appearance>): void {
  const next = { ...current(), ...patch };
  savePref("appearance", next);
  applyToPage(next);
}

function subscribe(listener: () => void): () => void {
  return subscribePref("appearance", listener);
}

// A change made in another window (the saved choices are shared) reaches this page too.
subscribePref("appearance", applyAppearance);

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribe, current);
}
