/**
 * The phone layout's navigation gestures (TASK-3302): an edge swipe is Back, a
 * swipe up from the bottom handle or the dock is Home, a swipe up that pauses is
 * Recents, a swipe down the home screen is the system panel, and a recents card
 * swiped up closes its window.
 *
 * Recognised here from pointer samples alone — position and time, no DOM — so
 * the thresholds are tested in one place and the components that feed them
 * (PhoneGestureLayer, PhoneRecents) only draw. Every distance is in CSS pixels
 * and every time in milliseconds on one clock (`performance.now()`).
 */

export interface Sample {
  x: number;
  y: number;
  t: number;
}

/**
 * The handle strip the phone bar collapses to while an app fills the screen:
 * the only room an app gives up besides the safe-area insets.
 */
export const PHONE_HANDLE_PX = 20;
/** How far in from the left or right screen edge a Back swipe may start. */
export const EDGE_ZONE_PX = 16;
/** Inward travel that commits an edge swipe to Back when it is let go. */
export const BACK_COMMIT_PX = 64;
/** Travel under which a press is still a tap rather than a drag. */
export const TAP_SLOP_PX = 10;
/** The longest press that still counts as a tap. */
export const TAP_MAX_MS = 500;
/** Upward travel from the handle that makes a swipe Home. */
export const HOME_LIFT_PX = 48;
/** A shorter swipe still counts when it is a flick: at least this far … */
export const FLICK_MIN_PX = 24;
/** … at this speed or more (px/ms) over the last FLICK_WINDOW_MS. */
export const FLICK_SPEED = 0.6;
export const FLICK_WINDOW_MS = 100;
/** A swipe up from the handle held this still for this long opens Recents. */
export const HOLD_MS = 300;
/** How far the finger may wander while it counts as holding still. */
export const HOLD_STILL_PX = 12;
/** A recents card lifted this far — or a third of its height, if less — closes. */
export const CARD_CLOSE_LIFT_PX = 120;

const distance = (a: Sample, b: Sample) => Math.hypot(b.x - a.x, b.y - a.y);

export type EdgeSide = "left" | "right";

/**
 * Speed of the last stretch of a gesture along one axis, in px/ms, positive in
 * the gesture's direction. Taken over the samples of the last FLICK_WINDOW_MS,
 * so a fast start that ends in a slow crawl is no flick.
 */
function recentSpeed(samples: readonly Sample[], along: (from: Sample, to: Sample) => number): number {
  const last = samples[samples.length - 1];
  if (!last) return 0;
  let first = last;
  for (let i = samples.length - 2; i >= 0; i--) {
    if (last.t - samples[i].t > FLICK_WINDOW_MS) break;
    first = samples[i];
  }
  const dt = last.t - first.t;
  return dt > 0 ? along(first, last) / dt : 0;
}

/** Keeps the samples a speed is read from: the newest, and FLICK_WINDOW_MS behind it. */
function keepRecent(samples: Sample[], p: Sample): Sample[] {
  const next = [...samples, p];
  while (next.length > 2 && p.t - next[1].t > FLICK_WINDOW_MS) next.shift();
  return next;
}

/** An edge swipe in progress. */
export interface EdgeSwipe {
  side: EdgeSide;
  start: Sample;
  last: Sample;
  /** The farthest the pointer got from where it started. */
  travel: number;
  /** Inward travel from the edge, never negative. */
  pull: number;
  /** pull / BACK_COMMIT_PX, capped at 1: how far the indicator has grown. */
  progress: number;
  /** Let go now, it is Back. */
  armed: boolean;
  samples: Sample[];
}

export function startEdgeSwipe(side: EdgeSide, start: Sample): EdgeSwipe {
  return { side, start, last: start, travel: 0, pull: 0, progress: 0, armed: false, samples: [start] };
}

const inward = (side: EdgeSide) => (from: Sample, to: Sample) => (side === "left" ? to.x - from.x : from.x - to.x);

export function moveEdgeSwipe(swipe: EdgeSwipe, p: Sample): EdgeSwipe {
  const pull = Math.max(0, inward(swipe.side)(swipe.start, p));
  return {
    ...swipe,
    last: p,
    travel: Math.max(swipe.travel, distance(swipe.start, p)),
    pull,
    progress: Math.min(1, pull / BACK_COMMIT_PX),
    armed: pull >= BACK_COMMIT_PX,
    samples: keepRecent(swipe.samples, p),
  };
}

/**
 * What letting go does: "back" past the threshold (or on an inward flick),
 * "tap" for a press that never moved — the touch belonged to whatever is under
 * the edge — and "cancel" for a drag that was pulled back below the threshold.
 */
export function endEdgeSwipe(swipe: EdgeSwipe, p: Sample): "back" | "tap" | "cancel" {
  const moved = moveEdgeSwipe(swipe, p);
  if (moved.armed) return "back";
  const speed = recentSpeed(moved.samples, inward(swipe.side));
  if (moved.pull >= FLICK_MIN_PX && speed >= FLICK_SPEED) return "back";
  if (moved.travel < TAP_SLOP_PX && p.t - swipe.start.t <= TAP_MAX_MS) return "tap";
  return "cancel";
}

const upward = (from: Sample, to: Sample) => from.y - to.y;

export type HandleEnd = "tap" | "home" | "recents" | "held" | "cancel";

/**
 * A press on the bottom handle. `move` and `tick` answer "recents" once, the
 * moment a swipe up has held still for HOLD_MS — Recents opens while the finger
 * is still down, as on Android — and `end` then answers "held" (nothing more
 * to do). Otherwise `end` says what letting go does.
 */
export class HandleSwipe {
  readonly start: Sample;
  private anchor: Sample;
  private samples: Sample[];
  private travel = 0;
  private fired = false;
  lift = 0;

  constructor(start: Sample) {
    this.start = start;
    this.anchor = start;
    this.samples = [start];
  }

  /** Past the tap slop: a drag, which takes the pointer and is no click. */
  get dragging(): boolean {
    return this.travel >= TAP_SLOP_PX;
  }

  /** When a still finger would turn into a hold — the time to call `tick` — or null. */
  get holdDue(): number | null {
    if (this.fired || this.lift < HOME_LIFT_PX) return null;
    return this.anchor.t + HOLD_MS;
  }

  move(p: Sample): "recents" | null {
    this.samples = keepRecent(this.samples, p);
    this.travel = Math.max(this.travel, distance(this.start, p));
    const wasBelowHome = this.lift < HOME_LIFT_PX;
    this.lift = Math.max(0, upward(this.start, p));
    // Moving on resets the hold; wandering a little does not. Below the Home
    // distance there is no hold yet: it starts where the lift reaches it.
    if (wasBelowHome || distance(this.anchor, p) > HOLD_STILL_PX) this.anchor = p;
    return this.tick(p.t);
  }

  tick(t: number): "recents" | null {
    const due = this.holdDue;
    if (due === null || t < due) return null;
    this.fired = true;
    return "recents";
  }

  end(p: Sample): HandleEnd {
    if (this.move(p) === "recents") return "recents";
    if (this.fired) return "held";
    if (!this.dragging && p.t - this.start.t <= TAP_MAX_MS) return "tap";
    if (this.lift >= HOME_LIFT_PX) return "home";
    if (this.lift >= FLICK_MIN_PX && recentSpeed(this.samples, upward) >= FLICK_SPEED) return "home";
    return "cancel";
  }
}

/**
 * Whether a drag down the home screen, let go, opens the system panel: the Home
 * swipe's distance or flick, downwards, and more down than sideways. `samples`
 * is the drag, oldest first, ending where it was let go.
 */
export function panelSwipeOpens(samples: readonly Sample[]): boolean {
  const start = samples[0];
  const end = samples[samples.length - 1];
  if (!start || !end) return false;
  const drop = -upward(start, end);
  if (drop <= Math.abs(end.x - start.x)) return false;
  return drop >= HOME_LIFT_PX || (drop >= FLICK_MIN_PX && -recentSpeed(samples, upward) >= FLICK_SPEED);
}

/** A recents card's drag is vertical — the card's to close — rather than the strip's scroll. */
export function cardDragIsVertical(start: Sample, p: Sample): boolean {
  const lift = upward(start, p);
  return lift >= TAP_SLOP_PX && lift > Math.abs(p.x - start.x);
}

/**
 * What letting go of a recents card does: "close" once lifted far enough (or
 * flicked up), "tap" for a press that never moved, "cancel" otherwise.
 * `samples` is the drag, oldest first, ending where it was let go.
 */
export function cardSwipeOutcome(samples: readonly Sample[], cardHeight: number): "close" | "tap" | "cancel" {
  const start = samples[0];
  const end = samples[samples.length - 1];
  if (!start || !end) return "cancel";
  const lift = upward(start, end);
  const sideways = Math.abs(end.x - start.x);
  const needed = Math.min(CARD_CLOSE_LIFT_PX, cardHeight > 0 ? cardHeight / 3 : CARD_CLOSE_LIFT_PX);
  if (lift > sideways && lift >= needed) return "close";
  if (lift > sideways && lift >= FLICK_MIN_PX && recentSpeed(samples, upward) >= FLICK_SPEED) return "close";
  const travel = samples.reduce((m, s) => Math.max(m, distance(start, s)), 0);
  if (travel < TAP_SLOP_PX && end.t - start.t <= TAP_MAX_MS) return "tap";
  return "cancel";
}
