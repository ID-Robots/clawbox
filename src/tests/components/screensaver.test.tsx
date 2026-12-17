import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render } from "@/tests/helpers/test-utils";
import Screensaver, { screensaverMinutes } from "@/components/Screensaver";

/**
 * The desktop's screensaver (TASK-3677): the idle count, what wakes it, and
 * that Off arms nothing at all.
 */

const MINUTE = 60_000;

function frame(): HTMLIFrameElement | null {
  return document.querySelector<HTMLIFrameElement>("[data-testid='screensaver'] iframe");
}

function idle(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

/** A real pointer move: a new position each time, as a moving mouse sends. */
let pointerAt = 0;
function movePointer(target: EventTarget = window) {
  pointerAt += 10;
  act(() => {
    target.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, screenX: pointerAt, screenY: pointerAt, movementX: 10, movementY: 10 }));
  });
}

function press(type: "keydown" | "pointerdown" | "wheel" | "touchstart", target: EventTarget = document.body) {
  const event = type === "keydown"
    ? new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "a" })
    : type === "pointerdown"
      ? new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
      : new Event(type, { bubbles: true, cancelable: true });
  act(() => { target.dispatchEvent(event); });
  return event;
}

function mount(props: Partial<{ appId: string | null; url: string | null; minutes: number }> = {}) {
  return render(
    <Screensaver appId="solar-system" url="/apps/solar-system/" name="Solar System" minutes={1} {...props} />,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
});

afterEach(() => {
  vi.useRealTimers();
  delete (document as { visibilityState?: unknown }).visibilityState;
  delete (document as { fullscreenElement?: unknown }).fullscreenElement;
});

describe("Screensaver", () => {
  it("shows the chosen app full-viewport, above everything, once the idle minutes have passed", () => {
    mount({ minutes: 2 });
    idle(2 * MINUTE - 1);
    expect(frame()).toBeNull();
    idle(1);
    const shown = frame();
    expect(shown?.getAttribute("src")).toBe(`${window.location.origin}/apps/solar-system/`);
    expect(shown?.title).toBe("Solar System");
    const overlay = document.querySelector<HTMLElement>("[data-testid='screensaver']")!;
    expect(overlay.className).toContain("fixed inset-0");
    expect(overlay.style.zIndex).toBe("2147483647");
  });

  it.each(["keydown", "pointerdown", "wheel", "touchstart"] as const)("restarts the idle count on %s", (type) => {
    mount();
    idle(50_000);
    press(type);
    idle(50_000);
    expect(frame()).toBeNull();
    idle(10_000);
    expect(frame()).not.toBeNull();
  });

  it("restarts the idle count on a pointer move", () => {
    mount();
    idle(50_000);
    movePointer();
    idle(50_000);
    expect(frame()).toBeNull();
    idle(10_000);
    expect(frame()).not.toBeNull();
  });

  it("counts again instead of opening while an app's frame has focus", () => {
    const appFrame = document.createElement("iframe");
    document.body.appendChild(appFrame);
    appFrame.focus();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    mount();
    idle(MINUTE);
    expect(document.activeElement).toBe(appFrame);
    expect(frame()).toBeNull();

    // Focus back on the desktop: the next idle minute opens it.
    appFrame.blur();
    appFrame.remove();
    idle(MINUTE);
    expect(frame()).not.toBeNull();
    hasFocus.mockRestore();
  });

  it("removes the frame on the first input and keeps that input from the desktop", () => {
    const desktopKeys = vi.fn();
    document.addEventListener("keydown", desktopKeys);
    mount();
    idle(MINUTE);
    expect(frame()).not.toBeNull();

    const key = press("keydown");
    expect(frame()).toBeNull();
    expect(document.querySelector("[data-testid='screensaver']")).toBeNull();
    expect(desktopKeys).not.toHaveBeenCalled();
    expect(key.defaultPrevented).toBe(true);
    document.removeEventListener("keydown", desktopKeys);

    // And it counts again from there.
    idle(MINUTE);
    expect(frame()).not.toBeNull();
  });

  it("closes on a pointer move and on a press, and the press does not click the desktop", () => {
    const button = document.createElement("button");
    const clicked = vi.fn();
    button.addEventListener("click", clicked);
    document.body.appendChild(button);
    mount();

    idle(MINUTE);
    movePointer();
    expect(frame()).toBeNull();

    idle(MINUTE);
    expect(frame()).not.toBeNull();
    press("pointerdown", button);
    expect(frame()).toBeNull();
    // Held for a while before it is let go: its click is still that press's.
    idle(3_000);
    act(() => { button.dispatchEvent(new PointerEvent("pointerup", { bubbles: true })); });
    act(() => { button.click(); });
    expect(clicked).not.toHaveBeenCalled();

    // Only that press: the next click is the owner's again.
    act(() => { button.click(); });
    expect(clicked).toHaveBeenCalledTimes(1);
    button.remove();
  });

  it("keeps a right-click that woke it from opening the desktop's menu, then lets the next one through", () => {
    const menu = vi.fn();
    document.addEventListener("contextmenu", menu);
    mount();
    idle(MINUTE);
    press("pointerdown");
    act(() => { document.body.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    act(() => { window.dispatchEvent(new PointerEvent("pointerup")); });
    expect(menu).not.toHaveBeenCalled();
    idle(1_000);
    act(() => { document.body.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    expect(menu).toHaveBeenCalledTimes(1);
    document.removeEventListener("contextmenu", menu);
  });

  it("is not woken by a pointer move that did not move", () => {
    mount();
    movePointer();
    const stillAt = pointerAt;
    idle(MINUTE);
    act(() => { window.dispatchEvent(new PointerEvent("pointermove", { screenX: stillAt, screenY: stillAt })); });
    expect(frame()).not.toBeNull();
  });

  it("is not woken by a still pointer's first move either", () => {
    mount();
    idle(MINUTE);
    act(() => { window.dispatchEvent(new PointerEvent("pointermove", { screenX: 400, screenY: 300, movementX: 0, movementY: 0 })); });
    expect(frame()).not.toBeNull();
    act(() => { window.dispatchEvent(new PointerEvent("pointermove", { screenX: 404, screenY: 300, movementX: 4, movementY: 0 })); });
    expect(frame()).toBeNull();
  });

  it("puts focus back where it was", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    mount();
    idle(MINUTE);
    expect(document.activeElement).toBe(document.querySelector("[data-testid='screensaver']"));
    press("keydown");
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("does not start while an app or a video is fullscreen, and counts again from its end", () => {
    const video = document.createElement("video");
    Object.defineProperty(document, "fullscreenElement", { value: video, configurable: true });
    mount({ minutes: 2 });
    idle(5 * MINUTE + 30_000);
    expect(frame()).toBeNull();
    Object.defineProperty(document, "fullscreenElement", { value: null, configurable: true });
    act(() => { document.dispatchEvent(new Event("fullscreenchange")); });
    idle(2 * MINUTE - 1);
    expect(frame()).toBeNull();
    idle(1);
    expect(frame()).not.toBeNull();
  });

  it("still starts while the desktop page itself is fullscreen", () => {
    Object.defineProperty(document, "fullscreenElement", { value: document.documentElement, configurable: true });
    mount();
    idle(MINUTE);
    expect(frame()).not.toBeNull();
  });

  it("does not start while the page is hidden, and counts again once it is back", () => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    mount({ minutes: 2 });
    idle(5 * MINUTE + 30_000);
    expect(frame()).toBeNull();
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    idle(2 * MINUTE - 1);
    expect(frame()).toBeNull();
    idle(1);
    expect(frame()).not.toBeNull();
  });

  it("puts focus back when a changed setting closes it", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    const { rerender } = mount();
    idle(MINUTE);
    expect(frame()).not.toBeNull();
    rerender(<Screensaver appId={null} url={null} name="" minutes={1} />);
    expect(frame()).toBeNull();
    expect(document.activeElement).toBe(input);
    input.remove();
  });

  it("Off arms nothing and shows nothing", () => {
    const added = vi.spyOn(window, "addEventListener");
    const { container } = mount({ appId: null, url: null });
    expect(vi.getTimerCount()).toBe(0);
    expect(added.mock.calls.some(([type]) => type === "pointermove" || type === "keydown")).toBe(false);
    idle(200 * MINUTE);
    expect(container.innerHTML).toBe("");
    expect(frame()).toBeNull();
  });

  it("stops listening when the desktop goes away", () => {
    const removed = vi.spyOn(window, "removeEventListener");
    const { unmount } = mount();
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    for (const type of ["pointermove", "pointerdown", "keydown", "wheel", "touchstart"]) {
      expect(removed.mock.calls.some(([t]) => t === type)).toBe(true);
    }
  });
});

describe("screensaverMinutes", () => {
  it("reads a stored value as whole minutes from 1 to 120, and 10 for anything else", () => {
    expect(screensaverMinutes(5)).toBe(5);
    expect(screensaverMinutes("30")).toBe(30);
    expect(screensaverMinutes(0)).toBe(1);
    expect(screensaverMinutes(500)).toBe(120);
    expect(screensaverMinutes(2.4)).toBe(2);
    expect(screensaverMinutes(undefined)).toBe(10);
    expect(screensaverMinutes("")).toBe(10);
    expect(screensaverMinutes("soon")).toBe(10);
  });
});
