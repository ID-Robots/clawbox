import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-3648: the chat docks to the left as well as the right, the desktop
// reserves the strip on that side, and remembers the side. The chat and the
// mascot are stubbed: what is pinned is what the desktop hands them and saves.

const PANEL = 420;
const GAP = 1; // edgeGap()
const SPLIT_GAP = 6; // DESKTOP_GAP

vi.mock("@/components/Mascot", () => ({
  default: (props: { rightInset?: number; leftInset?: number }) => (
    <div data-testid="mascot-stub" data-right={props.rightInset ?? 0} data-left={props.leftInset ?? 0} />
  ),
}));
vi.mock("@/components/ChatPopup", () => ({
  default: (props: {
    windowSession?: string;
    dockSide?: "left" | "right";
    onDockSideChange?: (side: "left" | "right") => void;
    onPanelModeChange?: (width: number) => void;
    onSplitShown?: (shown: boolean) => void;
    tabletPanelWidth?: number;
  }) => props.windowSession ? null : (
    <div data-testid="chat-main-stub" data-dock-side={props.dockSide} data-tablet-width={props.tabletPanelWidth}>
      <button onClick={() => { props.onDockSideChange?.("left"); props.onPanelModeChange?.(PANEL); }}>dock left</button>
      <button onClick={() => { props.onDockSideChange?.("right"); props.onPanelModeChange?.(PANEL); }}>dock right</button>
      <button onClick={() => props.onSplitShown?.(true)}>split</button>
      <button onClick={() => props.onSplitShown?.(false)}>end split</button>
    </div>
  ),
}));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/FilesApp", () => ({ default: () => <div data-testid="files-app-stub" /> }));
vi.mock("@/components/SettingsApp", () => ({ default: () => <div data-testid="settings-app-stub" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

let prefs: Record<string, unknown> = {};
const prefWrites: Array<Record<string, unknown>> = [];
let prefReads = 0;

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/desktop/state")) return answer({ user: "clawbox", state: null });
    if (url.includes("/setup-api/preferences")) {
      if ((init?.method ?? "GET").toUpperCase() === "GET") { prefReads += 1; return answer(prefs); }
      prefWrites.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return answer({ ok: true });
    }
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
}

beforeEach(() => {
  prefs = { desktop_apps: ["settings", "files"] };
  prefWrites.length = 0;
  prefReads = 0;
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 1600, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 1000, configurable: true });
  installFetch();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const mascot = () => screen.getByTestId("mascot-stub");

describe("the chat docked to the left or the right", () => {
  it("reserves the strip on the side the chat docked to, and remembers the side", async () => {
    render(<ChromeDesktop />);
    const chat = await screen.findByTestId("chat-main-stub");
    expect(chat).toHaveAttribute("data-dock-side", "right");
    // The desktop writes no preference before it has read the saved ones, so a
    // dock click that lands earlier is never saved. Wait for the read to land.
    await waitFor(() => expect(prefReads).toBeGreaterThan(0));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    fireEvent.click(screen.getByText("dock left"));
    await waitFor(() => expect(screen.getByTestId("chat-main-stub")).toHaveAttribute("data-dock-side", "left"));
    expect(mascot()).toHaveAttribute("data-left", String(PANEL + GAP));
    expect(mascot()).toHaveAttribute("data-right", "0");
    await waitFor(() => expect(prefWrites).toContainEqual({ ui_chat_dock_side: "left" }), { timeout: 3000 });

    fireEvent.click(screen.getByText("dock right"));
    await waitFor(() => expect(mascot()).toHaveAttribute("data-right", String(PANEL + GAP)));
    expect(mascot()).toHaveAttribute("data-left", "0");
    await waitFor(() => expect(prefWrites).toContainEqual({ ui_chat_dock_side: "right" }), { timeout: 3000 });
  });

  it.each(["left", "right"] as const)("docked %s: reserves the panel's own width and a hair, and the wider gap with it only while the chat is split", async (side) => {
    render(<ChromeDesktop />);
    await screen.findByTestId("chat-main-stub");
    await waitFor(() => expect(prefReads).toBeGreaterThan(0));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    // Docked while it is closed, so the mascot is on the desktop to say what is reserved.
    fireEvent.click(screen.getByText(`dock ${side}`));
    await waitFor(() => expect(mascot()).toHaveAttribute(`data-${side}`, String(PANEL + GAP)));
    fireEvent.click(screen.getByText("split"));
    expect(mascot()).toHaveAttribute(`data-${side}`, String(PANEL + SPLIT_GAP));
    fireEvent.click(screen.getByText("end split"));
    expect(mascot()).toHaveAttribute(`data-${side}`, String(PANEL + GAP));
  });

  it("never saves a width with a gap in it", async () => {
    prefs = { ...prefs, ui_chat_panel_width: PANEL };
    render(<ChromeDesktop />);
    await waitFor(() => expect(screen.queryByTestId("mascot-stub")).toBeNull());
    fireEvent.click(await screen.findByText("split"));
    fireEvent.click(screen.getByText("end split"));
    fireEvent.click(screen.getByText("dock left"));
    await waitFor(() => expect(prefWrites.some((write) => write.ui_chat_dock_side === "left")).toBe(true), { timeout: 3000 });
    for (const write of prefWrites) expect(write.ui_chat_panel_width ?? PANEL).toBe(PANEL);
  });

  it("a tablet at 125 % scaling: the chat is drawn on the windows' lattice", async () => {
    vi.stubGlobal("devicePixelRatio", 1.25);
    Object.defineProperty(window, "innerWidth", { value: 820, configurable: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("coarse"), media: query, onchange: null,
      addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
    }));
    prefs = { ...prefs, ui_chat_dock_side: "left", ui_chat_open: 1 };
    render(<ChromeDesktop />);
    // Half of 820 is 410; a window beside the chat starts on a multiple of 4.
    await waitFor(() => expect(screen.getByTestId("chat-main-stub")).toHaveAttribute("data-tablet-width", "412"));
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:open-chat")); });
    // It stands in its strip: the mascot leaves the desktop to it.
    await waitFor(() => expect(screen.queryByTestId("mascot-stub")).toBeNull());
  });

  it("comes back docked on the side it was left on", async () => {
    prefs = { ...prefs, ui_chat_dock_side: "left", ui_chat_panel_width: PANEL };
    render(<ChromeDesktop />);
    await waitFor(() => expect(screen.getByTestId("chat-main-stub")).toHaveAttribute("data-dock-side", "left"));
    // The mascot leaves the desktop to a chat that stands in its strip.
    await waitFor(() => expect(screen.queryByTestId("mascot-stub")).toBeNull());
  });
});
