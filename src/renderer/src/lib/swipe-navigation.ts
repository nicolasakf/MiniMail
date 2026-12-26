/** Wheel deltas are in CSS pixels. Negative X goes back, positive X goes forward. */
export type SwipeDirection = "back" | "forward";
/** How far the fingers (and their momentum) travel to change page: a short flick or a slow, short drag. */
export const COMMIT_DISTANCE = 120;
const MAX_DRAG = 240;
/** Without the system's gesture signals (a plain browser), a pause this long is taken for the end of a gesture. */
export const IDLE_MS = 140;
/** A gesture is told apart from a tremble after this distance, or after the longer one when it starts diagonally. */
const AXIS_SLOP = 8;
const DIAGONAL_SLOP = 24;
const AXIS_BIAS = 1.5;
/** A pull that turns into a scroll is let go. */
const TURNED_DISTANCE = 40;
/** The signal that a gesture began can arrive this long after its first wheel event. */
const LATE_BEGIN_MS = 250;

/** Start one-to-one with the fingers and gradually resist the pull. */
export function dragOffset(raw: number): number {
  return (MAX_DRAG * raw) / (MAX_DRAG + raw);
}

interface SwipeHandlers {
  onDrag: (direction: SwipeDirection, distance: number, progress: number) => void;
  onSettle: () => void;
  /** The pull went far enough: the page is still where the last `onDrag` put it. */
  onCommit: (direction: SwipeDirection) => void;
}

/**
 * Turns wheel events into swipes. A wheel event does not say whether the fingers are down, paused, lifted (momentum)
 * or starting again, so `begin` and `end` carry what the system knows. Their times are on the clock of the events'
 * `timeStamp`, since they travel separately and a busy page can handle them after the events that followed.
 */
export class SwipeNavigation {
  private x = 0;
  private y = 0;
  private active = false;
  private startedAt = 0;
  private lastEvent = 0;
  private pulling: SwipeDirection | null = null;
  /** The rest of this gesture, momentum included, is not a swipe. */
  private ignored = false;
  private signalled = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly handlers: SwipeHandlers) {}

  get direction(): SwipeDirection | null {
    return this.pulling;
  }

  /** Fingers started a gesture, possibly in the middle of the last one's momentum. */
  begin(at: number): void {
    this.signalled = true;
    clearTimeout(this.timer);
    if (this.active && this.startedAt < at - LATE_BEGIN_MS) this.reset();
  }

  /** The gesture is over: the fingers lifted and its momentum, if any, ran out. */
  end(at: number): void {
    if (this.active && this.startedAt > at) return; // the next gesture's events got here first
    this.reset();
  }

  /** Check scroll ownership once, before the scroller can reach its edge or the page moves under the pointer. */
  feed(
    { deltaX, deltaY, timeStamp }: Pick<WheelEvent, "deltaX" | "deltaY" | "timeStamp">,
    canStart: (direction: SwipeDirection) => boolean,
  ): void {
    if (!deltaX && !deltaY) return;
    if (!this.signalled) {
      // Rendering a large list can delay the idle timer past the start of the next swipe.
      if (this.active && timeStamp - this.lastEvent >= IDLE_MS) this.reset();
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reset(), IDLE_MS);
    }
    if (!this.active) {
      this.active = true;
      this.startedAt = timeStamp;
    }
    this.lastEvent = timeStamp;
    if (this.ignored) return;

    this.x += deltaX;
    this.y += deltaY;
    if (!this.pulling) {
      const across = Math.abs(this.x);
      const along = Math.abs(this.y);
      const travel = Math.max(across, along);
      if (travel < AXIS_SLOP) return;
      const clear = across > along * AXIS_BIAS || along > across * AXIS_BIAS;
      if (!clear && travel < DIAGONAL_SLOP) return;
      const direction = this.x < 0 ? "back" : "forward";
      if (across <= along || !canStart(direction)) {
        this.ignored = true;
        return;
      }
      this.pulling = direction;
    }

    // Reversing retracts this pull. It cannot start a trip in the opposite direction.
    if (this.pulling === "back" ? this.x > 0 : this.x < 0) this.x = 0;
    const pulled = Math.abs(this.x);
    if (pulled >= COMMIT_DISTANCE) {
      const direction = this.pulling;
      this.pulling = null;
      this.ignored = true;
      this.handlers.onCommit(direction);
    } else if (Math.abs(this.y) >= TURNED_DISTANCE && Math.abs(this.y) > pulled) {
      this.cancel();
    } else {
      this.handlers.onDrag(this.pulling, dragOffset(pulled), pulled / COMMIT_DISTANCE);
    }
  }

  /** The view changed mid-pull. Ignore the rest of this gesture, including its momentum. */
  cancel(): void {
    if (!this.active) return;
    this.ignored = true;
    if (!this.pulling) return;
    this.pulling = null;
    this.handlers.onSettle();
  }

  reset(): void {
    clearTimeout(this.timer);
    this.cancel();
    this.active = this.ignored = false;
    this.x = this.y = 0;
  }
}
