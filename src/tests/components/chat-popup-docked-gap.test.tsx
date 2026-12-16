import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import ChatPopup, { CHAT_PANEL_GAP } from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { DESKTOP_GAP } from "@/lib/window-snap";
import { KIOSK_BAR_VAR } from "@/lib/kiosk-bar-inset";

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
 * The docked chat's own margins, which nothing pinned before: the panel is
 * meant to be one gap from the screen edges, and the strip the desktop
 * reserves beside it (`page.tsx`: the panel's width plus the same gap) ends
 * one gap short of it — the two were free to drift apart because only the
 * window side was under test. A MAXIMIZED window fills that strip edge to edge
 * since 2026-09-30, so this gap is the only margin between it and the chat.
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
  it("keeps the desktop's one gap on every side", () => {
    render(<ChatPopup isOpen onClose={() => {}} initialPanelWidth={DEFAULT_PANEL_WIDTH} />);
    const el = screen.getByTestId("chat-popup");
    expect(el.style.right).toBe(`${DESKTOP_GAP}px`);
    expect(el.style.top).toBe(`${DESKTOP_GAP}px`);
    // The safe-area inset is in the margin because a maximized window subtracts
    // it from its height too — otherwise the two bottom edges disagree on a
    // device that has one. Asserted in pieces because jsdom's CSS serializer
    // reorders the arguments of an `env()` nested in a `calc()`.
    expect(el.style.bottom).toContain(`${SHELF_HEIGHT_PX + DESKTOP_GAP}px`);
    expect(el.style.bottom).toContain("safe-area-inset-bottom");
    expect(el.style.width).toBe(`${DEFAULT_PANEL_WIDTH}px`);
  });

  it("is the same gap the desktop reserves beside the panel", () => {
    // page.tsx still imports the old name from this component; it has to be
    // the shared number, or the reserved strip and the chat's margin drift.
    expect(CHAT_PANEL_GAP).toBe(DESKTOP_GAP);
  });

  it("reports its width alone, leaving the gap for the desktop to add", async () => {
    const onPanelModeChange = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onPanelModeChange={onPanelModeChange} />);
    fireEvent.click(await screen.findByTitle("Dock to right"));
    // Folding the gap in here would widen the panel by one gap on every reload,
    // because page.tsx persists what it is told and hands it back as the width.
    expect(onPanelModeChange).toHaveBeenCalledWith(DEFAULT_PANEL_WIDTH);
    expect(screen.getByTestId("chat-popup").style.right).toBe(`${DESKTOP_GAP}px`);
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
    expect(screen.getByTestId("chat-popup").style.top).toBe(`${40 + DESKTOP_GAP}px`);
  });
});

describe("docked to the left (TASK-3648)", () => {
  it("docks against the left edge with the same gap, and tells the desktop the side and the width", async () => {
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
    expect(el.style.left).toBe(`${DESKTOP_GAP}px`);
    expect(el.style.right).toBe("");
    expect(el.style.top).toBe(`${DESKTOP_GAP}px`);
    expect(el.style.width).toBe(`${DEFAULT_PANEL_WIDTH}px`);
    // Docked, one button undocks it, from either side.
    expect(screen.queryByTitle("Dock to left")).toBeNull();
    fireEvent.click(screen.getByTitle("Undock panel"));
    expect(onPanelModeChange).toHaveBeenLastCalledWith(0);
    expect(screen.getByTestId("chat-popup").style.left).not.toBe(`${DESKTOP_GAP}px`);
  });

  it("Dock to right still docks on the right", async () => {
    const onDockSideChange = vi.fn();
    render(<ChatPopup isOpen onClose={() => {}} onDockSideChange={onDockSideChange} />);
    fireEvent.click(await screen.findByTitle("Dock to right"));
    expect(onDockSideChange).toHaveBeenCalledWith("right");
    expect(screen.getByTestId("chat-popup").style.right).toBe(`${DESKTOP_GAP}px`);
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
});
