// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_SPLIT_RATIO,
  SPLIT_GAP_PX,
  SPLIT_MIN_PANE_PX,
  clampSplitRatio,
  parseSplit,
  passedDragThreshold,
  readStoredSplit,
  splitBoxes,
  splitDropSide,
  splitFits,
  splitRatioBounds,
  splitStorageKey,
  writeStoredSplit,
} from "@/lib/chat-split";

// The geometry and the record behind two chats in the docked panel
// (TASK-3880): where a drop lands, how far the divider may go, what is kept.

describe("chat split geometry", () => {
  it("fits when both chats and the gap have their floor, and not a pixel less", () => {
    const least = 2 * SPLIT_MIN_PANE_PX + SPLIT_GAP_PX;
    expect(splitFits(least)).toBe(true);
    expect(splitFits(least - 1)).toBe(false);
    expect(splitFits(Number.NaN)).toBe(false);
  });

  it("keeps the divider between the two floors, and puts a bad ratio in the middle", () => {
    const { min, max } = splitRatioBounds(700);
    expect(min).toBeCloseTo((250 + SPLIT_GAP_PX / 2) / 700);
    expect(max).toBeCloseTo(1 - (250 + SPLIT_GAP_PX / 2) / 700);
    // Each chat is its share of the panel less half the gap, and keeps its floor.
    expect(min * 700 - SPLIT_GAP_PX / 2).toBeGreaterThanOrEqual(SPLIT_MIN_PANE_PX);
    expect((1 - max) * 700 - SPLIT_GAP_PX / 2).toBeGreaterThanOrEqual(SPLIT_MIN_PANE_PX);
    expect(clampSplitRatio(0.01, 700)).toBeCloseTo(min);
    expect(clampSplitRatio(0.99, 700)).toBeCloseTo(max);
    expect(clampSplitRatio(0.6, 700)).toBe(0.6);
    expect(clampSplitRatio(Number.NaN, 700)).toBe(DEFAULT_SPLIT_RATIO);
    // A panel too short for two leaves no room to move: the middle.
    expect(splitRatioBounds(400)).toEqual({ min: 0.5, max: 0.5 });
  });

  it("drops on the upper or the lower half of the chat", () => {
    const rect = { top: 100, height: 600 };
    expect(splitDropSide(101, rect)).toBe("above");
    expect(splitDropSide(399, rect)).toBe("above");
    expect(splitDropSide(400, rect)).toBe("below");
    expect(splitDropSide(699, rect)).toBe("below");
  });

  it("a small move is not a drag; a finger must leave the strip downward or upward", () => {
    expect(passedDragThreshold(3, 3, "mouse")).toBe(false);
    expect(passedDragThreshold(0, 6, "mouse")).toBe(true);
    expect(passedDragThreshold(8, 2, "mouse")).toBe(true);
    // Sideways is the strip scrolling.
    expect(passedDragThreshold(12, 2, "touch")).toBe(false);
    expect(passedDragThreshold(2, 12, "touch")).toBe(true);
  });

  it("tiles the panel: the upper chat ends where the divider begins, the lower starts where it ends", () => {
    const bottom = "62px + env(safe-area-inset-bottom, 0px)";
    const below = splitBoxes({ side: "below", ratio: 0.4 }, 12, bottom);
    const above = splitBoxes({ side: "above", ratio: 0.4 }, 12, bottom);
    // The main chat is the upper one below the split, the lower one above it.
    expect(below.main.top).toBe("12px");
    expect(below.pane.bottom).toBe(`calc(${bottom})`);
    expect(above.pane.top).toBe("12px");
    expect(above.main.bottom).toBe(`calc(${bottom})`);
    // The same ratio places the same divider whichever chat is on top.
    expect(above.dividerTop).toBe(below.dividerTop);
    expect(below.main.bottom).toContain("(1 - 0.4)");
    expect(below.pane.top).toContain("0.4 *");
  });
});

describe("chat split record", () => {
  beforeEach(() => window.localStorage.clear());

  it("reads only a complete record, and puts a bad ratio in the middle", () => {
    expect(parseSplit(null)).toBeNull();
    expect(parseSplit({ session: "", side: "below", ratio: 0.5 })).toBeNull();
    expect(parseSplit({ session: "s", side: "left", ratio: 0.5 })).toBeNull();
    expect(parseSplit({ session: "s", side: "above", ratio: 0.3 })).toEqual({ session: "s", side: "above", ratio: 0.3 });
    expect(parseSplit({ session: "s", side: "below", ratio: 7 })).toEqual({ session: "s", side: "below", ratio: DEFAULT_SPLIT_RATIO });
  });

  it("is kept per person, and forgotten when there is none", () => {
    const owner = splitStorageKey(null);
    const bob = splitStorageKey("bob");
    expect(owner).not.toBe(bob);
    writeStoredSplit(owner, { session: "s", side: "below", ratio: 0.6 });
    expect(readStoredSplit(owner)).toEqual({ session: "s", side: "below", ratio: 0.6 });
    expect(readStoredSplit(bob)).toBeNull();
    writeStoredSplit(owner, null);
    expect(readStoredSplit(owner)).toBeNull();
    expect(window.localStorage.getItem(owner)).toBeNull();
  });

  it("reads nothing from damaged storage", () => {
    window.localStorage.setItem(splitStorageKey(null), "{not json");
    expect(readStoredSplit(splitStorageKey(null))).toBeNull();
  });
});
