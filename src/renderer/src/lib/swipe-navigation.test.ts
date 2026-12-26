import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMIT_DISTANCE, IDLE_MS, SwipeNavigation, dragOffset } from "./swipe-navigation";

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
    expect(dragOffset(200) - dragOffset(100)).toBeLessThan(dragOffset(100));
  });

  it.each([[-1, "back"], [1, "forward"]] as const)("accepts %i after a noisy start", (sign, direction) => {
    wheel(0, 1);
    wheel(-sign, 0);
    expect(onDrag).not.toHaveBeenCalled();
    wheel(sign * 61, 1);
    expect(onDrag).toHaveBeenCalledWith(direction, dragOffset(60), 60 / COMMIT_DISTANCE);
    expect(onSettle).not.toHaveBeenCalled();
    wheel(sign * (COMMIT_DISTANCE - 60));
    expect(onCommit).toHaveBeenCalledWith(direction);
    expect(onSettle).not.toHaveBeenCalled(); // the page is still pulled: whoever changes the page brings it back
    expect(canStart).toHaveBeenCalledTimes(1);
  });

  it("retracts on reversal and settles without navigating on release", () => {
    wheel(-100);
    wheel(60);
    expect(onDrag).toHaveBeenLastCalledWith("back", dragOffset(40), 40 / COMMIT_DISTANCE);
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
    wheel(9, 10);
    expect(onDrag).not.toHaveBeenCalled();
    wheel(40, 1);
    expect(onDrag).toHaveBeenCalledWith("forward", dragOffset(49), 49 / COMMIT_DISTANCE);
  });

  it("ignores a vertical scroll and cancels a pull that becomes vertical", () => {
    wheel(-2, 10);
    wheel(-400);
    expect(onDrag).not.toHaveBeenCalled();
    expect(canStart).not.toHaveBeenCalled();
    lift();
    wheel(-20);
    wheel(-5, 15); // a wobble does not lose the pull
    expect(onSettle).not.toHaveBeenCalled();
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
    wheel(-100);
    swipe.cancel();
    wheel(-400);
    lift();
    expect(onCommit).not.toHaveBeenCalled();
    expect(onSettle).toHaveBeenCalledOnce();
    wheel(-COMMIT_DISTANCE);
    expect(onCommit).toHaveBeenCalledWith("back");
  });

  describe("with the system's gesture signals", () => {
    const at = (x: number, timeStamp: number, y = 0) => swipe.feed({ deltaX: x, deltaY: y, timeStamp }, canStart);

    it("takes a new swipe in the middle of the last gesture's momentum", () => {
      swipe.begin(0);
      for (let t = 0; t < 300; t += 8) at(0, t, 10);
      swipe.end(300);
      swipe.begin(301);
      at(-COMMIT_DISTANCE, 302);
      expect(onCommit.mock.calls).toEqual([["back"]]);
    });

    it("keeps a pull while the fingers rest, and lets go when they lift", () => {
      swipe.begin(0);
      at(-80, 1);
      vi.advanceTimersByTime(3000);
      expect(onSettle).not.toHaveBeenCalled();
      at(-30, 3000);
      expect(onDrag).toHaveBeenLastCalledWith("back", dragOffset(110), 110 / COMMIT_DISTANCE);
      swipe.end(3100);
      expect(onSettle).toHaveBeenCalledOnce();
      expect(onCommit).not.toHaveBeenCalled();
    });

    it("keeps the first gesture's pull when its signal arrives after the first event", () => {
      at(-80, 100);
      swipe.begin(104);
      vi.advanceTimersByTime(IDLE_MS * 2);
      at(-40, 400);
      expect(onCommit).toHaveBeenCalledExactlyOnceWith("back");
    });

    it("ignores the end of a gesture that arrives after the next one started", () => {
      swipe.begin(0);
      at(-20, 1);
      swipe.end(100);
      at(-80, 200);
      swipe.end(150);
      at(-40, 210);
      expect(onCommit).toHaveBeenCalledExactlyOnceWith("back");
    });

    it("starts over when the end of the last gesture never came", () => {
      swipe.begin(0);
      at(0, 1, 50);
      swipe.begin(5000);
      at(-COMMIT_DISTANCE, 5001);
      expect(onCommit).toHaveBeenCalledExactlyOnceWith("back");
    });
  });
});
