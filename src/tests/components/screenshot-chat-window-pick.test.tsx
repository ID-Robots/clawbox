/**
 * The Screenshot app's region selection picks a WINDOW with a click (rather
 * than a drag): the one under the pointer, outlined while the pointer is over
 * it. A chat window is such a window too (TASK-3648) — the chat itself and
 * every chat tab open in a window of its own — exactly like an app window.
 *
 * The capture (src/components/screenshot/capture.ts) is replaced by a promise
 * that never settles: what is pinned is the region the overlay asks for.
 * jsdom has no layout, so `elementsFromPoint` and the windows' boxes are
 * stubbed with what a browser would answer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ScreenshotOverlay from "@/components/ScreenshotOverlay";
import { requestCapture, takeImage } from "@/lib/screenshot/session";

const captureScreen = vi.fn();

vi.mock("@/components/screenshot/capture", () => ({
  captureScreen: (...args: unknown[]) => captureScreen(...args),
  currentCaptureScale: () => 1,
}));

vi.mock("@/lib/i18n", async () => {
  const { screenshotEn } = await import("@/lib/screenshot-translations");
  return {
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        let text = screenshotEn[key] ?? key;
        for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value));
        return text;
      },
    }),
  };
});

const MAIN_CHAT = { left: 1000, top: 120, width: 520, height: 640 };
const TAB_WINDOW = { left: 300, top: 160, width: 480, height: 600 };
const APP_WINDOW = { left: 40, top: 40, width: 200, height: 200 };

const originalElementsFromPoint = Object.getOwnPropertyDescriptor(document, "elementsFromPoint");

function boxed(el: HTMLElement, box: { left: number; top: number; width: number; height: number }) {
  el.getBoundingClientRect = () => ({ ...box, x: box.left, y: box.top, right: box.left + box.width, bottom: box.top + box.height, toJSON: () => box }) as DOMRect;
}

/** The desktop under the overlay: an app window and two chat windows, each with something inside. */
function renderDesktop() {
  const view = render(
    <>
      <div data-window-id="files-1" data-testid="app-window"><span data-testid="app-body">files</span></div>
      <div data-testid="chat-popup" data-chat-window=""><textarea data-testid="main-composer" /></div>
      <div data-testid="chat-popup" data-chat-window=""><textarea data-testid="tab-composer" /></div>
      <ScreenshotOverlay />
    </>,
  );
  const [main, tab] = screen.getAllByTestId("chat-popup");
  boxed(main, MAIN_CHAT);
  boxed(tab, TAB_WINDOW);
  boxed(screen.getByTestId("app-window"), APP_WINDOW);
  // What a browser answers: the overlay on top, then whatever the point is over.
  const inside = (box: typeof MAIN_CHAT, x: number, y: number) =>
    x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height;
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value: (x: number, y: number) => {
      const overlay = screen.queryByTestId("screenshot-region-overlay");
      const under = inside(MAIN_CHAT, x, y) ? screen.getByTestId("main-composer")
        : inside(TAB_WINDOW, x, y) ? screen.getByTestId("tab-composer")
        : inside(APP_WINDOW, x, y) ? screen.getByTestId("app-body")
        : document.body;
      return [...(overlay ? [overlay] : []), under, document.body, document.documentElement];
    },
  });
  return view;
}

function startRegion() {
  act(() => requestCapture({ mode: "region", delay: 0, engine: "dom", hide: null }));
}

/** A click on the selector at (x, y): a press and a release with no drag between. */
function clickAt(x: number, y: number) {
  const overlay = screen.getByTestId("screenshot-region-overlay");
  fireEvent.pointerDown(overlay, { button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: y });
  fireEvent.pointerUp(overlay, { button: 0, pointerId: 1, pointerType: "mouse", clientX: x, clientY: y });
}

const regionOf = (box: typeof MAIN_CHAT) => ({ x: box.left, y: box.top, width: box.width, height: box.height });

beforeEach(() => {
  captureScreen.mockReset();
  captureScreen.mockImplementation(() => new Promise(() => {}));
  Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 1000, configurable: true });
  Object.defineProperty(Element.prototype, "setPointerCapture", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  takeImage();
  delete (Element.prototype as Partial<Element>).setPointerCapture;
  if (originalElementsFromPoint) Object.defineProperty(document, "elementsFromPoint", originalElementsFromPoint);
  else delete (document as Partial<Document>).elementsFromPoint;
});

describe("picking a chat window in the Screenshot app's region selection", () => {
  it("a click on the chat takes the chat window, exactly as a click on an app window takes that window", async () => {
    renderDesktop();
    startRegion();
    clickAt(1200, 400);
    await waitFor(() => expect(captureScreen).toHaveBeenCalledTimes(1));
    expect(captureScreen.mock.calls[0][0]).toMatchObject({ region: regionOf(MAIN_CHAT) });
  });

  it("every chat window on screen is a target of its own: a chat tab in its own window too", async () => {
    renderDesktop();
    startRegion();
    clickAt(500, 300);
    await waitFor(() => expect(captureScreen).toHaveBeenCalledTimes(1));
    expect(captureScreen.mock.calls[0][0]).toMatchObject({ region: regionOf(TAB_WINDOW) });
  });

  it("outlines the chat window the pointer is over before it is picked", () => {
    renderDesktop();
    startRegion();
    const overlay = screen.getByTestId("screenshot-region-overlay");
    fireEvent.pointerMove(overlay, { pointerId: 1, pointerType: "mouse", clientX: 500, clientY: 300 });
    const frame = [...overlay.querySelectorAll<HTMLElement>("div")].find((el) => el.style.left === `${TAB_WINDOW.left}px` && el.style.top === `${TAB_WINDOW.top}px`);
    expect(frame?.style.width).toBe(`${TAB_WINDOW.width}px`);
    expect(frame?.style.height).toBe(`${TAB_WINDOW.height}px`);
  });

  it("still takes an app window, and nothing at all where there is no window", async () => {
    renderDesktop();
    startRegion();
    clickAt(1580, 980);
    expect(captureScreen).not.toHaveBeenCalled();
    clickAt(100, 100);
    await waitFor(() => expect(captureScreen).toHaveBeenCalledTimes(1));
    expect(captureScreen.mock.calls[0][0]).toMatchObject({ region: regionOf(APP_WINDOW) });
  });
});
