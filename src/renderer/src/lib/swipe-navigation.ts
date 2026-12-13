/** Wheel deltas are in CSS pixels. Negative X goes back, positive X goes forward. */
export type SwipeDirection = "back" | "forward";
export const COMMIT_DISTANCE = 320;
export const MAX_DRAG = 120;
/** Wheel events have no end marker. Keep the momentum tail with the gesture that started it. */
export const IDLE_MS = 140;
const AXIS_SLOP = 8;
const HORIZONTAL_BIAS = 2;

/** Start one-to-one with the fingers and gradually resist the pull. */
export function dragOffset(raw: number): number {
  return MAX_DRAG * raw / (MAX_DRAG + raw);
}

interface SwipeHandlers {
  onDrag: (direction: SwipeDirection, distance: number, progress: number) => void;
  onSettle: () => void;
  onCommit: (direction: SwipeDirection) => void;
}

export class SwipeNavigation {
  private x = 0;
  private y = 0;
  private direction: SwipeDirection | null = null;
  private ignored = false;
  private lastEvent = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly handlers: SwipeHandlers) {}

  /** Check scroll ownership once, before the scroller can reach its edge or the page moves under the pointer. */
  feed(
    { deltaX, deltaY, timeStamp }: Pick<WheelEvent, "deltaX" | "deltaY" | "timeStamp">,
    canStart: (direction: SwipeDirection) => boolean,
  ): void {
    if (!deltaX && !deltaY) return;
    // Rendering a large list can delay the idle timer past the start of the next swipe.
    if (this.timer !== undefined && timeStamp - this.lastEvent >= IDLE_MS) this.reset();
    this.lastEvent = timeStamp;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.reset(), IDLE_MS);
    if (this.ignored) return;

    this.y += Math.abs(deltaY);
    if (!this.direction) {
      this.x += deltaX;
      // Wait through small, ambiguous ticks. A clear vertical scroll keeps the gesture.
      const horizontal = Math.abs(this.x) > this.y * HORIZONTAL_BIAS;
      if (this.y < AXIS_SLOP && (!horizontal || Math.abs(this.x) < AXIS_SLOP)) return;
      const direction = this.x < 0 ? "back" : "forward";
      if (!horizontal || !canStart(direction)) {
        this.ignored = true;
        return;
      }
      this.direction = direction;
      this.x = Math.abs(this.x);
    } else {
      // Reversing retracts this pull. It cannot start a trip in the opposite direction.
      this.x = Math.max(0, this.x + (this.direction === "back" ? -deltaX : deltaX));
      if (this.y >= AXIS_SLOP && this.y * HORIZONTAL_BIAS >= this.x) {
        this.cancel();
        return;
      }
    }

    if (this.x >= COMMIT_DISTANCE) {
      const direction = this.direction;
      this.cancel();
      this.handlers.onCommit(direction);
    } else {
      this.handlers.onDrag(this.direction, dragOffset(this.x), this.x / COMMIT_DISTANCE);
    }
  }

  /** The view changed mid-pull. Ignore the rest of this gesture, including its momentum. */
  cancel(): void {
    if (this.timer === undefined) return;
    this.ignored = true;
    if (this.direction) this.handlers.onSettle();
    this.direction = null;
  }

  reset(): void {
    clearTimeout(this.timer);
    this.cancel();
    this.timer = undefined;
    this.ignored = false;
    this.x = this.y = 0;
  }
}
