// How one Clawdle window looks at its page (TASK-4224): how far in, and which
// part of it is on screen. Pure maths, and the copy of it this browser keeps.
// It is never part of the canvas: no op, no undo step, nothing on the server.

import type { Point, Size } from "@/lib/screenshot/geometry";

/** `zoom` is screen pixels a page pixel; `x`,`y` the page point in the middle of the visible area. */
export interface View extends Point {
  zoom: number;
}

/** The visible area, and how many device pixels one of its pixels is. */
export interface Seen extends Size {
  dpr: number;
}

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 10;
/** The air round a fitted page, on every side. */
const FIT_AIR = 16;
/** How much of the page stays on screen each way, however far it is pushed. */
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

/** `view` with its page still on screen: the page or the visible area (`seen`) may have changed since it was made. */
export function clampView(view: View, page: Size, seen: Seen): View {
  const zoom = between(view.zoom, Math.min(MIN_ZOOM, fitView(page, seen).zoom), MAX_ZOOM);
  const axis = (middle: number, length: number, side: number) => {
    const beyond = (side / 2 - Math.min(KEEP_ON_SCREEN, length * zoom, side / 2)) / zoom;
    return between(middle, -beyond, length + beyond);
  };
  return { zoom, x: axis(view.x, page.width, seen.width), y: axis(view.y, page.height, seen.height) };
}

/**
 * Every pan and zoom: the page point under `from` comes to lie under `to`, at
 * `zoom`. Beside the page it is the page's nearest point that is held, so
 * zooming in there does not push the page away.
 */
export function moveView(view: View, page: Size, seen: Seen, from: Point, to: Point = from, zoom: number = view.zoom): View {
  // Below the limit already (a huge page, fitted): it stays there until it is zoomed in far enough.
  const next = zoom < MIN_ZOOM ? Math.min(view.zoom, MIN_ZOOM) : Math.min(zoom, MAX_ZOOM);
  const axis = (middle: number, length: number, side: number, start: number, end: number) => {
    const held = between(middle + (start - side / 2) / view.zoom, 0, length);
    const lies = (held - middle) * view.zoom + end - start;
    return held - lies / next;
  };
  return clampView({
    zoom: next,
    x: axis(view.x, page.width, seen.width, from.x, to.x),
    y: axis(view.y, page.height, seen.height, from.y, to.y),
  }, page, seen);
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

type Kept = [id: string, zoom: number, x: number, y: number];

function isKept(entry: unknown): entry is Kept {
  if (!Array.isArray(entry) || typeof entry[0] !== "string") return false;
  return entry.length === 4 && entry.slice(1).every((n) => typeof n === "number" && Number.isFinite(n)) && entry[1] > 0;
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
  return found ? { zoom: found[1], x: found[2], y: found[3] } : null;
}

/** Keeps a canvas's view for the next time it is opened here; null forgets it. */
export function keepView(canvasId: string, view: View | null): void {
  const rest = keptViews().filter(([id]) => id !== canvasId);
  const next: Kept[] = view ? [[canvasId, view.zoom, view.x, view.y], ...rest] : rest;
  try {
    window.localStorage.setItem(CLAWDLE_VIEWS_KEY, JSON.stringify(next.slice(0, MAX_KEPT_VIEWS)));
  } catch {
    /* no storage here: the view lasts as long as the window */
  }
}
