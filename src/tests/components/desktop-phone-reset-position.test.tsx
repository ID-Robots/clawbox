import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { phoneCellsKey } from "@/lib/phone-icon-grid";

// TASK-3302: an icon dragged on the phone stands in its own cell, kept in this
// browser. "Reset position" puts it back: it forgets that cell too, in the
// page and in storage, so the icon takes the first free cell again — and
// stays there after a reload.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

const prefs = {
  desktop_apps: ["settings", "files"],
  icon_grid: { "desktop-settings": { row: 0, col: 0 }, "desktop-files": { row: 1, col: 0 } },
};

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/setup-api/desktop/state")) return answer(method === "PUT" ? { ok: true } : { user: "clawbox", state: null });
    if (url.includes("/setup-api/preferences")) return answer(method === "GET" ? prefs : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

describe("Reset position on the phone", () => {
  it("forgets the icon's own phone cell, in the page and in storage", async () => {
    // A phone drop keeps every icon's cell; Files was dragged to the fourth
    // row, second column. Upright (390x844) the home screen is pages of four
    // columns and six rows, each cell a share of its page (TASK-3386).
    window.localStorage.setItem(phoneCellsKey("clawbox"), JSON.stringify({
      cols: 4,
      cells: { "desktop-settings": { row: 0, col: 0 }, "desktop-chrome": { row: 0, col: 1 }, "desktop-files": { row: 3, col: 1 } },
    }));
    render(<ChromeDesktop />);
    const files = () => document.querySelector<HTMLElement>('[data-desktop-icon-id="desktop-files"]');
    await waitFor(() => expect(files()?.style.top).toBe("50%"));
    expect(files()!.style.left).toBe("25%");

    fireEvent.contextMenu(files()!.firstElementChild ?? files()!, { clientX: 200, clientY: 400 });
    fireEvent.click(await screen.findByText("Reset position"));

    // Back in the first free cell, after Settings and Chrome.
    await waitFor(() => expect(files()!.style.top).toBe("0%"));
    expect(files()!.style.left).toBe("50%");
    const kept = JSON.parse(window.localStorage.getItem(phoneCellsKey("clawbox")) ?? "null") as { cells: Record<string, unknown> } | null;
    expect(kept?.cells).toEqual({ "desktop-settings": { row: 0, col: 0 }, "desktop-chrome": { row: 0, col: 1 } });
  });
});
