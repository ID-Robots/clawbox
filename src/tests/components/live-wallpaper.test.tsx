import { afterAll, afterEach, describe, expect, it } from "vitest";
import { act, render, screen } from "@/tests/helpers/test-utils";
import LiveWallpaper, { coveredByMaximized, liveWallpaperSrc } from "@/components/LiveWallpaper";
import { setDeskScreens, type DeskScreen } from "@/lib/desktop-screens";

/**
 * The live wallpaper (TASK-3678): one installed webapp in a frame in the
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

describe("liveWallpaperSrc", () => {
  it("asks the app for its screensaver mode", () => {
    expect(liveWallpaperSrc("/apps/solar-system/")).toBe("/apps/solar-system/?screensaver=1");
  });

  it("appends with & to a URL that already has a query", () => {
    expect(liveWallpaperSrc("/setup-api/webapps?app=weather")).toBe("/setup-api/webapps?app=weather&screensaver=1");
    expect(liveWallpaperSrc("/x/?")).toBe("/x/?screensaver=1");
  });

  it("keeps a fragment after the query", () => {
    expect(liveWallpaperSrc("/apps/a/#scene")).toBe("/apps/a/?screensaver=1#scene");
    expect(liveWallpaperSrc("/apps/a/?q=1#scene")).toBe("/apps/a/?q=1&screensaver=1#scene");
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
  it("draws nothing when no app is chosen (off)", () => {
    const { container } = render(<LiveWallpaper {...BASE} url={null} />);
    expect(container.innerHTML).toBe("");
    expect(frame()).toBeNull();
  });

  it("draws the app in a frame that takes no clicks and no focus, at the wallpaper's opacity", () => {
    render(<LiveWallpaper {...BASE} url="/apps/solar-system/" opacity={60} bgColor="#112233" />);
    const layer = screen.getByTestId("live-wallpaper");
    const iframe = frame()!;
    expect(iframe).not.toBeNull();
    expect(layer.contains(iframe)).toBe(true);
    expect(iframe.getAttribute("src")).toBe("/apps/solar-system/?screensaver=1");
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

  it("sandboxes an app that is not one of the box's own /apps/<id>/ servers", () => {
    const { rerender } = render(<LiveWallpaper {...BASE} url="/setup-api/webapps?app=weather" />);
    expect(frame()!.getAttribute("sandbox")).toBe("allow-scripts");
    // A proxied project keeps the owner's cookie, as in WebappFrame: the proxy sandboxes it.
    rerender(<LiveWallpaper {...BASE} url="/apps/solar-system/" />);
    expect(frame()!.hasAttribute("sandbox")).toBe(false);
  });

  it("removes the frame while a window covers the desktop and puts it back when uncovered", () => {
    const { rerender } = render(<LiveWallpaper {...BASE} url="/apps/solar-system/" />);
    const first = frame();
    expect(first).not.toBeNull();
    rerender(<LiveWallpaper {...BASE} url="/apps/solar-system/" covered />);
    expect(frame()).toBeNull();
    expect(screen.queryByTestId("live-wallpaper")).toBeNull();
    rerender(<LiveWallpaper {...BASE} url="/apps/solar-system/" covered={false} />);
    expect(frame()).not.toBeNull();
    // A NEW frame: the old one, and the app's render loop in it, are gone.
    expect(frame()).not.toBe(first);
  });

  it("removes the frame while the page is hidden and puts it back when it is shown", () => {
    render(<LiveWallpaper {...BASE} url="/apps/solar-system/" />);
    expect(frame()).not.toBeNull();
    setVisibility("hidden");
    expect(frame()).toBeNull();
    setVisibility("visible");
    expect(frame()).not.toBeNull();
  });

  it("does not draw at all when the page mounts hidden", () => {
    visibility = "hidden";
    render(<LiveWallpaper {...BASE} url="/apps/solar-system/" />);
    expect(frame()).toBeNull();
  });
});
