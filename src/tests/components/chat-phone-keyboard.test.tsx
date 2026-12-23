/**
 * The full-screen phone chat and the keyboard (src/lib/use-visible-area.ts):
 * the keyboard covers the page instead of shrinking it, so the chat has to
 * take the part that is left by itself.
 */
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { useVisibleArea, visibleArea } from "@/lib/use-visible-area";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const PAGE = 844;
class FakeView extends EventTarget { height = PAGE; offsetTop = 0; scale = 1; }
let view: FakeView;
let page = PAGE;
let frames: FrameRequestCallback[] = [];

/** The browser moved the viewport, `events` times before the next frame. */
function to(next: Partial<Pick<FakeView, "height" | "offsetTop" | "scale">>, events = 1) {
  Object.assign(view, next);
  for (let i = 0; i < events; i++) view.dispatchEvent(new Event(i % 2 ? "scroll" : "resize"));
}
const paint = () => act(() => { for (const frame of frames.splice(0)) frame(0); });

beforeEach(() => {
  view = new FakeView();
  page = PAGE;
  frames = [];
  vi.stubGlobal("visualViewport", view);
  vi.spyOn(document.documentElement, "clientHeight", "get").mockImplementation(() => page);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("visibleArea", () => {
  const at = (more: object, height = PAGE, last = 0) => visibleArea({ offsetTop: 0, height: PAGE, scale: 1, ...more }, height, last);

  it("is nothing special while the whole page is seen, whoever shrank it", () => {
    expect(at({})).toBeNull();
    // An address bar that hid, and a browser that resized the page itself.
    expect(at({ height: 900 })).toBeNull();
    expect(at({ height: 508 }, 508)).toBeNull();
    // iOS leaves an offset behind when its keyboard goes.
    expect(at({ offsetTop: 24 })).toBeNull();
  });

  it("is what the keyboard leaves, wherever the browser panned to", () => {
    expect(at({ height: 508 })).toEqual({ top: 0, bottom: 508 });
    expect(at({ height: 508, offsetTop: 300 })).toEqual({ top: 300, bottom: 808 });
  });

  it("does not follow a pinch, but keeps clear of the keyboard under one", () => {
    expect(at({ height: PAGE / 2, scale: 2, offsetTop: 200 })).toBeNull();
    expect(at({ height: 254, scale: 2, offsetTop: 400 }, PAGE, 30)).toEqual({ top: 30, bottom: 538 });
  });
});

describe("useVisibleArea", () => {
  let renders = 0;
  function Surface({ on = true }: { on?: boolean }) {
    const ref = useRef<HTMLDivElement>(null);
    useVisibleArea(ref, on);
    renders++;
    return <div ref={ref} data-testid="surface"><div data-testid="bar">x</div><div data-testid="list" style={{ overflowY: "auto" }}><p data-testid="line">y</p></div></div>;
  }
  const props = () => ["--view-top", "--view-bottom", "--view-safe-bottom"].map((name) => screen.getByTestId("surface").style.getPropertyValue(name));
  const drag = (testId: string) => {
    const el = screen.getByTestId(testId);
    fireEvent.touchStart(el, { touches: [{ clientX: 100, clientY: 400 }] });
    return !fireEvent.touchMove(el, { touches: [{ clientX: 102, clientY: 340 }] });
  };
  beforeEach(() => {
    renders = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  });

  it("writes the visible part once a frame, without a render, and takes it back", () => {
    render(<Surface />);
    const write = vi.spyOn(CSSStyleDeclaration.prototype, "setProperty");
    to({ height: 700, offsetTop: 10 }, 5);
    to({ height: 508, offsetTop: 40 }, 5);
    expect(frames).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();
    paint();
    expect(props()).toEqual(["40px", "548px", "0px"]);
    to({ height: PAGE, offsetTop: 0 });
    paint();
    expect(props()).toEqual(["", "", ""]);
    expect(renders).toBe(1);
  });

  it("sends the page back to its top when the keyboard leaves it panned", () => {
    const scrollTo = vi.fn();
    vi.stubGlobal("scrollTo", scrollTo);
    render(<Surface />);
    to({ height: 508, offsetTop: 200 });
    paint();
    to({ height: PAGE, offsetTop: 24 });
    paint();
    expect(scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "instant" });
  });

  it("holds the page still under a finger while the keyboard is up, and only then", () => {
    render(<Surface />);
    expect(drag("bar")).toBe(false);
    to({ height: 508 });
    paint();
    expect(drag("bar")).toBe(true);
    // A list that fits scrolls nothing, so it would drag the page too.
    expect(drag("line")).toBe(true);
    Object.defineProperty(screen.getByTestId("list"), "scrollHeight", { value: 900 });
    expect(drag("line")).toBe(false);
    to({ height: PAGE });
    paint();
    expect(drag("bar")).toBe(false);
  });

  it("lets go of everything when it is turned off", () => {
    const { rerender } = render(<Surface />);
    to({ height: 508 });
    paint();
    rerender(<Surface on={false} />);
    expect(props()).toEqual(["", "", ""]);
    expect(drag("bar")).toBe(false);
    to({ height: 400 });
    expect(frames).toEqual([]);
  });
});

describe("the phone chat", () => {
  beforeEach(() => {
    resetHarnessCache();
    window.localStorage.clear();
    vi.stubGlobal("WebSocket", class { close() {} send() {} addEventListener() {} removeEventListener() {} });
    vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
      const url = String(input);
      const said = url.includes("/harness/active") ? { active: "hermes", edition: "hermes" }
        : url.includes("/hermes/models") ? { provider: "openrouter", current: "", reasoning: "medium", providers: [], models: [] }
          : url.includes("/chat/model") ? { options: [], activeOptionId: "" } : {};
      return { ok: true, json: async () => said };
    }));
  });
  afterEach(() => resetHarnessCache());

  it("stands on the visible part, and only on a phone", async () => {
    const { rerender } = render(<ChatPopup isOpen onClose={() => {}} mobile />);
    const popup = await screen.findByTestId("chat-popup");
    to({ height: 508, offsetTop: 40 });
    await vi.waitFor(() => expect(popup.style.getPropertyValue("--view-bottom")).toBe("548px"));
    expect(popup.style.top).toContain("--view-top");
    expect(popup.style.height).toContain("--view-bottom");
    expect(popup.style.paddingBottom).toContain("--view-safe-bottom");
    // The strip under it, for a keyboard on its way down.
    expect(popup.style.boxShadow).toContain("--view-below");
    expect(popup.style.getPropertyValue("--view-below")).toContain("0 508px 0 0 var(--chat-ground)");
    rerender(<ChatPopup isOpen onClose={() => {}} />);
    expect(screen.getByTestId("chat-popup").style.getPropertyValue("--view-bottom")).toBe("");
    expect(screen.getByTestId("chat-popup").style.top).not.toContain("--view-top");
  });

  it("keeps the keyboard open under a press on Send", async () => {
    const { rerender } = render(<ChatPopup isOpen onClose={() => {}} mobile />);
    const kept = async () => {
      fireEvent.change((await screen.findByTestId("chat-popup")).querySelector("textarea")!, { target: { value: "hello" } });
      return !fireEvent.mouseDown(screen.getByTestId("chat-send"));
    };
    expect(await kept()).toBe(true);
    rerender(<ChatPopup isOpen onClose={() => {}} />);
    expect(await kept()).toBe(false);
  });
});
