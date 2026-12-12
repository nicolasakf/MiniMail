/**
 * Most buttons are flat: nothing is drawn until the pointer is over one, then it rises as a raised plate, and it
 * sinks only while held. On (toggled, chosen, or with its menu open) it is raised and tinted (`key-on`). The folder buttons of the list header and the sidebar are the exceptions: they stay
 * raised keys (`plate-1 press-sink face-hover`). The icon keeps its own color on hover.
 */
export const FLAT_KEY =
  "corner-squircle press-sink text-foreground transition-[box-shadow,transform,background-color] duration-100 hover:plate-1 data-[state=open]:key-on focus-visible:shadow-glow";

/** The same flat key for a part that sits inside a plate (a row in a popover or card): it rises one level higher. */
export const FLAT_KEY_IN =
  "corner-squircle press-sink text-foreground transition-[box-shadow,transform,background-color] duration-100 hover:plate-2 data-[state=open]:key-on focus-visible:shadow-glow";

/**
 * A toggle that is only its icon: no plate or tint. Off it is gray and flat, rising uncolored when pointed at; on it is
 * raised and colored. Give it `aria-pressed`; another color than the highlight is `aria-pressed:text-…`.
 */
export const ICON_TOGGLE =
  "icon-toggle outline-none focus-visible:shadow-glow aria-pressed:text-sidebar-primary aria-[pressed=false]:text-muted-foreground aria-[pressed=false]:hover:text-foreground";

/** The small round X inside a chip or a banner: flat, raised when pointed at, sunk while held. */
export const CHIP_KEY = "press-sink rounded-full transition-[box-shadow,transform] hover:plate-3 focus-visible:shadow-glow";

/**
 * The key that is a button and its arrow in one raised piece in the highlight color, a groove between the two halves
 * (Send in the composer, Mention to AI). The caller gives it a height (`h-9`) and puts a `PRIMARY_SPLIT_HALF` button on each side.
 */
export const PRIMARY_SPLIT_KEY =
  "corner-squircle grain inline-flex shrink-0 items-stretch overflow-hidden rounded-xl bg-sidebar-primary text-sidebar-primary-foreground shadow-raise-1 has-[:focus-visible]:shadow-raise-1-glow";

/** Each half of a `PRIMARY_SPLIT_KEY`: it brightens like Compose when pointed at and sinks while held. */
export const PRIMARY_SPLIT_HALF =
  "outline-none transition-[box-shadow,filter] hover:brightness-110 focus-visible:brightness-110 active:shadow-pressed disabled:pointer-events-none disabled:opacity-60";

/** The same split key in the panel's own color, for a command that is not the main one (Mention to AI). */
export const PLATE_SPLIT_KEY =
  "corner-squircle plate-1 inline-flex shrink-0 items-stretch overflow-hidden rounded-xl text-foreground has-[:focus-visible]:shadow-raise-1-glow";

/** Each half of a `PLATE_SPLIT_KEY`: a light wash when pointed at or open, sunk while held. */
export const PLATE_SPLIT_HALF =
  "outline-none transition-[box-shadow,background-color] hover:bg-foreground/[0.07] focus-visible:bg-foreground/[0.07] data-[state=open]:bg-foreground/[0.07] active:shadow-pressed disabled:pointer-events-none disabled:opacity-60";
