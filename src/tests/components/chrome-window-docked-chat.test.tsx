import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChromeWindow from "@/components/ChromeWindow";
import * as kv from "@/lib/client-kv";
import { DESKTOP_GAP } from "@/lib/window-snap";

vi.mock("@/lib/i18n", () => ({
  useT: () => ({ locale: "en", t: (key: string) => key }),
}));

/**
 * A docked chat narrows the desktop, nothing more: every window keeps its own
 * size and place, can still be dragged, resized and maximized — and the one
 * that IS maximized fills the strip beside the chat edge to edge, ending where
 * the desktop's reserve begins: the panel's width, plus DESKTOP_GAP while the
 * chat is split in two (TASK-4007). (For a while every window was
 * forced to fill the pane beside the chat; the owner asked for the windows
 * back. Until 2026-09-30 a maximized window kept DESKTOP_GAP on every side;
 * the owner asked for those paddings to go.)
 */

// What page.tsx hands over beside a split chat: the panel's width plus the one gap.
const PANEL_WIDTH = 400;
const INSET = PANEL_WIDTH + DESKTOP_GAP;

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

  it("fills the desktop edge to edge when maximized, ending at the chat's edge", () => {
    // No margin on any side (the owner's ask, 2026-09-30): it used to keep
    // DESKTOP_GAP on every side with its corners. The one margin left on screen
    // beside a split chat is the chat's own, on the chat's side of `rightInset`.
    win(INSET);
    fireEvent.click(screen.getByRole("button", { name: "window.maximize" }));
    const el = screen.getByTestId("chrome-window-terminal");
    expect(el.style.left).toBe("0px");
    expect(el.style.top).toBe("0px");
    expect(el.style.width).toBe(`calc(100% - ${INSET}px)`);
    // The viewport less the shelf and the safe-area inset, and nothing else.
    // Asserted in pieces because jsdom's CSS serializer regroups a `calc()`
    // and reorders the arguments of an `env()` nested in it.
    expect(el.style.height).toContain("100vh - 56px");
    expect(el.style.height).toContain("safe-area-inset-bottom");
    expect(el.style.height).not.toContain(`- ${DESKTOP_GAP * 2}px`);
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
    expect(screen.getByTestId("chrome-window-terminal").style.width).toBe("100%");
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
    expect(el.style.left).toBe("0px");
    expect(el.style.width).toBe("100%");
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
    expect(el.style.width).toBe(`calc(100% - ${INSET}px)`);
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
