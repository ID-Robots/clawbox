import fs from "fs";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIVE_WALLPAPERS } from "@/lib/live-wallpapers";

/**
 * The ten pages in public/live-wallpapers as they ship, run against a stand-in
 * browser. Seen on a real box: a frame's script can start before the frame has
 * a size, with no `resize` when it gets one; the page then stretched one pixel
 * over the whole desktop. And a browser that loses its graphics empties every
 * canvas, so the layers a page painted once have to be painted again.
 */
function openPage(id: string) {
  const html = fs.readFileSync(path.join(process.cwd(), "public/live-wallpapers", `${id}.html`), "utf8");
  const script = /<script>([\s\S]*)<\/script>/.exec(html)![1];
  let frames: ((now: number) => void)[] = [];
  let made = 0;
  const context = (): unknown => new Proxy({}, {
    get: (_, name) => name === "createImageData"
      ? (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) })
      : () => context(),
    set: () => true,
  });
  const canvas = () => ({ width: 300, height: 150, getContext: context, oncontextrestored: null as null | (() => void) });
  const shown = canvas();
  const globals = {
    document: { getElementById: () => shown, createElement: () => { made++; return canvas(); } },
    matchMedia: () => ({ matches: false, addEventListener: () => {} }),
    addEventListener: () => {},
    devicePixelRatio: 1,
    requestAnimationFrame: (run: (now: number) => void) => frames.push(run),
    cancelAnimationFrame: () => { frames = []; },
    onresize: null,
    innerWidth: 0,
    innerHeight: 0,
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  new Function(script)();
  return {
    shown,
    sized: () => { vi.stubGlobal("innerWidth", 1440); vi.stubGlobal("innerHeight", 900); },
    made: () => made,
    frame: (now: number) => { const due = frames; frames = []; for (const run of due) run(now); return due.length; },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe.each(LIVE_WALLPAPERS)("the live wallpaper page %s", (id) => {
  it("waits for its frame to have a size, then fills it", () => {
    const page = openPage(id);
    page.frame(16);
    page.sized();
    page.frame(33);
    expect([page.shown.width, page.shown.height]).toEqual([1440, 900]);
  });

  it("paints its layers anew once the browser has its graphics back, and keeps one loop", () => {
    const page = openPage(id);
    page.sized();
    page.frame(16);
    const layers = page.made();
    expect(layers).toBeGreaterThan(0);
    page.shown.oncontextrestored?.();
    expect(page.made()).toBe(2 * layers);
    expect(page.frame(1000)).toBe(1);
  });
});
