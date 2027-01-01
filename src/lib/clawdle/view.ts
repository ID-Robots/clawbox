// How one Clawdle window looks at its page (TASK-4224): how far in, and which
// part of it is on screen. Pure maths, and the copy of it this browser keeps.
// It is never part of the canvas: no op, no undo step, nothing on the server.

import type { Point, Size } from "@/lib/screenshot/geometry";

/** `zoom` is screen pixels a page pixel; `x`,`y` the page point in the middle of the visible area. */
export interface View extends Point {
  zoom: number;
  /** The page and visible area (`sizes`) a zoom near the area's edge left less than KEEP_ON_SCREEN of the page in: right as it is while they last. */
  made?: string;
}

/** The visible area, and how many device pixels one of its pixels is. */
export interface Seen extends Size {
  dpr: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 10;
/** The air round a fitted page, on every side. */
const FIT_AIR = 16;
/** How much of the page stays on screen each way, however far it is pushed. Zooming can leave less: the point under the pointer goes first. */
export const KEEP_ON_SCREEN = 48;
/** Where the plus and minus buttons stop. */
const STOPS = [MIN_ZOOM, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, MAX_ZOOM];

const between = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** `view` moved by less than a pixel, its page's corner on a whole device pixel: the page's edges are sharp then, and so is a picture at 100%. */
export function onPixels(view: View, seen: Seen): View {
  const axis = (middle: number, side: number) => (side / 2 - Math.round((side / 2 - middle * view.zoom) * seen.dpr) / seen.dpr) / view.zoom;
  return { zoom: view.zoom, x: axis(view.x, seen.width), y: axis(view.y, seen.height) };
}

/** The whole page, never enlarged. A huge page goes below MIN_ZOOM here, and only here. */
export function fitView(page: Size, seen: Seen): View {
  const zoom = Math.min(Math.max(1, seen.width - FIT_AIR * 2) / page.width, Math.max(1, seen.height - FIT_AIR * 2) / page.height, 1);
  return onPixels({ zoom, x: page.width / 2, y: page.height / 2 }, seen);
}

const sizes = (page: Size, seen: Seen) => `${page.width}x${page.height} in ${seen.width}x${seen.height}`;

/** How far beside the page the middle of the visible area may lie for `keep` pixels of the page to stay on screen. */
const beyond = (length: number, side: number, zoom: number, keep: number) => (side / 2 - Math.min(keep, length * zoom, side / 2)) / zoom;

/** `view` with its page still on screen: the page or the visible area (`seen`) may have changed since it was made. */
export function clampView(view: View, page: Size, seen: Seen): View {
  const zoom = between(view.zoom, Math.min(MIN_ZOOM, fitView(page, seen).zoom), MAX_ZOOM);
  const asMade = view.made === sizes(page, seen);
  const axis = (middle: number, length: number, side: number) => {
    const air = beyond(length, side, zoom, asMade ? 0 : KEEP_ON_SCREEN);
    return between(middle, -air, length + air);
  };
  return { zoom, x: axis(view.x, page.width, seen.width), y: axis(view.y, page.height, seen.height), ...(asMade && { made: view.made }) };
}

/**
 * Every pan (no `zoom`), zoom and pinch: the page point under `from` comes to
 * lie under `to`, at `zoom`. A zoom keeps it there even where that leaves less
 * than KEEP_ON_SCREEN of the page; a pan stops before. Beside the page it is
 * the page's nearest point that is held, so zooming in there does not push the
 * page away.
 */
export function moveView(view: View, page: Size, seen: Seen, from: Point, to: Point = from, zoom?: number): View {
  const asked = zoom ?? view.zoom;
  // Below the limit already (a huge page, fitted): in goes to the limit at once, out goes nowhere. Two fingers that only move it waver by less than 2%.
  const least = asked > view.zoom * 1.02 ? MIN_ZOOM : Math.min(view.zoom, MIN_ZOOM);
  const next = asked < MIN_ZOOM ? least : Math.min(asked, MAX_ZOOM);
  let made: string | undefined;
  const axis = (middle: number, length: number, side: number, start: number, end: number) => {
    const under = middle + (start - side / 2) / view.zoom;
    const held = between(under, 0, length);
    const wanted = held - ((held - middle) * view.zoom + end - start) / next;
    // How far this may go at the least: a pan as far as the page already is, a zoom to where its point is still on screen.
    const reach = zoom === undefined ? middle : held === under ? wanted + (end - between(end, 0, side)) / next : 0;
    const air = beyond(length, side, next, KEEP_ON_SCREEN);
    const now = between(wanted, Math.min(-air, reach), Math.max(length + air, reach));
    if (now < -air || now > length + air) made = sizes(page, seen);
    return now;
  };
  const x = axis(view.x, page.width, seen.width, from.x, to.x);
  const y = axis(view.y, page.height, seen.height, from.y, to.y);
  return { zoom: next, x, y, ...(made && { made }) };
}

/** Where the page's corner lies in the visible area; on a whole device pixel where a page pixel is a whole number of them, or a picture would be blurred. */
export function pageCorner(view: View, seen: Seen): Point {
  const { zoom, x, y } = Number.isInteger(view.zoom * seen.dpr) ? onPixels(view, seen) : view;
  return { x: seen.width / 2 - x * zoom, y: seen.height / 2 - y * zoom };
}

/** What a turn of the wheel makes of `zoom`. A trackpad's pinch is one too, with `ctrlKey`: its turn is 100 × ln(how far the fingers opened). */
export function wheelZoom(zoom: number, e: Pick<WheelEvent, "deltaY" | "deltaMode" | "ctrlKey">): number {
  const pixels = e.deltaY * (e.deltaMode === 0 ? 1 : e.deltaMode === 1 ? 33 : 400);
  // Several quick turns come as one large event and count in full; with `ctrlKey` a large one is the wheel under Ctrl, not fingers.
  const next = zoom * Math.exp(-(e.ctrlKey ? between(pixels * 0.01, -0.3, 0.3) : pixels * 0.002));
  return pixels < 0 ? Math.max(next, MIN_ZOOM) : next;
}

/** The next stop of the plus (`1`) or the minus (`-1`) button; `zoom` itself at the limit. */
export function stepZoom(zoom: number, way: 1 | -1): number {
  const next = way > 0 ? STOPS.find((stop) => stop > zoom * 1.001) : STOPS.filter((stop) => stop < zoom * 0.999).at(-1);
  return next ?? zoom;
}

/** The views this browser keeps, the canvas looked at last first. */
export const CLAWDLE_VIEWS_KEY = "clawbox:clawdle:views:v1";
export const MAX_KEPT_VIEWS = 50;

type Kept = [id: string, zoom: number, x: number, y: number, made?: string];

function isKept(entry: unknown): entry is Kept {
  if (!Array.isArray(entry) || typeof entry[0] !== "string") return false;
  if (entry.length !== 4 && !(entry.length === 5 && typeof entry[4] === "string")) return false;
  return entry.slice(1, 4).every((n) => typeof n === "number" && Number.isFinite(n)) && entry[1] > 0;
}

function keptViews(): Kept[] {
  try {
    const list: unknown = JSON.parse(window.localStorage.getItem(CLAWDLE_VIEWS_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter(isKept) : [];
  } catch {
    return [];
  }
}

/** The view a canvas was left at; null where it follows the window. */
export function readView(canvasId: string): View | null {
  const found = keptViews().find(([id]) => id === canvasId);
  return found ? { zoom: found[1], x: found[2], y: found[3], ...(found[4] && { made: found[4] }) } : null;
}

/** Keeps a canvas's view for the next time it is opened here; null forgets it. */
export function keepView(canvasId: string, view: View | null): void {
  const rest = keptViews().filter(([id]) => id !== canvasId);
  const kept: Kept[] = view ? [view.made ? [canvasId, view.zoom, view.x, view.y, view.made] : [canvasId, view.zoom, view.x, view.y]] : [];
  const next = [...kept, ...rest];
  try {
    window.localStorage.setItem(CLAWDLE_VIEWS_KEY, JSON.stringify(next.slice(0, MAX_KEPT_VIEWS)));
  } catch {
    /* no storage here: the view lasts as long as the window */
  }
}
