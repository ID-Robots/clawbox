import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { snapshotDesktop, type DesktopState } from "@/lib/desktop-state";
import { resetMobileBackForTests } from "@/lib/mobile-back";
import { PHONE_WINDOW_LAYER } from "@/lib/notice-layer";
import { resetPhoneSnapshotsForTests } from "@/components/PhoneRecents";
import { CHAT_ATTACH_EVENT, CHAT_MESSAGE_EVENT, OPEN_CHAT_EVENT } from "@/lib/ui-events";

// TASK-3949: every full-screen app on a phone has the bar's strip under it —
// Back, the Home handle, the open-apps button — but the chat was drawn over
// the bar and the bar never took its strip form for it. The desktop and the
// chat are the real ones here; only the box behind them is stubbed.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/SettingsApp", () => ({ default: () => <div data-testid="settings-app-stub" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

/** A gateway that connects and has an empty conversation. */
class FakeGatewayWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  constructor(public url: string) {
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "test-nonce" } }), 0);
  }
  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string };
    if (frame.type !== "req") return;
    const payload = frame.method === "connect"
      ? { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } }
      : { messages: [] };
    setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), 0);
  }
  close() { this.readyState = FakeGatewayWs.CLOSED; }
  addEventListener() {}
  removeEventListener() {}
  private emit(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent); }
}

let saved: DesktopState | null = null;
let transcribes = false;

beforeEach(() => {
  transcribes = false;
  resetHarnessCache();
  _resetSessionUserForTest();
  resetMobileBackForTests();
  resetPhoneSnapshotsForTests();
  window.localStorage.clear();
  saved = snapshotDesktop([
    { id: "settings-1", appId: "settings", zIndex: 100, minimized: false, x: 0, y: 0, width: 360, height: 700 },
  ], { savedAt: 1 });
  Object.defineProperty(window, "innerWidth", { value: 360, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("WebSocket", FakeGatewayWs);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: saved } : { ok: true });
    if (url.includes("/setup-api/preferences")) return answer(read ? { desktop_apps: ["settings", "files"] } : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (url.includes("/setup-api/chat/model")) return answer({ options: [], activeOptionId: "" });
    if (transcribes && url.includes("/setup-api/chat/capabilities")) return answer({ harness: "openclaw", facts: { hasClawaiToken: true, hermesSupportsImages: false } });
    if (url.includes("/setup-api/gateway/ws-config")) return answer({ wsUrl: "ws://127.0.0.1:1/gw", token: "test-token" });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("portrait"), media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

const bar = () => document.querySelector<HTMLElement>("[data-mascot-ground]")!;

/** The phone's desktop as it was saved — Settings on screen — and the chat opened over it. */
async function openChat() {
  render(<ChromeDesktop />);
  await screen.findByTestId(saved ? "mobile-app-window" : "phone-home-pages");
  act(() => { window.dispatchEvent(new Event(OPEN_CHAT_EVENT)); });
  return screen.findByTestId("chat-popup");
}

/** Opens Recents from the strip and returns its cards, by the id each stands for. */
async function recents() {
  fireEvent.click(screen.getByTestId("shelf-recents-button"));
  await screen.findByTestId("phone-recents");
  return screen.getAllByTestId("phone-recents-card").map((card) => ({ id: card.dataset.windowId, card }));
}

describe("the phone's strip under the main chat", () => {
  it("is the app strip while the chat is open, over the chat, which leaves room for it", async () => {
    // No app behind it: the chat alone is what asks for the strip.
    saved = null;
    const chat = await openChat();
    expect(screen.getByTestId("shelf-phone-nav")).toHaveAttribute("data-compact", "true");
    for (const id of ["shelf-back-button", "shelf-home-handle", "shelf-recents-button"]) expect(screen.getByTestId(id)).toBeInTheDocument();
    // The strip's height is exactly what the chat keeps free, as an app window does.
    expect(bar().style.height).toBe("calc(20px + env(safe-area-inset-bottom))");
    expect(chat.style.paddingBottom).toBe("calc(20px + env(safe-area-inset-bottom))");
    expect(Number(chat.style.zIndex)).toBeLessThan(Number(bar().style.zIndex));
    expect(Number(chat.style.zIndex)).toBeGreaterThan(PHONE_WINDOW_LAYER);
  });

  it("Back closes the chat's own menu first, then the chat, and the app behind it stays", async () => {
    await openChat();
    fireEvent.click(await screen.findByTestId("chat-phone-menu-button"));
    expect(screen.getByRole("dialog", { name: "Menu" })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("shelf-back-button"));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Menu" })).toBeNull());
    expect(screen.getByTestId("chat-popup")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("shelf-back-button"));
    await waitFor(() => expect(screen.queryByTestId("chat-popup")).toBeNull());
    expect(screen.getByTestId("settings-app-stub")).toBeInTheDocument();
  });

  it("Home shows the home screen, and the chat opened again still holds the unsent text", async () => {
    await openChat();
    const box = await screen.findByRole("textbox");
    await waitFor(() => expect(box).toBeEnabled());
    fireEvent.change(box, { target: { value: "not sent yet" } });
    fireEvent.click(screen.getByTestId("shelf-home-handle"));
    await waitFor(() => expect(screen.queryByTestId("chat-popup")).toBeNull());
    expect(screen.queryByTestId("mobile-app-window")).toBeNull();
    // Upright the home screen's bar is the dock (TASK-3946), and the chat is one of its apps.
    expect(bar().style.height).toBe("calc(80px + env(safe-area-inset-bottom))");
    fireEvent.click(screen.getByTestId("phone-dock-clawbox"));
    expect(await screen.findByRole("textbox")).toHaveValue("not sent yet");
  });

  it("Recents stands over the open chat with its card in front, and a tap on it returns to the same chat", async () => {
    const chat = await openChat();
    const cards = await recents();
    expect(cards.map((c) => c.id)).toEqual(["chat", "settings-1"]);
    expect(cards[0].card).toHaveTextContent("Chat");
    // A picture of the chat, not the placeholder.
    expect(within(cards[0].card).queryByTestId("phone-recents-placeholder")).toBeNull();
    expect(Number(screen.getByTestId("phone-recents").style.zIndex)).toBeGreaterThan(Number(chat.style.zIndex));
    // Escape leaves the overview, not the chat under it.
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("phone-recents")).toBeNull());
    expect(screen.getByTestId("chat-popup")).toBe(chat);

    fireEvent.click(within((await recents())[0].card).getByTestId("phone-recents-switch"));
    await waitFor(() => expect(screen.queryByTestId("phone-recents")).toBeNull());
    expect(screen.getByTestId("chat-popup")).toBe(chat);
  });

  it("closes the chat with its card, and gets it out of the way of another app's", async () => {
    await openChat();
    fireEvent.click(within((await recents())[0].card).getByTestId("phone-recents-close"));
    await waitFor(() => expect(screen.queryByTestId("chat-popup")).toBeNull());
    expect(screen.getAllByTestId("phone-recents-card").map((c) => c.dataset.windowId)).toEqual(["settings-1"]);

    // Opened while the overview is up, the chat comes in front of it.
    act(() => { window.dispatchEvent(new Event(OPEN_CHAT_EVENT)); });
    await screen.findByTestId("chat-popup");
    expect(screen.queryByTestId("phone-recents")).toBeNull();
    // So does one that was open under the overview all along, for every way of asking for it.
    for (const event of [OPEN_CHAT_EVENT, CHAT_MESSAGE_EVENT, CHAT_ATTACH_EVENT]) {
      await recents();
      act(() => { window.dispatchEvent(new CustomEvent(event, { detail: {} })); });
      await waitFor(() => expect(screen.queryByTestId("phone-recents")).toBeNull());
      expect(screen.getByTestId("chat-popup")).toBeInTheDocument();
    }

    fireEvent.click(within((await recents())[1].card).getByTestId("phone-recents-switch"));
    await waitFor(() => expect(screen.queryByTestId("chat-popup")).toBeNull());
    expect(screen.queryByTestId("phone-recents")).toBeNull();
    expect(screen.getByTestId("settings-app-stub")).toBeInTheDocument();
  });

  it("opening Recents stops a recording in the chat under it", async () => {
    const stop = vi.fn();
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop }] }) } });
    vi.stubGlobal("MediaRecorder", class {
      static isTypeSupported = () => true;
      state = "inactive";
      start() { this.state = "recording"; }
      stop() { this.state = "inactive"; }
    });
    transcribes = true;
    await openChat();
    const record = await screen.findByTestId("voice-record");
    await waitFor(() => expect(record).toBeEnabled());
    fireEvent.click(record);
    await screen.findByTestId("voice-stop");
    await recents();
    await waitFor(() => expect(stop).toHaveBeenCalled());
    expect(screen.getByTestId("chat-popup")).toBeInTheDocument();
    expect(screen.queryByTestId("voice-stop")).toBeNull();
    Reflect.deleteProperty(navigator, "mediaDevices");
  });

  it("with the on-screen keyboard up the chat ends on the keyboard, over the strip", async () => {
    const view = Object.assign(new EventTarget(), { height: 800, offsetTop: 0, scale: 1 });
    vi.stubGlobal("visualViewport", view);
    vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(800);
    const chat = await openChat();
    const resize = (over: Partial<typeof view>) => act(() => { Object.assign(view, over); view.dispatchEvent(new Event("resize")); });

    resize({ height: 500 });
    expect(chat.style.paddingBottom).toBe("300px");
    // Where the rest does not fit, it is the top that gives way.
    expect(chat.style.justifyContent).toBe("flex-end");
    expect(Number(chat.style.zIndex)).toBeGreaterThan(Number(bar().style.zIndex));
    // Zoomed in, it ends where the part on screen does.
    resize({ height: 250, scale: 2, offsetTop: 200 });
    expect(chat.style.paddingBottom).toBe("350px");
    resize({ offsetTop: 0 });
    resize({ height: 500, scale: 1 });
    // The browser panned the page up behind the keyboard: only what is still covered.
    resize({ offsetTop: 300 });
    expect(chat.style.paddingBottom).toBe("0px");

    resize({ height: 800, offsetTop: 0 });
    expect(chat.style.paddingBottom).toBe("calc(20px + env(safe-area-inset-bottom))");
    expect(Number(chat.style.zIndex)).toBeLessThan(Number(bar().style.zIndex));
    // A pinch-zoom shows less of the page too, and is no keyboard.
    resize({ height: 400, scale: 2 });
    expect(chat.style.paddingBottom).toBe("calc(20px + env(safe-area-inset-bottom))");
  });
});
