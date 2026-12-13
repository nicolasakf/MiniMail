import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMIT_DISTANCE, IDLE_MS, MAX_DRAG, SwipeNavigation, dragOffset } from "./swipe-navigation";

describe("swipe navigation", () => {
  const onCommit = vi.fn();
  const onDrag = vi.fn();
  const onSettle = vi.fn();
  const canStart = vi.fn(() => true);
  let swipe: SwipeNavigation;
  const wheel = (x: number, y = 0) => swipe.feed({ deltaX: x, deltaY: y, timeStamp: performance.now() }, canStart);
  const lift = () => vi.advanceTimersByTime(IDLE_MS + 1);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    swipe = new SwipeNavigation({ onDrag, onSettle, onCommit });
  });
  afterEach(() => vi.useRealTimers());

  it("tracks small motions closely and resists long pulls", () => {
    expect(dragOffset(0)).toBe(0);
    expect(dragOffset(10)).toBeGreaterThan(9);
    expect(dragOffset(100)).toBeLessThan(100);
    expect(dragOffset(100_000)).toBeLessThanOrEqual(MAX_DRAG);
    expect(dragOffset(200) - dragOffset(100)).toBeLessThan(dragOffset(100));
  });

  it.each([[-1, "back"], [1, "forward"]] as const)("accepts %i after a noisy start", (sign, direction) => {
    wheel(0, 1);
    wheel(-sign, 0);
    expect(onDrag).not.toHaveBeenCalled();
    wheel(sign * 101, 1);
    expect(onDrag).toHaveBeenCalledWith(direction, dragOffset(100), 100 / COMMIT_DISTANCE);
    wheel(sign * (COMMIT_DISTANCE - 100));
    expect(onCommit).toHaveBeenCalledWith(direction);
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(canStart).toHaveBeenCalledTimes(1);
  });

  it("retracts on reversal and settles without navigating on release", () => {
    wheel(-150);
    wheel(100);
    expect(onDrag).toHaveBeenLastCalledWith("back", dragOffset(50), 50 / COMMIT_DISTANCE);
    wheel(400);
    lift();
    expect(onSettle).toHaveBeenCalledTimes(1);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("commits once even if momentum continues onto a page with both directions available", () => {
    for (let i = 0; i < 100; i++) wheel(-10, 1);
    wheel(500);
    expect(onCommit.mock.calls).toEqual([["back"]]);
    lift();
    wheel(COMMIT_DISTANCE);
    expect(onCommit.mock.calls).toEqual([["back"], ["forward"]]);
  });

  it("separates gestures even if rendering delayed the idle timer", () => {
    swipe.feed({ deltaX: -COMMIT_DISTANCE, deltaY: 0, timeStamp: 0 }, canStart);
    swipe.feed({ deltaX: COMMIT_DISTANCE, deltaY: 0, timeStamp: IDLE_MS + 1 }, canStart);
    expect(onCommit.mock.calls).toEqual([["back"], ["forward"]]);
  });

  it("waits until an initially diagonal gesture has a clear axis", () => {
    wheel(8, 5);
    expect(onDrag).not.toHaveBeenCalled();
    wheel(40, 1);
    expect(onDrag).toHaveBeenCalledWith("forward", dragOffset(48), 48 / COMMIT_DISTANCE);
  });

  it("ignores a vertical scroll and cancels a pull that becomes vertical", () => {
    wheel(-2, 10);
    wheel(-400);
    expect(onDrag).not.toHaveBeenCalled();
    expect(canStart).not.toHaveBeenCalled();
    lift();
    wheel(-10);
    wheel(0, 30);
    wheel(-400);
    expect(onSettle).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("leaves the entire swipe to a nested scroller even after it reaches an edge", () => {
    canStart.mockReturnValueOnce(false);
    wheel(15);
    wheel(400);
    expect(canStart).toHaveBeenCalledExactlyOnceWith("forward");
    expect(onDrag).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("drops a partial pull when the view changes and accepts a fresh gesture", () => {
    wheel(-150);
    swipe.cancel();
    wheel(-400);
    lift();
    expect(onCommit).not.toHaveBeenCalled();
    expect(onSettle).toHaveBeenCalledOnce();
    wheel(-COMMIT_DISTANCE);
    expect(onCommit).toHaveBeenCalledWith("back");
  });
});
