import { describe, expect, it } from "vitest";
import {
  BACK_COMMIT_PX,
  CARD_CLOSE_LIFT_PX,
  EDGE_ZONE_PX,
  FLICK_MIN_PX,
  HOLD_MS,
  HOME_LIFT_PX,
  HandleSwipe,
  PHONE_HANDLE_PX,
  TAP_MAX_MS,
  cardDragIsVertical,
  cardSwipeOutcome,
  endEdgeSwipe,
  moveEdgeSwipe,
  panelSwipeOpens,
  startEdgeSwipe,
  type Sample,
} from "@/lib/phone-gestures";

const at = (x: number, y: number, t: number): Sample => ({ x, y, t });

describe("the phone's gesture constants", () => {
  it("keep the handle strip slim and the edge zone near the edge", () => {
    expect(PHONE_HANDLE_PX).toBeLessThanOrEqual(20);
    expect(EDGE_ZONE_PX).toBeGreaterThan(0);
    expect(EDGE_ZONE_PX).toBeLessThanOrEqual(20);
  });
});

describe("an edge swipe", () => {
  it("grows its indicator with the inward pull and arms at the threshold", () => {
    let s = startEdgeSwipe("left", at(2, 300, 0));
    s = moveEdgeSwipe(s, at(2 + BACK_COMMIT_PX / 2, 304, 100));
    expect(s.pull).toBe(BACK_COMMIT_PX / 2);
    expect(s.progress).toBeCloseTo(0.5);
    expect(s.armed).toBe(false);
    s = moveEdgeSwipe(s, at(2 + BACK_COMMIT_PX + 30, 310, 400));
    expect(s.progress).toBe(1);
    expect(s.armed).toBe(true);
    expect(s.last).toEqual(at(2 + BACK_COMMIT_PX + 30, 310, 400));
  });

  it("is Back when let go past the threshold, from either edge", () => {
    const left = moveEdgeSwipe(startEdgeSwipe("left", at(1, 400, 0)), at(40, 400, 300));
    expect(endEdgeSwipe(left, at(1 + BACK_COMMIT_PX, 410, 600))).toBe("back");
    const right = moveEdgeSwipe(startEdgeSwipe("right", at(389, 400, 0)), at(350, 400, 300));
    expect(endEdgeSwipe(right, at(389 - BACK_COMMIT_PX - 5, 400, 600))).toBe("back");
  });

  it("cancels when let go below the threshold — pulled back counts as not pulled", () => {
    let s = startEdgeSwipe("left", at(1, 400, 0));
    s = moveEdgeSwipe(s, at(1 + BACK_COMMIT_PX + 20, 400, 300));
    expect(s.armed).toBe(true);
    // Back towards the edge, slowly, before letting go.
    s = moveEdgeSwipe(s, at(30, 400, 700));
    expect(s.armed).toBe(false);
    expect(endEdgeSwipe(s, at(20, 400, 900))).toBe("cancel");
  });

  it("never pulls the wrong way: outward travel is no pull", () => {
    const s = moveEdgeSwipe(startEdgeSwipe("right", at(380, 400, 0)), at(389, 400, 50));
    expect(s.pull).toBe(0);
    expect(endEdgeSwipe(s, at(389, 400, 600))).toBe("cancel");
  });

  it("is Back on a quick inward flick shorter than the threshold", () => {
    let s = startEdgeSwipe("left", at(2, 400, 0));
    s = moveEdgeSwipe(s, at(12, 400, 20));
    s = moveEdgeSwipe(s, at(30, 400, 40));
    expect(endEdgeSwipe(s, at(2 + FLICK_MIN_PX + 16, 400, 60))).toBe("back");
  });

  it("is not Back on a slow drag of the same length", () => {
    let s = startEdgeSwipe("left", at(2, 400, 0));
    s = moveEdgeSwipe(s, at(20, 400, 400));
    expect(endEdgeSwipe(s, at(2 + FLICK_MIN_PX + 16, 400, 800))).toBe("cancel");
  });

  it("hands a press that never moved on as a tap", () => {
    const s = startEdgeSwipe("left", at(5, 200, 0));
    expect(endEdgeSwipe(moveEdgeSwipe(s, at(7, 202, 40)), at(7, 202, 80))).toBe("tap");
    // Held too long to be a tap: nothing.
    expect(endEdgeSwipe(s, at(5, 200, TAP_MAX_MS + 1))).toBe("cancel");
  });
});

describe("a swipe on the bottom handle", () => {
  it("is a tap while it stays within the slop", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    expect(s.move(at(197, 828, 30))).toBeNull();
    expect(s.dragging).toBe(false);
    expect(s.end(at(197, 828, 60))).toBe("tap");
  });

  it("is Home when swiped up far enough and let go without pausing", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 810, 40));
    expect(s.dragging).toBe(true);
    s.move(at(196, 790, 80));
    expect(s.end(at(196, 830 - HOME_LIFT_PX - 10, 120))).toBe("home");
  });

  it("is Home on a short fast flick up", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 820, 10));
    expect(s.end(at(195, 830 - FLICK_MIN_PX - 4, 30))).toBe("home");
  });

  it("is nothing for a short slow drag or a sideways one", () => {
    const slow = new HandleSwipe(at(195, 830, 0));
    slow.move(at(195, 815, 300));
    expect(slow.end(at(195, 806, 700))).toBe("cancel");
    const sideways = new HandleSwipe(at(100, 830, 0));
    sideways.move(at(180, 828, 100));
    expect(sideways.end(at(260, 829, 200))).toBe("cancel");
  });

  it("opens Recents once when the swipe up pauses, and is then done", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    expect(s.holdDue).toBeNull();
    expect(s.move(at(195, 760, 80))).toBeNull();
    // Up past the Home distance: a still finger would be a hold at…
    expect(s.holdDue).toBe(80 + HOLD_MS);
    // Wandering a few pixels is still holding still.
    expect(s.move(at(197, 757, 200))).toBeNull();
    expect(s.tick(80 + HOLD_MS - 1)).toBeNull();
    expect(s.tick(80 + HOLD_MS)).toBe("recents");
    // Once only.
    expect(s.tick(80 + HOLD_MS + 50)).toBeNull();
    expect(s.holdDue).toBeNull();
    expect(s.end(at(195, 700, 900))).toBe("held");
  });

  it("restarts the hold whenever the finger moves on", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 770, 50));
    s.move(at(195, 740, 300));
    expect(s.tick(50 + HOLD_MS)).toBeNull();
    expect(s.holdDue).toBe(300 + HOLD_MS);
    expect(s.move(at(195, 738, 300 + HOLD_MS))).toBe("recents");
  });

  it("does not count a pause below the Home distance as a hold", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 815, 40));
    expect(s.holdDue).toBeNull();
    expect(s.tick(40 + HOLD_MS * 3)).toBeNull();
    expect(s.end(at(195, 815, 40 + HOLD_MS * 3))).toBe("cancel");
  });

  it("starts the hold when the lift first reaches the Home distance, not at a pause just below it", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 790, 50));
    // Paused 40px up, then on to 48px: within HOLD_STILL_PX of the pause.
    expect(s.move(at(195, 782, 1_000))).toBeNull();
    expect(s.holdDue).toBe(1_000 + HOLD_MS);
    expect(s.tick(1_000 + HOLD_MS - 1)).toBeNull();
    expect(s.tick(1_000 + HOLD_MS)).toBe("recents");
  });

  it("is Recents when let go exactly as the hold comes due", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 760, 60));
    expect(s.end(at(195, 760, 60 + HOLD_MS))).toBe("recents");
  });

  it("reports how far it has lifted, never below zero", () => {
    const s = new HandleSwipe(at(195, 830, 0));
    s.move(at(195, 840, 20));
    expect(s.lift).toBe(0);
    s.move(at(195, 800, 40));
    expect(s.lift).toBe(30);
  });
});

describe("a recents card", () => {
  it("takes a drag that goes up more than sideways, past the slop", () => {
    const start = at(100, 500, 0);
    expect(cardDragIsVertical(start, at(102, 494, 10))).toBe(false);
    expect(cardDragIsVertical(start, at(102, 480, 10))).toBe(true);
    expect(cardDragIsVertical(start, at(140, 480, 10))).toBe(false);
    expect(cardDragIsVertical(start, at(100, 530, 10))).toBe(false);
  });

  it("closes when lifted a third of its height, or CARD_CLOSE_LIFT_PX on a tall card", () => {
    const short = 240;
    expect(cardSwipeOutcome([at(100, 500, 0), at(100, 500 - short / 3, 600)], short)).toBe("close");
    expect(cardSwipeOutcome([at(100, 500, 0), at(100, 500 - short / 3 + 5, 600)], short)).toBe("cancel");
    const tall = 900;
    expect(cardSwipeOutcome([at(100, 500, 0), at(100, 500 - CARD_CLOSE_LIFT_PX, 600)], tall)).toBe("close");
  });

  it("closes on a quick flick up, and not on a sideways or downward drag", () => {
    expect(cardSwipeOutcome([at(100, 500, 0), at(100, 485, 20), at(100, 468, 40)], 500)).toBe("close");
    expect(cardSwipeOutcome([at(100, 500, 0), at(260, 340, 600)], 500)).toBe("cancel");
    expect(cardSwipeOutcome([at(100, 500, 0), at(100, 700, 600)], 500)).toBe("cancel");
  });

  it("is a tap for a press that never moved, and nothing with no samples", () => {
    expect(cardSwipeOutcome([at(100, 500, 0), at(103, 498, 80)], 500)).toBe("tap");
    expect(cardSwipeOutcome([], 500)).toBe("cancel");
    // A card of no height still closes at the fixed distance.
    expect(cardSwipeOutcome([at(100, 500, 0), at(100, 500 - CARD_CLOSE_LIFT_PX, 600)], 0)).toBe("close");
  });
});

describe("the swipe down for the system panel", () => {
  it("opens past the Home distance, or on a shorter flick", () => {
    expect(panelSwipeOpens([at(100, 200, 0), at(104, 200 + HOME_LIFT_PX, 600)])).toBe(true);
    expect(panelSwipeOpens([at(100, 200, 0), at(100, 215, 20), at(100, 200 + FLICK_MIN_PX + 6, 40)])).toBe(true);
  });

  it("does not open for a short slow drag, one pulled back up, one more sideways than down, or a swipe up", () => {
    expect(panelSwipeOpens([at(100, 200, 0), at(100, 230, 600)])).toBe(false);
    expect(panelSwipeOpens([at(100, 200, 0), at(100, 320, 300), at(100, 210, 600)])).toBe(false);
    expect(panelSwipeOpens([at(100, 200, 0), at(190, 280, 300)])).toBe(false);
    expect(panelSwipeOpens([at(100, 300, 0), at(100, 200, 200)])).toBe(false);
    expect(panelSwipeOpens([])).toBe(false);
  });
});
