import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChromeWindow from "@/components/ChromeWindow";
import { setDeskScreens } from "@/lib/desktop-screens";
import * as kv from "@/lib/client-kv";
import { DESKTOP_GAP } from "@/lib/window-snap";

vi.mock("@/lib/i18n", () => ({
  useT: () => ({ locale: "en", t: (key: string) => key }),
}));

/**
 * A docked chat narrows the desktop, nothing more: every window keeps its own
 * size and place, can still be dragged, resized and maximized — and the one
 * that IS maximized fills the strip beside the chat, ending where the desktop's
 * reserve (the panel's width plus the hair it keeps from the screen's edge)
 * begins: nothing stands between the two, and both keep the same hair from the
 * work area's edges (TASK-4052). (For a while every window was
 * forced to fill the pane beside the chat; the owner asked for the windows
 * back. Until 2026-09-30 a maximized window kept DESKTOP_GAP on every side.)
 */

/** `edgeGap()` at devicePixelRatio 1. */
const EDGE = 1;
// What page.tsx hands over: the docked panel's width plus that hair.
const PANEL_WIDTH = 400;
const INSET = PANEL_WIDTH + EDGE;

// A desktop the default 800px window fits beside a 400px panel: jsdom's 1024
// would leave a 618px strip, and a window OPENED there is now fitted to it.
const W = 1440;
const H = 900;

beforeEach(() => {
  Object.defineProperty(window, "innerWidth", { value: W, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: H, configurable: true });
});

describe("a window beside a docked chat", () => {
  const win = (rightInset: number) => render(
    <ChromeWindow
      title="Terminal"
      appId="terminal"
      isActive
      zIndex={100}
      onClose={() => {}}
      onFocus={() => {}}
      onMinimize={() => {}}
      rightInset={rightInset}
    >
      <div>body</div>
    </ChromeWindow>,
  );

  it("keeps its own geometry and its controls while the chat is docked", () => {
    win(INSET);
    const el = screen.getByTestId("chrome-window-terminal");
    expect(el).not.toHaveAttribute("data-dock-fill");
    expect(el.style.width).toBe("800px");
    expect(el.style.borderRadius).toBe("8px");
    expect(screen.getByRole("button", { name: "window.maximize" })).toBeInTheDocument();
  });

  it("fills the desktop when maximized, a hair from its edges, ending at the chat's edge", () => {
    win(INSET);
    fireEvent.click(screen.getByRole("button", { name: "window.maximize" }));
    const el = screen.getByTestId("chrome-window-terminal");
    expect(el.style.left).toBe(`${EDGE}px`);
    expect(el.style.top).toBe(`${EDGE}px`);
    // The same hair at the far left, and none at the chat.
    expect(el.style.width).toBe(`calc(100% - ${EDGE + INSET}px)`);
    // The viewport less the shelf, the hair at both ends and the safe-area inset.
    // Asserted in pieces because jsdom's CSS serializer regroups a `calc()`
    // and reorders the arguments of an `env()` nested in it.
    expect(el.style.height).toContain(`100vh - ${56 + 2 * EDGE}px`);
    expect(el.style.height).toContain("safe-area-inset-bottom");
    // Square corners, like a snapped window's.
    expect(el.style.borderRadius).toBe("0px");
  });

  it("is fitted to the strip beside the chat when it is OPENED there, so its controls can be reached", () => {
    // 1440 wide, the chat docked at 858: Files opened at its 1090px default was
    // centred in the 576px strip and kept its width — its right 534px,
    // minimize, maximize and close among them, sat under the chat, and a click
    // on Maximize landed in the transcript.
    const inset = 858 + DESKTOP_GAP;
    render(
      <ChromeWindow title="Files" appId="files" defaultWidth={1090} defaultHeight={640} isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} rightInset={inset}>
        <div>body</div>
      </ChromeWindow>,
    );
    const el = screen.getByTestId("chrome-window-files");
    const width = parseFloat(el.style.width);
    const left = parseFloat(el.style.left);
    expect(width).toBe(W - inset - DESKTOP_GAP * 2);
    expect(left).toBeGreaterThanOrEqual(DESKTOP_GAP);
    expect(left + width).toBeLessThanOrEqual(W - inset - DESKTOP_GAP);
    expect(screen.getByRole("button", { name: "window.maximize" })).toBeInTheDocument();
  });

  it("does not remember the fitted width as the app's size when it is closed", () => {
    // The close saved whatever the window measured at that moment: Files
    // fitted from 1090 to 564px beside the chat and closed with the X came up
    // 564 wide on every open after — with the chat undocked too — until the
    // owner resized it by hand. The saved size survives a fitted close.
    kv.setJSON("clawbox-winsize-files", { width: 1090, height: 640 });
    const inset = 858 + DESKTOP_GAP;
    render(
      <ChromeWindow title="Files" appId="files" defaultWidth={1090} defaultHeight={640} isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} rightInset={inset}>
        <div>body</div>
      </ChromeWindow>,
    );
    const el = screen.getByTestId("chrome-window-files");
    expect(parseFloat(el.style.width)).toBe(W - inset - DESKTOP_GAP * 2);

    fireEvent.click(screen.getByRole("button", { name: "window.close" }));
    expect(kv.getJSON("clawbox-winsize-files")).toEqual({ width: 1090, height: 640 });
  });

  it("still remembers a size the owner gave it by hand", () => {
    render(
      <ChromeWindow title="Store" appId="store" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}}>
        <div>body</div>
      </ChromeWindow>,
    );
    const el = screen.getByTestId("chrome-window-store");
    const corner = el.querySelector(".cursor-se-resize") as HTMLElement;
    fireEvent.mouseDown(corner, { clientX: 500, clientY: 500 });
    fireEvent.mouseMove(window, { clientX: 600, clientY: 550 });
    fireEvent.mouseUp(window, { clientX: 600, clientY: 550 });
    expect(el.style.width).toBe("900px");

    fireEvent.click(screen.getByRole("button", { name: "window.close" }));
    expect(kv.getJSON("clawbox-winsize-store")).toEqual({ width: 900, height: 650 });
  });

  it("keeps its size when the chat is docked AFTER it opened: the desktop narrows, the window does not", () => {
    const at = (rightInset: number) => (
      <ChromeWindow title="Terminal" appId="terminal" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} rightInset={rightInset}>
        <div>body</div>
      </ChromeWindow>
    );
    const { rerender } = render(at(0));
    const el = screen.getByTestId("chrome-window-terminal");
    expect(el.style.width).toBe("800px");
    // A strip narrower than the window; it stays where and what it was.
    rerender(at(858 + DESKTOP_GAP));
    expect(el.style.width).toBe("800px");
  });

  it.each([
    ["left", INSET],
    ["right", INSET],
    ["left", 0],
    ["right", 0],
  ] as const)("closes on the first click when snapped %s (inset %i): a press on X starts no drag", (zone, inset) => {
    // A press on X bubbled to the title bar's drag start, which un-snapped the
    // window and centred its free size on the cursor before the release came:
    // the release landed on another element, so no click reached X, and beside
    // a docked chat half the window now stood under the panel.
    vi.useFakeTimers();
    try {
      const onClose = vi.fn();
      render(
        <ChromeWindow title="Terminal" appId="terminal" isActive zIndex={100} onClose={onClose} onFocus={() => {}} onMinimize={() => {}} rightInset={inset} initialSnapped={zone} initialPosition={{ x: 40, y: 40 }} initialSize={{ width: 800, height: 600 }} initialRestore={{ x: 40, y: 40, width: 800, height: 600 }}>
          <div>body</div>
        </ChromeWindow>,
      );
      const el = screen.getByTestId("chrome-window-terminal");
      const before = { left: el.style.left, width: el.style.width };
      const x = screen.getByRole("button", { name: "window.close" });
      fireEvent.mouseDown(x, { clientX: 700, clientY: 18 });
      expect(el).toHaveAttribute("data-snapped", zone);
      expect({ left: el.style.left, width: el.style.width }).toEqual(before);
      fireEvent.mouseUp(x, { clientX: 700, clientY: 18 });
      fireEvent.click(x);
      vi.advanceTimersByTime(200);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a double-click on its own controls as clicks, not as the title bar's maximize", () => {
    win(INSET);
    const el = screen.getByTestId("chrome-window-terminal");
    const max = screen.getByRole("button", { name: "window.maximize" });
    fireEvent.click(max);
    fireEvent.click(screen.getByRole("button", { name: "window.restore" }));
    fireEvent.doubleClick(screen.getByRole("button", { name: "window.maximize" }));
    expect(el).not.toHaveAttribute("data-maximized");
    expect(el.style.width).toBe("800px");
  });

  it("fills the whole width when no chat is docked", () => {
    win(0);
    fireEvent.click(screen.getByRole("button", { name: "window.maximize" }));
    expect(screen.getByTestId("chrome-window-terminal").style.width).toBe(`calc(100% - ${2 * EDGE}px)`);
  });

  it("maximizes when the desktop asks, once per request", () => {
    const { rerender } = render(
      <ChromeWindow title="Coding Agent" appId="coding" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} maximizeSignal={undefined}>
        <div>body</div>
      </ChromeWindow>,
    );
    const el = screen.getByTestId("chrome-window-coding");
    expect(el.style.width).toBe("800px");
    rerender(
      <ChromeWindow title="Coding Agent" appId="coding" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} maximizeSignal={1}>
        <div>body</div>
      </ChromeWindow>,
    );
    expect(el.style.left).toBe(`${EDGE}px`);
    expect(el.style.width).toBe(`calc(100% - ${2 * EDGE}px)`);
    // The owner restores it by hand; the same signal value does not re-maximize.
    fireEvent.click(screen.getByRole("button", { name: "window.restore" }));
    expect(el.style.width).toBe("800px");
  });
});

describe("a window beside a chat docked to the LEFT (TASK-3648)", () => {
  it("fills the desktop from the chat's edge when maximized", () => {
    render(
      <ChromeWindow title="Terminal" appId="terminal" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} leftInset={INSET}>
        <div>body</div>
      </ChromeWindow>,
    );
    fireEvent.click(screen.getByRole("button", { name: "window.maximize" }));
    const el = screen.getByTestId("chrome-window-terminal");
    expect(el.style.left).toBe(`${INSET}px`);
    expect(el.style.width).toBe(`calc(100% - ${INSET + EDGE}px)`);
  });

  it("is opened in the strip beside the chat, fitted to it, never under the panel", () => {
    const inset = 858 + DESKTOP_GAP;
    render(
      <ChromeWindow title="Files" appId="files" defaultWidth={1090} defaultHeight={640} isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} leftInset={inset}>
        <div>body</div>
      </ChromeWindow>,
    );
    const el = screen.getByTestId("chrome-window-files");
    const width = parseFloat(el.style.width);
    const left = parseFloat(el.style.left);
    expect(width).toBe(W - inset - DESKTOP_GAP * 2);
    expect(left).toBeGreaterThanOrEqual(inset + DESKTOP_GAP);
    expect(left + width).toBeLessThanOrEqual(W - DESKTOP_GAP);
  });
});

describe("a window opened beside a FLOATING chat (TASK-4312)", () => {
  const SCREEN_W = 2560;
  const SCREEN_H = 1440;
  // Centred on the whole screen, as without a chat; down the screen it is always this.
  const CENTRED = { left: "880px", top: "392px", width: "800px", height: "600px" };
  let chat: HTMLElement | null = null;

  /** The chat as ChatPopup marks it while it floats; jsdom lays nothing out, so its box is given. */
  const floatChat = (left: number, width = 520) => {
    chat ??= document.body.appendChild(document.createElement("div"));
    chat.setAttribute("data-chat-floating", "");
    for (const [key, value] of Object.entries({ offsetLeft: left, offsetTop: 700, offsetWidth: width, offsetHeight: 600 })) {
      Object.defineProperty(chat, key, { value, configurable: true });
    }
  };
  const view = (props: Partial<React.ComponentProps<typeof ChromeWindow>> = {}) => (
    <ChromeWindow title="Settings" appId="settings" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}} {...props}>
      <div>body</div>
    </ChromeWindow>
  );
  const box = () => {
    const { left, top, width, height } = screen.getByTestId("chrome-window-settings").style;
    return { left, top, width, height };
  };

  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: SCREEN_W, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: SCREEN_H, configurable: true });
  });
  afterEach(() => {
    chat?.remove();
    chat = null;
    act(() => setDeskScreens(null));
  });

  it("is centred between the left screen edge and a chat on the right", () => {
    floatChat(1600);
    render(view());
    // (1600 - 800) / 2, and its right end, 1200, is short of the chat.
    expect(box()).toEqual({ ...CENTRED, left: "400px" });
  });

  it("is centred between a chat on the left and the right screen edge", () => {
    floatChat(440);
    render(view());
    // 960 + (1600 - 800) / 2
    expect(box()).toEqual({ ...CENTRED, left: "1360px" });
  });

  it.each([
    ["the left one", 1100, "150px"],
    ["the right one", 940, "1610px"],
  ])("takes the wider side of a chat in the middle: %s", (_, left, x) => {
    floatChat(left);
    render(view());
    expect(box()).toEqual({ ...CENTRED, left: x });
  });

  it("takes a side it fits exactly, and opens as without a chat, at its own size, when it fits on neither", () => {
    floatChat(800, 1000);
    const { unmount } = render(view());
    expect(box()).toEqual({ ...CENTRED, left: "0px" });
    unmount();
    floatChat(799, 1000);
    render(view());
    expect(box()).toEqual(CENTRED);
  });

  it("opens in the middle of the screen without a chat", () => {
    render(view());
    expect(box()).toEqual(CENTRED);
  });

  it("keeps the place it was saved at", () => {
    floatChat(1600);
    render(view({ initialPosition: { x: 1500, y: 300 }, initialSize: { width: 800, height: 600 } }));
    expect(box()).toEqual({ ...CENTRED, left: "1500px", top: "300px" });
  });

  it.each([["an app's window", false], ["a pop-out window", true]])("stays where it opened when the chat comes, moves or goes: %s", (_, centred) => {
    const { rerender, unmount } = render(view({ centred }));
    floatChat(1600);
    rerender(view({ centred, zIndex: 101 }));
    fireEvent(window, new Event("resize"));
    expect(box()).toEqual(CENTRED);
    unmount();

    const { rerender: again } = render(view({ centred }));
    expect(box().left).toBe("400px");
    floatChat(440);
    again(view({ centred, zIndex: 101 }));
    fireEvent(window, new Event("resize"));
    expect(box().left).toBe("400px");
    chat!.remove();
    again(view({ centred, zIndex: 102 }));
    fireEvent(window, new Event("resize"));
    expect(box().left).toBe("400px");
  });

  it("counts only a chat on the monitor it opens on", () => {
    Object.defineProperty(window, "innerWidth", { value: 2 * SCREEN_W, configurable: true });
    act(() => setDeskScreens([
      { id: "a", label: "a", x: 0, y: 0, width: SCREEN_W, height: SCREEN_H, main: true },
      { id: "b", label: "b", x: SCREEN_W, y: 0, width: SCREEN_W, height: SCREEN_H, main: false },
    ]));
    floatChat(SCREEN_W + 100);
    const { unmount } = render(view());
    expect(box()).toEqual(CENTRED);
    unmount();
    floatChat(1600);
    render(view());
    expect(box()).toEqual({ ...CENTRED, left: "400px" });
  });
});
