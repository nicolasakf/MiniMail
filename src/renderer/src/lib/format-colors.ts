import { cssColorToHex, inkOn } from "./color";

/**
 * The colors the composer's formatting menus offer, and how a highlight is written into the message.
 *
 * A message carries no theme: it is shown on the reader's page, white for most and dark for some. So a color that
 * is only readable on the sender's own theme (black or white text, a pale highlight under inherited white text)
 * breaks for the other kind of reader.
 *
 *  - **Text colors** are mid-tones that read on both a white and a dark page (`TEXT_COLORS`, checked in the tests).
 *    Black and white are not offered as colors: "Default" is the text color of whatever page shows it.
 *  - **A highlight carries its own ink**: the background and a text color chosen for contrast on it (`highlightStyle`).
 *    Such a highlight reads the same on a white page, a dark page and in the editor, in either theme.
 */

/** Text colors that keep at least 3:1 contrast on white and on the dark page (`#1F1F1F`). */
export const TEXT_COLORS = [
  "#737373", "#EF4444", "#EA580C", "#D97706", "#16A34A",
  "#0D9488", "#3B82F6", "#6366F1", "#A855F7", "#EC4899",
] as const;

/** Highlights: five soft markers, then five stronger ones. Their ink is chosen from each, so any of them reads. */
export const HIGHLIGHT_COLORS = [
  "#FEF08A", "#FED7AA", "#FECACA", "#BFDBFE", "#A7F3D0",
  "#FACC15", "#FB923C", "#F472B6", "#60A5FA", "#4ADE80",
] as const;

/** The style of a highlighted run: its background and the text color that reads on it. */
export function highlightStyle(color: string): string {
  const background = cssColorToHex(color);
  // A color that is not hex or rgb (a named one pasted in) cannot be judged, so it keeps the reader's text color.
  return background ? `background-color: ${background}; color: ${inkOn(background)}` : `background-color: ${color}; color: inherit`;
}
