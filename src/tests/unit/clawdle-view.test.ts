/**
 * How a Clawdle window looks at its page (src/lib/clawdle/view.ts, TASK-4224):
 * the point under the cursor stays put, the zoom has its limits, every part of
 * the page can be brought on screen and none of them loses it, and the view a
 * canvas was left at comes back, whatever is in the browser's storage.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLAWDLE_VIEWS_KEY, KEEP_ON_SCREEN, MAX_KEPT_VIEWS, MAX_ZOOM, MIN_ZOOM,
  clampView, fitView, keepView, moveView, pageCorner, readView, stepZoom, wheelZoom, type View,
} from "@/lib/clawdle/view";

const page = { width: 1600, height: 1000 };
const seen = { width: 1100, height: 600, dpr: 1 };
const huge = { width: 8192, height: 8192 };
const middle = { x: seen.width / 2, y: seen.height / 2 };

/** Where a page point is on screen, and the page point at a place on screen. */
const onScreen = (v: View, p: { x: number; y: number }) => ({ x: middle.x + (p.x - v.x) * v.zoom, y: middle.y + (p.y - v.y) * v.zoom });
const under = (v: View, s: { x: number; y: number }) => ({ x: v.x + (s.x - middle.x) / v.zoom, y: v.y + (s.y - middle.y) / v.zoom });
const near = (a: { x: number; y: number }, b: { x: number; y: number }, digits = 6) => {
  expect(a.x).toBeCloseTo(b.x, digits);
  expect(a.y).toBeCloseTo(b.y, digits);
};

describe("zooming", () => {
  it("keeps the page point under the cursor where it is, in and out, at every zoom", () => {
    const fitted = fitView(page, seen);
    for (const at of [middle, { x: 180, y: 60 }, { x: 900, y: 540 }, { x: 420, y: 333.5 }]) {
      const point = under(fitted, at);
      let view = fitted;
      for (const zoom of [0.9, 1, 2.5, 4, 10, 7, 3, 1, 0.5]) {
        view = moveView(view, page, seen, at, at, zoom);
        expect(view.zoom).toBe(zoom);
        near(under(view, at), point);
      }
    }
  });

  it("holds a pinch's page point between the fingers while they wander", () => {
    const fitted = fitView(page, seen);
    const from = { x: 500, y: 250 };
    const to = { x: 640, y: 300 };
    near(under(moveView(fitted, page, seen, from, to, 3), to), under(fitted, from));
  });

  it("beside the page holds the page's nearest edge, so zooming there does not push it away", () => {
    const fitted = fitView(page, seen);
    const left = onScreen(fitted, { x: 0, y: 0 }).x;
    const view = moveView(fitted, page, seen, { x: left - 60, y: 300 }, undefined, MAX_ZOOM);
    expect(onScreen(view, { x: 0, y: 0 }).x).toBeCloseTo(left, 6);
  });

  it("stops at 10% and at 1000%", () => {
    const fitted = fitView(page, seen);
    expect(moveView(fitted, page, seen, middle, middle, 500).zoom).toBe(MAX_ZOOM);
    expect(moveView(fitted, page, seen, middle, middle, 0.0001).zoom).toBe(MIN_ZOOM);
    expect([MIN_ZOOM, MAX_ZOOM]).toEqual([0.1, 10]);
    // Asked for more, the point under the cursor still stays where it is.
    for (const asked of [500, 0.0001]) {
      const at = { x: 700, y: 200 };
      near(under(moveView(fitted, page, seen, at, at, asked), at), under(fitted, at));
    }
    let wheel = fitted.zoom;
    for (let i = 0; i < 200; i++) wheel = moveView({ ...fitted, zoom: wheel }, page, seen, middle, middle, wheelZoom(wheel, { deltaY: -120, deltaMode: 0, ctrlKey: false })).zoom;
    expect(wheel).toBe(MAX_ZOOM);
    for (let i = 0; i < 200; i++) wheel = moveView({ ...fitted, zoom: wheel }, page, seen, middle, middle, wheelZoom(wheel, { deltaY: 3, deltaMode: 1, ctrlKey: false })).zoom;
    expect(wheel).toBe(MIN_ZOOM);
  });

  it("steps through round numbers, and nowhere at the limits", () => {
    expect(stepZoom(0.55, 1)).toBe(0.75);
    expect(stepZoom(0.55, -1)).toBe(0.5);
    expect(stepZoom(1, 1)).toBe(1.5);
    expect(stepZoom(1, -1)).toBe(0.75);
    expect(stepZoom(MAX_ZOOM, 1)).toBe(MAX_ZOOM);
    expect(stepZoom(MIN_ZOOM, -1)).toBe(MIN_ZOOM);
  });

  it("follows a trackpad's pinch exactly, and a turn of the wheel by a fixed share", () => {
    // Chrome sends 100 × ln(scale), with ctrlKey.
    expect(wheelZoom(2, { deltaY: -100 * Math.log(1.1), deltaMode: 0, ctrlKey: true })).toBeCloseTo(2.2, 6);
    const notch = { deltaY: 120, deltaMode: 0, ctrlKey: false };
    expect(wheelZoom(wheelZoom(1, notch), { ...notch, deltaY: -120 })).toBeCloseTo(1, 9);
    // Turned quickly, several notches arrive as one event.
    expect(wheelZoom(1, { ...notch, deltaY: 480 })).toBeCloseTo([1, 2, 3, 4].reduce((zoom) => wheelZoom(zoom, notch), 1), 9);
    // The wheel with Ctrl held is no pinch of 300%.
    expect(wheelZoom(1, { deltaY: -120, deltaMode: 0, ctrlKey: true })).toBeLessThan(1.5);
  });
});

describe("the fitted view", () => {
  it("is the whole page in the middle, and never enlarged", () => {
    const fitted = fitView(page, seen);
    expect(fitted.zoom).toBe(0.568);
    // In the middle to half a pixel, its corner on a whole one.
    expect(Math.abs(onScreen(fitted, { x: 800, y: 500 }).x - middle.x)).toBeLessThanOrEqual(0.5);
    near(pageCorner(fitted, seen), { x: 96, y: 16 });
    expect(fitView({ width: 300, height: 200 }, seen).zoom).toBe(1);
  });

  it("goes below 10% for a huge page, from where the zoom never goes further out", () => {
    const phone = { width: 360, height: 500, dpr: 3 };
    const fitted = fitView(huge, phone);
    expect(fitted.zoom).toBeCloseTo(328 / 8192, 9);
    const at = { x: 180, y: 250 };
    const out = wheelZoom(fitted.zoom, { deltaY: 120, deltaMode: 0, ctrlKey: false });
    expect(moveView(fitted, huge, phone, at, at, out).zoom).toBe(fitted.zoom);
    expect(stepZoom(fitted.zoom, -1)).toBe(fitted.zoom);
    // Moving it alone does not zoom it; zooming in starts at the limit.
    expect(moveView(fitted, huge, phone, at, { x: 200, y: 260 }).zoom).toBe(fitted.zoom);
    const further = wheelZoom(fitted.zoom, { deltaY: -120, deltaMode: 0, ctrlKey: false });
    expect(moveView(fitted, huge, phone, at, at, further).zoom).toBe(MIN_ZOOM);
  });
});

describe("moving", () => {
  it("brings every corner of the page into view at 1000%", () => {
    for (const size of [page, huge]) {
      const view = moveView(fitView(size, seen), size, seen, middle, middle, MAX_ZOOM);
      for (const corner of [{ x: 0, y: 0 }, { x: size.width, y: 0 }, { x: 0, y: size.height }, { x: size.width, y: size.height }]) {
        // Dragged until the corner lies in the middle of the window.
        const there = moveView(view, size, seen, onScreen(view, corner), middle);
        expect(there.zoom).toBe(MAX_ZOOM);
        near(onScreen(there, corner), middle);
      }
    }
  });

  it("never loses the page off screen, however far it is dragged", () => {
    for (const zoom of [MIN_ZOOM, 0.5, 1, 4, MAX_ZOOM]) {
      const view = moveView(fitView(page, seen), page, seen, middle, middle, zoom);
      for (const [x, y] of [[1e6, 1e6], [-1e6, 1e6], [1e6, -1e6], [-1e6, -1e6]]) {
        const far = moveView(view, page, seen, middle, { x: middle.x + x, y: middle.y + y });
        const from = onScreen(far, { x: 0, y: 0 });
        const to = onScreen(far, { x: page.width, y: page.height });
        expect(Math.min(to.x, seen.width) - Math.max(from.x, 0)).toBeGreaterThanOrEqual(KEEP_ON_SCREEN - 1e-6);
        expect(Math.min(to.y, seen.height) - Math.max(from.y, 0)).toBeGreaterThanOrEqual(KEEP_ON_SCREEN - 1e-6);
      }
    }
  });

  it("is made valid again on a page or in a window that became another size", () => {
    const view: View = { zoom: 4, x: 7000, y: 7000 };
    const small = { width: 200, height: 100 };
    const now = clampView(view, small, seen);
    expect(onScreen(now, { x: 200, y: 100 }).x).toBeCloseTo(KEEP_ON_SCREEN, 6);
    // A window folded to nothing asks for nothing impossible.
    expect(clampView(view, huge, { width: 0, height: 0, dpr: 1 })).toEqual(view);
    // A zoom nobody can have set is brought back to what can be seen.
    expect(clampView({ ...view, zoom: 1e-9 }, page, seen).zoom).toBe(MIN_ZOOM);
    expect(clampView({ ...view, zoom: 1e9 }, page, seen).zoom).toBe(MAX_ZOOM);
  });

  it("puts a page shown pixel by pixel on whole device pixels, and leaves every other zoom where it is", () => {
    for (const [zoom, dpr] of [[1, 1], [1, 2], [0.5, 2], [10, 1]]) {
      const view = { zoom, x: 800.3, y: 499.57 };
      const corner = pageCorner(view, { ...seen, dpr });
      expect(corner.x * dpr).toBeCloseTo(Math.round(corner.x * dpr), 9);
      expect(Math.abs(corner.x - onScreen(view, { x: 0, y: 0 }).x)).toBeLessThanOrEqual(0.5 / dpr + 1e-9);
    }
    const between = { zoom: 1.37, x: 800.3, y: 499.57 };
    near(pageCorner(between, seen), onScreen(between, { x: 0, y: 0 }));
  });
});

describe("the views this browser keeps", () => {
  let stored: Map<string, string>;
  beforeEach(() => {
    stored = new Map();
    vi.stubGlobal("window", { localStorage: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v) } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const view: View = { zoom: 4, x: 12.5, y: -3 };

  it("gives each canvas its own back, and forgets one that is fitted again", () => {
    keepView("a", view);
    keepView("constructor", { zoom: 1, x: 1, y: 2 });
    expect(readView("a")).toEqual(view);
    expect(readView("constructor")).toEqual({ zoom: 1, x: 1, y: 2 });
    expect(readView("b")).toBeNull();
    keepView("a", null);
    expect(readView("a")).toBeNull();
    expect(readView("constructor")).not.toBeNull();
  });

  it("keeps the last ones looked at, and no more than that", () => {
    for (let i = 0; i < MAX_KEPT_VIEWS + 5; i++) {
      keepView(`c${i}`, view);
      keepView("often", view);
    }
    expect(JSON.parse(stored.get(CLAWDLE_VIEWS_KEY)!)).toHaveLength(MAX_KEPT_VIEWS);
    expect(readView("often")).toEqual(view);
    expect(readView("c0")).toBeNull();
    expect(readView(`c${MAX_KEPT_VIEWS + 4}`)).toEqual(view);
  });

  it("is a fitted page where the storage is broken, and where there is none", () => {
    for (const bad of ["{", "null", "7", '{"a":[1,2,3]}', '[["a",null,1,2]]', '[["a",0,1,2]]', '[["a",-4,1,2]]', '[["a","4",1,2]]', '[["a",4,1]]', '[["a",1e999,1,2]]', "[null]"]) {
      stored.set(CLAWDLE_VIEWS_KEY, bad);
      expect(readView("a"), bad).toBeNull();
    }
    keepView("a", view);
    expect(readView("a")).toEqual(view);

    vi.stubGlobal("window", { get localStorage(): Storage { throw new Error("blocked"); } });
    expect(readView("a")).toBeNull();
    expect(() => keepView("a", view)).not.toThrow();
  });
});
