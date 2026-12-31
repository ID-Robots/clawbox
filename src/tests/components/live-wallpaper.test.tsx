import { afterAll, afterEach, describe, expect, it } from "vitest";
import { act, render, screen } from "@/tests/helpers/test-utils";
import fs from "fs";
import LiveWallpaper, { coveredByMaximized } from "@/components/LiveWallpaper";
import { LIVE_WALLPAPERS, liveWallpaperUrl } from "@/lib/live-wallpapers";
import { setDeskScreens, type DeskScreen } from "@/lib/desktop-screens";

/**
 * The live wallpaper (TASK-3678, TASK-4163): one small page in a frame in the
 * wallpaper layer. It must never take a click or the focus, and on a Jetson it
 * must not cost the graphics chip while nobody can see it — so the frame is
 * REMOVED while the page is hidden or a window covers the desktop.
 */

let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });

function setVisibility(next: DocumentVisibilityState) {
  visibility = next;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function frame(): HTMLIFrameElement | null {
  return document.querySelector("iframe");
}

const BASE = { covered: false, opacity: 100, bgColor: "#000000", title: "Live wallpaper" };

afterEach(() => {
  visibility = "visible";
});

afterAll(() => {
  // Back to jsdom's own getter on Document.prototype.
  delete (document as { visibilityState?: unknown }).visibilityState;
});

describe("what a stored choice names", () => {
  it("one that ships with ClawBox, or one of the owner's own", () => {
    expect(liveWallpaperUrl("live:aurora")).toBe("/live-wallpapers/aurora.html");
    expect(liveWallpaperUrl("own:mjx3k2ab12cd34")).toBe("/setup-api/live-wallpapers?id=mjx3k2ab12cd34");
  });

  it("nothing for Off, for an installed app, and for anything else", () => {
    for (const stored of [null, "", "solar-system", "aurora", "telegram", "live:telegram", "live:../x", "own:", "own:../x", "own:a&b=1"]) expect(liveWallpaperUrl(stored)).toBeNull();
  });

  it("ten pages with a small still picture each, which reach for nothing and keep to 30 frames", () => {
    expect(LIVE_WALLPAPERS).toHaveLength(10);
    for (const id of LIVE_WALLPAPERS) {
      const page = fs.readFileSync(`public/live-wallpapers/${id}.html`, "utf8");
      expect(page, id).not.toMatch(/https?:|src=|href=|fetch|import|XMLHttpRequest|WebSocket|fillText|localStorage/);
      expect(page, id).toContain("1000 / 30");
      expect(page, id).toContain("prefers-reduced-motion");
      expect(fs.statSync(`public/live-wallpapers/${id}.webp`).size, id).toBeLessThan(20_000);
    }
  });
});

describe("coveredByMaximized", () => {
  const LEFT: DeskScreen = { id: "left", label: "Left", main: true, x: 0, y: 0, width: 1920, height: 1080 };
  const RIGHT: DeskScreen = { id: "right", label: "Right", main: false, x: 1920, y: 0, width: 1920, height: 1080 };
  const on = (x: number, extra: Record<string, unknown> = {}) => ({ minimized: false, maximized: true, x, y: 40, width: 800, height: 600, ...extra });

  afterEach(() => setDeskScreens(null));

  it("on one screen: any maximized window that is not minimized covers it", () => {
    expect(coveredByMaximized([], null)).toBe(false);
    expect(coveredByMaximized([{ minimized: false }], null)).toBe(false);
    expect(coveredByMaximized([on(100)], null)).toBe(true);
    expect(coveredByMaximized([on(100, { minimized: true })], null)).toBe(false);
  });

  it("over a row of monitors: covered only once every monitor has a maximized window", () => {
    setDeskScreens([LEFT, RIGHT]);
    expect(coveredByMaximized([on(100)], [LEFT, RIGHT])).toBe(false);
    expect(coveredByMaximized([on(100), on(2100)], [LEFT, RIGHT])).toBe(true);
    expect(coveredByMaximized([on(100), on(2100, { minimized: true })], [LEFT, RIGHT])).toBe(false);
    // A window whose place is not known yet counts as covering it all.
    expect(coveredByMaximized([{ minimized: false, maximized: true }], [LEFT, RIGHT])).toBe(true);
  });
});

describe("LiveWallpaper", () => {
  it("draws nothing when none is chosen (off)", () => {
    const { container } = render(<LiveWallpaper {...BASE} url={null} />);
    expect(container.innerHTML).toBe("");
    expect(frame()).toBeNull();
  });

  it("draws the page in a frame that takes no clicks and no focus, at the wallpaper's opacity", () => {
    render(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" opacity={60} bgColor="#112233" />);
    const layer = screen.getByTestId("live-wallpaper");
    const iframe = frame()!;
    expect(iframe).not.toBeNull();
    expect(layer.contains(iframe)).toBe(true);
    expect(iframe.getAttribute("src")).toBe("/live-wallpapers/aurora.html");
    expect(iframe.style.pointerEvents).toBe("none");
    expect(layer.className).toContain("pointer-events-none");
    expect(iframe.getAttribute("tabindex")).toBe("-1");
    expect(iframe.hasAttribute("inert")).toBe(true);
    expect(iframe.style.opacity).toBe("0.6");
    expect(layer.style.backgroundColor).toBe("rgb(17, 34, 51)");
    // Covers the whole desktop element, under the icons (z-0, like the picture layers).
    expect(layer.className).toContain("absolute");
    expect(layer.className).toContain("inset-0");
    expect(layer.className).toContain("z-0");
  });

  it("gives every page an opaque origin: scripts and nothing else", () => {
    const { rerender } = render(<LiveWallpaper {...BASE} url="/setup-api/live-wallpapers?id=abc" />);
    expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
    rerender(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" />);
    expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
  });

  it("removes the frame while a window covers the desktop and puts it back when uncovered", () => {
    const { rerender } = render(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" />);
    const first = frame();
    expect(first).not.toBeNull();
    rerender(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" covered />);
    expect(frame()).toBeNull();
    expect(screen.queryByTestId("live-wallpaper")).toBeNull();
    rerender(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" covered={false} />);
    expect(frame()).not.toBeNull();
    // A NEW frame: the old one, and the page's render loop in it, are gone.
    expect(frame()).not.toBe(first);
  });

  it("removes the frame while the page is hidden and puts it back when it is shown", () => {
    render(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" />);
    expect(frame()).not.toBeNull();
    setVisibility("hidden");
    expect(frame()).toBeNull();
    setVisibility("visible");
    expect(frame()).not.toBeNull();
  });

  it("does not draw at all when the page mounts hidden", () => {
    visibility = "hidden";
    render(<LiveWallpaper {...BASE} url="/live-wallpapers/aurora.html" />);
    expect(frame()).toBeNull();
  });
});
