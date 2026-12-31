import fs from "fs";
import path from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LIVE_WALLPAPERS } from "@/lib/live-wallpapers";
import { ownLiveWallpaperPage } from "@/lib/own-live-wallpaper-page";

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
  const context = (): unknown => {
    const kept: number[] = [];
    let alpha = 1;
    return new Proxy({}, {
      get: (_, name) => {
        if (name === "createImageData") return (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) });
        if (name === "globalAlpha") return alpha;
        if (name === "save") return () => { kept.push(alpha); };
        if (name === "restore") return () => { alpha = kept.pop() ?? alpha; };
        return () => context();
      },
      set: (_, name, value) => { if (name === "globalAlpha") alpha = value; return true; },
    });
  };
  const canvas = () => { const one = context() as { globalAlpha: number }; return { width: 300, height: 150, getContext: () => one, oncontextrestored: null as null | (() => void) }; };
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

  it("leaves no transparency behind, which would let the last frame shine through the next", () => {
    const page = openPage(id);
    page.sized();
    page.frame(16);
    expect(page.shown.getContext().globalAlpha).toBe(1);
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

/** The page around a drawing the AI wrote; its worker runs here, on a canvas that only keeps its size. */
function openOwnPage(reduced: boolean) {
  const drawn: string[] = [];
  const drawing = "function setup(w, h) { note('setup ' + w + 'x' + h); } function draw(ctx, w, h, t) { note('draw'); }";
  const script = /<script>([\s\S]*)<\/script>/.exec(ownLiveWallpaperPage(drawing))![1];
  let frames: ((now: number) => void)[] = [];
  let later: (() => void)[] = [];
  const said: unknown[] = [];
  const flat = { drawImage: () => {}, getImageData: () => ({ data: new Uint8ClampedArray(320 * 200 * 4) }) };
  const offscreen = { width: 0, height: 0, getContext: () => ({ reset: () => {} }), oncontextrestored: null as null | (() => void) };
  class FakeWorker {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    inside: { onmessage?: (event: { data: unknown }) => void; postMessage: (data: unknown) => void } = { postMessage: (data) => this.onmessage?.({ data }) };
    constructor(code: string) { new Function("self", "note", code)(this.inside, (word: string) => drawn.push(word)); }
    postMessage(data: unknown) { this.inside.onmessage?.({ data }); }
    terminate() { drawn.push("ended"); }
  }
  const globals = {
    document: { querySelector: () => ({ transferControlToOffscreen: () => offscreen }), createElement: () => ({ getContext: () => flat }), hidden: false },
    parent: { postMessage: (word: unknown) => said.push(word) },
    matchMedia: () => ({ matches: reduced }),
    Worker: FakeWorker,
    Blob: class { constructor(readonly parts: string[]) {} },
    URL: { createObjectURL: (blob: { parts: string[] }) => blob.parts.join("") },
    requestAnimationFrame: (run: (now: number) => void) => frames.push(run),
    setTimeout: (run: () => void) => later.push(run),
    devicePixelRatio: 1,
    innerWidth: 0,
    innerHeight: 0,
  };
  for (const [name, value] of Object.entries(globals)) vi.stubGlobal(name, value);
  new Function(script)();
  return {
    drawn, offscreen, said,
    looks: () => { for (let i = 0; i < 30; i++) { const due = later; later = []; for (const run of due) run(); } },
    sized: () => { vi.stubGlobal("innerWidth", 1440); vi.stubGlobal("innerHeight", 900); },
    frame: (now: number) => { const due = frames; frames = []; for (const run of due) run(now); },
  };
}

describe("the page of a wallpaper the AI wrote", () => {
  it("sets the drawing up only once its frame has a size", () => {
    const page = openOwnPage(false);
    page.frame(16);
    expect(page.drawn).toEqual([]);
    page.sized();
    page.frame(1000);
    expect(page.drawn).toEqual(["setup 1440x900", "draw"]);
  });

  it("paints its one still frame anew once the browser has its graphics back", () => {
    const page = openOwnPage(true);
    page.sized();
    page.frame(1000);
    page.frame(2000);
    expect(page.drawn).toEqual(["setup 1440x900", "draw"]);
    page.offscreen.oncontextrestored?.();
    page.frame(3000);
    expect(page.drawn).toEqual(["setup 1440x900", "draw", "setup 1440x900", "draw"]);
  });

  it("one too dark to tell is refused by the preview, but goes on moving where it is kept", () => {
    const page = openOwnPage(false);
    page.sized();
    page.frame(1000);
    page.looks();
    expect(page.said).toEqual([{ clawboxWallpaper: { failed: true } }]);
    // The page rests by the real clock after each painting.
    page.frame(performance.now() + 2000);
    expect(page.drawn).toEqual(["setup 1440x900", "draw", "draw"]);
  });
});
