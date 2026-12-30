import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChatPopup, { CHAT_PANEL_GAP } from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { DESKTOP_GAP, dockedChatWidth, edgeGap, maximizedRect } from "@/lib/window-snap";
import { KIOSK_BAR_VAR } from "@/lib/kiosk-bar-inset";
import { keptDesktopDockWidth, type DeviceLayout } from "@/lib/mobile-chat-first";

// A jsdom mount of `ChatPopup` — the fake gateway handshake, the model seed,
// the transcript — costs seconds under a full parallel run, and a case does it
// once and then waits on several sub-5 s `waitFor`s in series. Every component
// suite that mounts it declares both ceilings; `test-timeout-hygiene.test.ts`
// is the rule, and says there why 5 s is the wrong budget here and 30 s still
// fails a test that has genuinely hung.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });


vi.mock("@/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/i18n")>();
  return {
    ...actual,
    useT: () => ({ t: (key: string) => key }),
    I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  };
});

/**
 * The docked chat's own margins: none at full height (TASK-4007) — flush with
 * its edge, the top and the shelf, square corners. Split in two it keeps the
 * desktop's gap (chat-split.test.tsx), and the desktop reserves the same
 * (desktop-chat-dock-side.test.tsx).
 */

// ChromeShelf's height, the strip the docked panel sits above.
const SHELF_HEIGHT_PX = 56;
// What the panel opens at, and what it must report to the desktop unchanged.
const DEFAULT_PANEL_WIDTH = 420;

function installFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      const url = String(input);
      if (url.includes("/setup-api/harness/active")) {
        return { ok: true, json: async () => ({ active: "hermes", edition: "hermes" }) };
      }
      if (url.includes("/setup-api/hermes/models")) {
        return { ok: true, json: async () => ({ provider: "openrouter", current: "", reasoning: "medium", providers: [], models: [] }) };
      }
      if (url.includes("/setup-api/chat/model")) {
        return { ok: true, json: async () => ({ options: [], activeOptionId: "" }) };
      }
      return { ok: true, json: async () => ({}) };
    }),
  );
}

beforeEach(() => {
  resetHarnessCache();
  window.localStorage.clear();
  // jsdom ships no layout engine, so the message list's auto-scroll has nothing
  // to call. Unrelated to the geometry under test here.
  Element.prototype.scrollIntoView = vi.fn();
  // Hermes mode opens no socket, but the component still references the global.
  vi.stubGlobal(
    "WebSocket",
    class {
      close() {}
      send() {}
      addEventListener() {}
      removeEventListener() {}
    },
  );
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetHarnessCache();
});

describe("the docked chat's margins", () => {
  it("keeps the desktop's hair on every side", () => {
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={DEFAULT_PANEL_WIDTH} />);
    const el = screen.getByTestId("chat-popup");
    expect(el.style.right).toBe(`${edgeGap()}px`);
    expect(el.style.top).toBe(`${edgeGap()}px`);
    expect(el.style.borderRadius).toBe("0px");
    // The safe-area inset is in the margin because a maximized window subtracts
    // it from its height too — otherwise the two bottom edges disagree on a
    // device that has one. Asserted in pieces because jsdom's CSS serializer
    // reorders the arguments of an `env()` nested in a `calc()`.
    expect(el.style.bottom).toContain(`${SHELF_HEIGHT_PX + edgeGap()}px`);
    expect(el.style.bottom).toContain("safe-area-inset-bottom");
    expect(el.style.width).toBe(`${DEFAULT_PANEL_WIDTH}px`);
  });

  it("is the same gap the desktop reserves beside a split panel", () => {
    // page.tsx still imports the old name from this component; it has to be
    // the shared number, or the reserved strip and the chat's margin drift.
    expect(CHAT_PANEL_GAP).toBe(DESKTOP_GAP);
  });

  it("stands in one line with a maximized window, and has nothing between them", () => {
    // page.tsx reserves the panel's width and the same hair (desktop-shell-regressions.test.ts).
    for (const side of ["right", "left"] as const) {
      const { unmount } = render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={DEFAULT_PANEL_WIDTH} dockSide={side} />);
      const chat = screen.getByTestId("chat-popup");
      const strip = DEFAULT_PANEL_WIDTH + edgeGap();
      const win = maximizedRect(side === "right" ? strip : 0, undefined, side === "left" ? strip : 0);
      expect(chat.style.top).toBe(`${win.y}px`);
      expect(chat.style.bottom).toContain(`${window.innerHeight - win.y - win.height}px`);
      const chatEdge = side === "right" ? window.innerWidth - parseFloat(chat.style.right) - DEFAULT_PANEL_WIDTH : parseFloat(chat.style.left) + DEFAULT_PANEL_WIDTH;
      expect(side === "right" ? win.x + win.width : win.x).toBe(chatEdge);
      // Square, or the seam would open at the corners.
      expect(chat.style.borderRadius).toBe("0px");
      unmount();
    }
  });

  it("reports its width alone, leaving the gap for the desktop to add", async () => {
    const onPanelModeChange = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onPanelModeChange={onPanelModeChange} />);
    fireEvent.click(await screen.findByTitle("Dock to right"));
    // Folding the gap in here would widen the panel by one gap on every reload,
    // because page.tsx persists what it is told and hands it back as the width.
    expect(onPanelModeChange).toHaveBeenCalledWith(DEFAULT_PANEL_WIDTH);
    expect(screen.getByTestId("chat-popup").style.right).toBe(`${edgeGap()}px`);
  });

  it("the floating chat keeps its rounded corners", () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    expect(screen.getByTestId("chat-popup").style.borderRadius).toBe("18px");
  });
});

describe("under the kiosk bar", () => {
  // The internal kiosk draws a 40 px bar over the top of the screen; every
  // other box has none, and nothing about the chat may change there.
  afterEach(() => { document.documentElement.style.removeProperty(KIOSK_BAR_VAR); });

  it("keeps the floating chat's header below the screen's top, exactly as before, with no bar", () => {
    render(<ChatPopup isOpen onClose={() => {}} />);
    expect(screen.getByTestId("chat-popup").style.maxHeight).toBe("calc(100vh - 182px)");
  });

  it("keeps the floating chat's header and the docked panel below the bar", () => {
    document.documentElement.style.setProperty(KIOSK_BAR_VAR, "40px");
    const { unmount } = render(<ChatPopup isOpen onClose={() => {}} />);
    // Anchored 170 px from the bottom: at its tallest the header would sit
    // 12 px from the top, under the bar.
    expect(screen.getByTestId("chat-popup").style.maxHeight).toBe("calc(100vh - 222px)");
    unmount();
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={DEFAULT_PANEL_WIDTH} />);
    expect(screen.getByTestId("chat-popup").style.top).toBe(`${40 + edgeGap()}px`);
  });
});

describe("docked to the left (TASK-3648)", () => {
  it("docks flush against the left edge, and tells the desktop the side and the width", async () => {
    const onPanelModeChange = vi.fn();
    const onDockSideChange = vi.fn();
    const props = { isOpen: true, onClose: () => {}, onPanelModeChange, onDockSideChange };
    const { rerender } = render(<ChatPopup {...props} />);
    fireEvent.click(await screen.findByTitle("Dock to left"));
    expect(onDockSideChange).toHaveBeenCalledWith("left");
    expect(onPanelModeChange).toHaveBeenCalledWith(DEFAULT_PANEL_WIDTH);

    // The desktop owns the side and hands it back.
    rerender(<ChatPopup {...props} dockSide="left" />);
    const el = screen.getByTestId("chat-popup");
    expect(el.style.left).toBe(`${edgeGap()}px`);
    expect(el.style.right).toBe("");
    expect(el.style.top).toBe(`${edgeGap()}px`);
    expect(el.style.bottom).toContain(`${SHELF_HEIGHT_PX + edgeGap()}px`);
    expect(el.style.borderRadius).toBe("0px");
    expect(el.style.width).toBe(`${DEFAULT_PANEL_WIDTH}px`);
    // Docked, one button undocks it, from either side.
    expect(screen.queryByTitle("Dock to left")).toBeNull();
    fireEvent.click(screen.getByTitle("Undock panel"));
    expect(onPanelModeChange).toHaveBeenLastCalledWith(0);
    expect(screen.getByTestId("chat-popup").style.left).not.toBe(`${edgeGap()}px`);
    expect(screen.getByTestId("chat-popup").style.borderRadius).toBe("18px");
  });

  it("Dock to right still docks on the right", async () => {
    const onDockSideChange = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onDockSideChange={onDockSideChange} />);
    fireEvent.click(await screen.findByTitle("Dock to right"));
    expect(onDockSideChange).toHaveBeenCalledWith("right");
    expect(screen.getByTestId("chat-popup").style.right).toBe(`${edgeGap()}px`);
  });

  it("is resized from its right edge, the one facing the desktop: dragging it right widens the panel", () => {
    const onPanelModeChange = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={DEFAULT_PANEL_WIDTH} dockSide="left" onPanelModeChange={onPanelModeChange} />);
    const popup = screen.getByTestId("chat-popup");
    vi.spyOn(popup, "getBoundingClientRect").mockReturnValue({ width: DEFAULT_PANEL_WIDTH } as DOMRect);
    const handle = screen.getByTestId("chat-panel-resize");
    expect(handle.className).toContain("right-0");
    expect(handle.className).not.toContain("left-0");

    fireEvent.mouseDown(handle, { clientX: 432 });
    fireEvent.mouseMove(window, { clientX: 482 });
    fireEvent.mouseUp(window, { clientX: 482 });
    expect(onPanelModeChange).toHaveBeenLastCalledWith(DEFAULT_PANEL_WIDTH + 50);
  });

  it("at 125 % scaling is left at the width the desktop reserves, not at the drag's own (TASK-4007)", () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    const onPanelModeChange = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={DEFAULT_PANEL_WIDTH} dockSide="left" onPanelModeChange={onPanelModeChange} />);
    const popup = screen.getByTestId("chat-popup");
    vi.spyOn(popup, "getBoundingClientRect").mockReturnValue({ width: DEFAULT_PANEL_WIDTH } as DOMRect);
    // One pixel wider: rounded, the width drawn before, so the render writes none.
    fireEvent.mouseDown(screen.getByTestId("chat-panel-resize"), { clientX: 420 });
    fireEvent.mouseMove(window, { clientX: 421 });
    fireEvent.mouseUp(window, { clientX: 421 });
    expect(onPanelModeChange).toHaveBeenLastCalledWith(DEFAULT_PANEL_WIDTH + 1);
    expect(dockedChatWidth(DEFAULT_PANEL_WIDTH + 1, false)).toBe(DEFAULT_PANEL_WIDTH);
    expect(popup.style.width).toBe(`${DEFAULT_PANEL_WIDTH}px`);
  });
});

/**
 * The tablet (TASK-3705): the chat is always the side panel docked beside the
 * desktop, at the layout's width. That dock is the layout's, not the owner's —
 * no Dock/Undock, no resize, and nothing reported, so the desktop's own docked
 * width is never changed or saved from a tablet.
 */
describe("on a tablet", () => {
  it("docks at the layout's width with no dock button or resize edge, whatever the owner's dock", () => {
    const { rerender } = render(<ChatPopup isOpen onClose={() => {}} tabletPanelWidth={410} />);
    let el = screen.getByTestId("chat-popup");
    expect(el.style.width).toBe("410px");
    expect(el.style.right).toBe(`${edgeGap()}px`);
    expect(el.style.top).toBe(`${edgeGap()}px`);
    expect(el.style.borderRadius).toBe("0px");
    expect(screen.queryByTitle("Dock to right")).toBeNull();
    expect(screen.queryByTitle("Undock panel")).toBeNull();
    expect(el.querySelector(".cursor-ew-resize")).toBeNull();
    // The owner's 858px desktop dock does not decide the tablet's width.
    rerender(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={858} tabletPanelWidth={590} />);
    el = screen.getByTestId("chat-popup");
    expect(el.style.width).toBe("590px");
  });

  it("reports nothing to the desktop when it opens or closes", () => {
    const onPanelModeChange = vi.fn();
    const { rerender } = render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={858} tabletPanelWidth={410} onPanelModeChange={onPanelModeChange} />);
    rerender(<ChatPopup isOpen={false} onClose={() => {}} initialPanelWidth={858} tabletPanelWidth={410} onPanelModeChange={onPanelModeChange} />);
    rerender(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={858} tabletPanelWidth={410} onPanelModeChange={onPanelModeChange} />);
    expect(onPanelModeChange).not.toHaveBeenCalled();
  });

  it("is never the phone's: `mobile` keeps the full-screen chat", () => {
    render(<ChatPopup isOpen onClose={() => {}} mobile tabletPanelWidth={410} />);
    const el = screen.getByTestId("chat-popup");
    expect(el.style.left).toBe("0px");
    expect(el.style.right).toBe("0px");
    expect(el.style.width).toBe("auto");
  });
});

/**
 * The desktop's dock width across layouts (TASK-3705, review of #1749): a
 * desktop dock closed, the chat reopened on a tablet, the window narrowed to a
 * phone and widened back to the desktop. The tablet and the phone report a 0
 * the desktop must not save — a reload on the phone lost the dock — and the
 * desktop puts the owner's width back. `DockShell` is page.tsx's half of it:
 * the reported width, the layout read through a ref, `keptDesktopDockWidth`.
 */
const OWNER_DOCK_WIDTH = 858;

function DockShell({ isOpen, layout, saved }: { isOpen: boolean; layout: DeviceLayout; saved: number[] }) {
  const [chatPanelWidth, setChatPanelWidth] = useState(OWNER_DOCK_WIDTH);
  const dockWidthRef = useRef(OWNER_DOCK_WIDTH);
  const layoutRef = useRef(layout);
  useLayoutEffect(() => {
    layoutRef.current = layout;
  }, [layout]);
  useEffect(() => {
    dockWidthRef.current = keptDesktopDockWidth(dockWidthRef.current, { chatOpen: isOpen, layout: layoutRef.current, panelWidth: chatPanelWidth });
    saved.push(dockWidthRef.current);
  }, [chatPanelWidth, isOpen, saved]);
  return (
    <ChatPopup
      isOpen={isOpen}
      onClose={() => {}}
      onPanelModeChange={setChatPanelWidth}
      initialPanelWidth={chatPanelWidth}
      mobile={layout === "phone"}
      tabletPanelWidth={layout === "tablet" ? 410 : undefined}
    />
  );
}

describe("the owner's desktop dock across tablet, phone and desktop", () => {
  it("is kept after tablet -> phone -> desktop and docks again at its width", () => {
    const saved: number[] = [];
    const { rerender } = render(<DockShell isOpen layout="desktop" saved={saved} />);
    expect(screen.getByTestId("chat-popup").style.width).toBe(`${OWNER_DOCK_WIDTH}px`);
    // Closed on the desktop: the strip goes back, the width is remembered.
    rerender(<DockShell isOpen={false} layout="desktop" saved={saved} />);
    // Reopened on a tablet: the layout's 410px panel, not the owner's dock.
    rerender(<DockShell isOpen layout="tablet" saved={saved} />);
    expect(screen.getByTestId("chat-popup").style.width).toBe("410px");
    // Narrowed to a phone: the full-screen chat, and still nothing saved over the dock.
    rerender(<DockShell isOpen layout="phone" saved={saved} />);
    expect(screen.getByTestId("chat-popup").style.width).toBe("auto");
    expect(saved.at(-1)).toBe(OWNER_DOCK_WIDTH);
    // Back on the desktop: docked at the owner's width again.
    rerender(<DockShell isOpen layout="desktop" saved={saved} />);
    expect(screen.getByTestId("chat-popup").style.width).toBe(`${OWNER_DOCK_WIDTH}px`);
    expect(saved).not.toContain(0);
    expect(saved.at(-1)).toBe(OWNER_DOCK_WIDTH);
  });

  it("is kept when the chat is reopened on the phone itself", () => {
    const saved: number[] = [];
    const { rerender } = render(<DockShell isOpen layout="desktop" saved={saved} />);
    rerender(<DockShell isOpen={false} layout="desktop" saved={saved} />);
    rerender(<DockShell isOpen={false} layout="phone" saved={saved} />);
    // The phone draws no dock, so its chat opens reporting the closed dock's 0.
    rerender(<DockShell isOpen layout="phone" saved={saved} />);
    expect(saved.at(-1)).toBe(OWNER_DOCK_WIDTH);
    rerender(<DockShell isOpen layout="desktop" saved={saved} />);
    expect(screen.getByTestId("chat-popup").style.width).toBe(`${OWNER_DOCK_WIDTH}px`);
    expect(saved).not.toContain(0);
  });

  it("still saves 0 for the desktop's own Undock", () => {
    const saved: number[] = [];
    render(<DockShell isOpen layout="desktop" saved={saved} />);
    fireEvent.click(screen.getByTitle("Undock panel"));
    expect(saved.at(-1)).toBe(0);
  });
});
