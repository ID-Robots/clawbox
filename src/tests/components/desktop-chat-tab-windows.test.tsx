import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { dispatchOpenChat } from "@/lib/ui-events";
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
    isOpen?: boolean;
    onClose: () => void;
    onFocus?: () => void;
    onOpenInWindow?: (session: string, title: string, at: { x: number; y: number } | null, install?: number) => void;
    onTabGone?: (session: string) => void;
    onBackToMain?: (session: string) => void;
    windowedSessions?: readonly string[];
    openTab?: { key: string; seq: number } | null;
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
      <button onClick={() => props.onBackToMain?.(props.windowSession!)}>back to main</button>
    </div>
  ) : (
    <div
      data-testid="chat-main-stub"
      data-open={String(props.isOpen)}
      data-windowed={JSON.stringify(props.windowedSessions)}
      data-open-tab={JSON.stringify(props.openTab)}
    >
      <button onClick={props.onClose}>close chat</button>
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

/** How often the page asked whether the chat has suggested replies. */
let suggestionReads = 0;
function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/desktop/state")) return answer({ user: "clawbox", state: null });
    if (url.includes("/setup-api/preferences")) return answer((init?.method ?? "GET").toUpperCase() === "GET" ? {} : { ok: true });
    if (url.includes("/setup-api/chat/suggestions")) suggestionReads += 1;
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

  it("a window's way back closes it, opens the chat if it was closed, and asks the chat for that tab — each time", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    expect(main.getAttribute("data-open")).toBe("false");
    fireEvent.click(within(main).getByText("open lisbon"));
    fireEvent.click(within(main).getByText("open sintra"));
    await waitFor(() => expect(chatWindows()).toHaveLength(2));
    // The chat knows which tabs are in windows, so its strip can mark them.
    expect(JSON.parse(main.getAttribute("data-windowed")!)).toEqual([LISBON, SINTRA]);

    fireEvent.click(within(windowFor(LISBON)).getByText("back to main"));
    await waitFor(() => expect(chatWindows()).toHaveLength(1));
    expect(chatWindows()[0].getAttribute("data-session")).toBe(SINTRA);
    expect(screen.getByTestId("chat-main-stub").getAttribute("data-open")).toBe("true");
    expect(JSON.parse(screen.getByTestId("chat-main-stub").getAttribute("data-open-tab")!)).toEqual({ key: LISBON, seq: 1 });
    expect(JSON.parse(screen.getByTestId("chat-main-stub").getAttribute("data-windowed")!)).toEqual([SINTRA]);

    // Another window handed back is another request, so the chat shows it too.
    fireEvent.click(within(windowFor(SINTRA)).getByText("back to main"));
    await waitFor(() => expect(chatWindows()).toHaveLength(0));
    expect(JSON.parse(screen.getByTestId("chat-main-stub").getAttribute("data-open-tab")!)).toEqual({ key: SINTRA, seq: 2 });
  });

  it("asks whether the chat has suggested replies each time it opens, a tab's window open beside it or not", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    fireEvent.click(within(main).getByText("open lisbon"));
    await waitFor(() => expect(chatWindows()).toHaveLength(1));
    for (let round = 0; round < 2; round++) {
      fireEvent.click(within(main).getByText("close chat"));
      await waitFor(() => expect(main.getAttribute("data-open")).toBe("false"));
      const before = suggestionReads;
      dispatchOpenChat();
      await waitFor(() => expect(main.getAttribute("data-open")).toBe("true"));
      await waitFor(() => expect(suggestionReads).toBe(before + 1));
    }
    expect(chatWindows()).toHaveLength(1);
  });

  it("on a phone-size screen no tab counts as being in a window: none is drawn there", async () => {
    render(<ChromeDesktop />);
    const main = await screen.findByTestId("chat-main-stub");
    fireEvent.click(within(main).getByText("open lisbon"));
    await waitFor(() => expect(chatWindows()).toHaveLength(1));

    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(chatWindows()).toHaveLength(0));
    expect(JSON.parse(screen.getByTestId("chat-main-stub").getAttribute("data-windowed") ?? "[]")).toEqual([]);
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
