import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { rememberPhoneChatClosed } from "@/lib/mobile-chat-first";
import { dispatchOpenChat } from "@/lib/ui-events";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// The phone's home screen behind the full-screen chat: the keyboard and the
// address bar change the height there, and nothing under the chat may move.

let closeChat = () => {};
vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: (props: { onClose: () => void }) => { closeChat = props.onClose; return null; }, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const prefs = {
  desktop_apps: ["settings", "terminal"], icon_grid: { "desktop-settings": { row: 0, col: 0 }, "desktop-terminal": { row: 1, col: 0 } },
  installed_apps: ["solar-system"], installed_meta: { "solar-system": { name: "Solar System", color: "#0b1d3a", iconUrl: "", webappUrl: "/apps/solar-system/" } }, wp_live: "live:solar-system",
};
const size = (width: number, height: number) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
};
const resizeTo = (width: number, height: number) => act(() => { size(width, height); window.dispatchEvent(new Event("resize")); });

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  rememberPhoneChatClosed(true);
  size(390, 844);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => window.innerHeight);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: null } : { ok: true });
    if (url.includes("/setup-api/preferences")) return answer(read ? prefs : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); size(1024, 768); });

const icon = (id: string) => document.querySelector<HTMLElement>(`[data-desktop-icon-id="${id}"]`)!;
const places = () => [...document.querySelectorAll<HTMLElement>("[data-desktop-icon-id]")].map((el) => `${el.dataset.desktopIconId} ${el.style.left} ${el.style.top}`);
const live = () => document.querySelector('iframe[src*="live-wallpapers/solar-system"]');

async function home() {
  render(<ChromeDesktop />);
  await waitFor(() => expect(icon("desktop-terminal")).toBeTruthy());
  await waitFor(() => expect(live()).toBeTruthy());
}

describe("the phone's home screen behind the chat", () => {
  it("keeps its icons, its height and its peace while the keyboard comes and goes", async () => {
    await home();
    const before = places();
    act(() => dispatchOpenChat());
    const root = screen.getByTestId("desktop-root");
    expect(root.style.height).toBe("844px");
    expect(root.style.flexShrink).toBe("0");
    expect(live()).toBeNull();
    for (const height of [760, 508]) { resizeTo(390, height); expect(places()).toEqual(before); }
    expect(root.style.height).toBe("844px");

    // Closed with the keyboard still up: the home screen waits for it to go.
    act(() => closeChat());
    expect(places()).toEqual(before);
    resizeTo(390, 844);
    await waitFor(() => expect(root.style.height).toBe("100dvh"));
    expect(places()).toEqual(before);
    expect(live()).toBeTruthy();
  });

  it("follows the phone when it is turned, chat or not, and the height again once in sight", async () => {
    await home();
    const upright = places();
    act(() => dispatchOpenChat());
    resizeTo(740, 390);
    expect(places()).not.toEqual(upright);
    expect(screen.getByTestId("desktop-root").style.height).toBe("100dvh");
    resizeTo(390, 844);
    act(() => closeChat());
    resizeTo(390, 420);
    await waitFor(() => expect(places()).not.toEqual(upright));
  });

  it("does not fly its icons into place, until one is picked up", async () => {
    await home();
    expect(icon("desktop-terminal").style.transition).toBe("none");
    act(() => { icon("desktop-terminal").querySelector("button")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 10, clientY: 10 })); });
    expect(icon("desktop-terminal").style.transition).toContain("top");
  });
});
