import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-3648: the desktop's side of a chat tab opened in a window of its own.
// The chat itself is stubbed (chat-tab-windows.test.tsx mounts the real one):
// what is pinned here is that each "Open in new window" mounts the chat once
// more for that tab, on the windows' focus counter, and that closing it takes
// the window away and nothing else.

const LISBON = "agent:main:clawbox-aaaaaaaaaaaa";
const SINTRA = "agent:main:clawbox-bbbbbbbbbbbb";
const PORTO = "agent:main:clawbox-cccccccccccc";

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  CHAT_PANEL_GAP: 12,
  default: (props: {
    windowSession?: string;
    windowTitle?: string;
    windowAt?: { x: number; y: number } | null;
    windowInstall?: unknown;
    floatingZIndex?: number;
    onClose: () => void;
    onFocus?: () => void;
    onOpenInWindow?: (session: string, title: string, at: { x: number; y: number } | null, install?: number) => void;
    onTabGone?: (session: string) => void;
  }) => props.windowSession ? (
    <div
      data-testid="chat-window-stub"
      data-session={props.windowSession}
      data-title={props.windowTitle}
      data-at={JSON.stringify(props.windowAt)}
      data-install={JSON.stringify(props.windowInstall)}
      data-z={props.floatingZIndex}
    >
      <button onClick={() => props.onFocus?.()}>focus</button>
      <button onClick={props.onClose}>close</button>
    </div>
  ) : (
    <div data-testid="chat-main-stub">
      {props.onOpenInWindow && (
        <>
          <button onClick={() => props.onOpenInWindow?.(LISBON, "Lisbon trip", { x: 40, y: 60 }, 1_700_000_000_000)}>open lisbon</button>
          <button onClick={() => props.onOpenInWindow?.(SINTRA, "Sintra", null)}>open sintra</button>
          <button onClick={() => props.onOpenInWindow?.(PORTO, "Porto", { x: 40, y: 60 })}>open porto</button>
          <button onClick={() => props.onTabGone?.(LISBON)}>close lisbon tab</button>
        </>
      )}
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

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/desktop/state")) return answer({ user: "clawbox", state: null });
    if (url.includes("/setup-api/preferences")) return answer((init?.method ?? "GET").toUpperCase() === "GET" ? {} : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
}

beforeEach(() => {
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

const chatWindows = () => screen.queryAllByTestId("chat-window-stub");
const windowFor = (session: string) => chatWindows().find((el) => el.getAttribute("data-session") === session)!;
const z = (session: string) => Number(windowFor(session).getAttribute("data-z"));

describe("chat tabs in windows of their own, on the desktop", () => {
  it("opens one window per tab, each with its own session, raised on the windows' focus counter", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    expect(chatWindows()).toHaveLength(0);

    fireEvent.click(within(main).getByText("open lisbon"));
    await waitFor(() => expect(chatWindows()).toHaveLength(1));
    expect(windowFor(LISBON).getAttribute("data-title")).toBe("Lisbon trip");
    expect(JSON.parse(windowFor(LISBON).getAttribute("data-at")!)).toEqual({ x: 40, y: 60 });
    // The install a role's tab was opened on goes with it (TASK-3935).
    expect(windowFor(LISBON).getAttribute("data-install")).toBe("1700000000000");

    fireEvent.click(within(main).getByText("open sintra"));
    await waitFor(() => expect(chatWindows()).toHaveLength(2));
    // Two windows on screen, two different sessions, the newer on top.
    expect(chatWindows().map((el) => el.getAttribute("data-session"))).toEqual([LISBON, SINTRA]);
    expect(z(SINTRA)).toBeGreaterThan(z(LISBON));

    // A press in the one underneath brings it to the front…
    fireEvent.click(within(windowFor(LISBON)).getByText("focus"));
    await waitFor(() => expect(z(LISBON)).toBeGreaterThan(z(SINTRA)));
    // …and one already in front does not spin the counter.
    const top = z(LISBON);
    fireEvent.click(within(windowFor(LISBON)).getByText("focus"));
    expect(z(LISBON)).toBe(top);

    // Asking again for a tab that has its window brings that window forward instead of a second one.
    fireEvent.click(within(main).getByText("open sintra"));
    await waitFor(() => expect(z(SINTRA)).toBeGreaterThan(z(LISBON)));
    expect(chatWindows()).toHaveLength(2);
  });

  it("closing a window takes that window away and leaves the chat and the other windows", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    fireEvent.click(within(main).getByText("open lisbon"));
    fireEvent.click(within(main).getByText("open sintra"));
    await waitFor(() => expect(chatWindows()).toHaveLength(2));

    fireEvent.click(within(windowFor(LISBON)).getByText("close"));
    await waitFor(() => expect(chatWindows()).toHaveLength(1));
    expect(chatWindows()[0].getAttribute("data-session")).toBe(SINTRA);
    expect(screen.getByTestId("chat-main-stub")).toBeTruthy();

    // Its tab is still the chat's: opened again, it comes back.
    fireEvent.click(within(main).getByText("open lisbon"));
    await waitFor(() => expect(chatWindows()).toHaveLength(2));
  });

  it("closing a tab on the chat's strip closes the window on that tab, and only that one", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    fireEvent.click(within(main).getByText("open lisbon"));
    fireEvent.click(within(main).getByText("open sintra"));
    await waitFor(() => expect(chatWindows()).toHaveLength(2));

    // The tab is gone, and its conversation with it: no window is left showing it.
    fireEvent.click(within(main).getByText("close lisbon tab"));
    await waitFor(() => expect(chatWindows()).toHaveLength(1));
    expect(chatWindows()[0].getAttribute("data-session")).toBe(SINTRA);
  });

  it("cascades a window the chat places where another of its windows already opened", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    fireEvent.click(within(main).getByText("open lisbon"));
    fireEvent.click(within(main).getByText("open porto"));
    await waitFor(() => expect(chatWindows()).toHaveLength(2));
    expect(JSON.parse(windowFor(LISBON).getAttribute("data-at")!)).toEqual({ x: 40, y: 60 });
    expect(JSON.parse(windowFor(PORTO).getAttribute("data-at")!)).toEqual({ x: 72, y: 92 });
  });
});
