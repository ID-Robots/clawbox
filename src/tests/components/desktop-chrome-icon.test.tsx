import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { apps } from "@/lib/desktop-apps";

// The Google Chrome icon in Monitor Mode (src/lib/desktop-chrome-client.ts).
// On the ClawBox Desktop session's own screen the icon is drawn whether or not
// the box has a Chrome to start: with one a click opens it exactly as before,
// without one the click raises a toast that says Chrome is not installed and
// how to get it — never the kiosk's own browser, never a dead icon. Every other
// desktop draws the same icon as a plain link: Google in a new tab, and the
// server never asked to start Chrome.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  default: () => null,
  CHAT_PANEL_GAP: 12,
}));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const OWNER = { username: "clawbox", isOwner: true, multiUser: false };
const CHROME_ICON = '[data-desktop-icon-id="desktop-chrome"]';

/**
 * What GET /setup-api/desktop/chrome answers (a promise holds the answer back,
 * an Error fails the request), what the POST answers, and the saved preferences.
 */
let status: unknown = { available: false };
let launch: { status: number; body: unknown } = { status: 200, body: { available: true, ok: true, survivesRestart: true } };
let prefs: unknown = {};
/** The owner-notice ring (`ui:pending-actions`) the desktop polls. */
let ring: unknown[] = [];
const GOOGLE_TAB = ["https://www.google.com/", "_blank", "noopener,noreferrer"];

/** The page's own address: jsdom's, or a laptop's on the LAN. */
const START_URL = window.location.href;
function loadFrom(url: string) {
  (globalThis as unknown as { jsdom: { reconfigure(o: { url: string }): void } }).jsdom.reconfigure({ url });
}

function answer(body: unknown, statusCode = 200) {
  return {
    ok: statusCode >= 200 && statusCode < 300,
    status: statusCode,
    headers: new Headers(),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/desktop/chrome")) {
      if ((init?.method ?? "GET").toUpperCase() === "POST") return answer(launch.body, launch.status);
      const body = await status;
      if (body instanceof Error) throw body;
      return answer(body);
    }
    if (url.includes("/setup-api/preferences")) return answer(prefs);
    if (url.includes("/setup-api/kv?key=ui:pending-actions")) return answer({ value: JSON.stringify(ring) });
    if (url.includes("/setup-api/users/me")) return answer(OWNER);
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  fetchStub = vi.mocked(fetch);
}

// The desktop wraps `fetch` while it is mounted (src/lib/session-expiry.ts),
// so the stub is read through its own reference.
let fetchStub = vi.mocked(fetch);

/** The POSTs that asked the server to start Chrome, by body. */
function launches(): unknown[] {
  return fetchStub.mock.calls
    .filter(([input, init]) => String(input).includes("/setup-api/desktop/chrome") && (init?.method ?? "GET").toUpperCase() === "POST")
    .map(([, init]) => JSON.parse(String(init?.body ?? "null")));
}

/** The `desktop_apps` the desktop wrote back after loading the saved layout. */
function writtenDesktopApps(): unknown {
  const write = fetchStub.mock.calls.find(([input, init]) =>
    String(input).includes("/setup-api/preferences") && init?.method === "POST" && String(init.body).includes("desktop_apps"));
  return write ? JSON.parse(String(write[1]!.body)).desktop_apps : undefined;
}

/** Every request to /setup-api/desktop/chrome, GET or POST. */
function chromeRequests(): number {
  return fetchStub.mock.calls.filter(([input]) => String(input).includes("/setup-api/desktop/chrome")).length;
}

/**
 * The icon, once the desktop's copy has loaded (a lazy chunk): until then
 * every label is its raw key, and so would the toast a click raises be.
 */
async function chromeIcon(): Promise<HTMLButtonElement> {
  await waitFor(() => expect(document.querySelector(`${CHROME_ICON} button`)).not.toBeNull());
  // No word boundary: textContent runs the labels together ("…Chromeapp.terminal").
  await waitFor(() => expect(document.body.textContent ?? "").not.toMatch(/app\.[a-z][A-Za-z]+/));
  return document.querySelector<HTMLButtonElement>(`${CHROME_ICON} button`)!;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let windowOpen: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  status = { available: false };
  launch = { status: 200, body: { available: true, ok: true, survivesRestart: true } };
  prefs = {};
  ring = [];
  // The desktop keeps its open windows in localStorage too; no case inherits another's.
  localStorage.clear();
  installFetch();
  windowOpen = vi.spyOn(window, "open").mockImplementation(() => null);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
});

afterEach(async () => {
  // The preference writer's debounced flush, so it lands in this case.
  await wait(650);
  windowOpen.mockRestore();
  vi.unstubAllGlobals();
  if (window.location.href !== START_URL) loadFrom(START_URL);
});

describe("the Google Chrome icon in Monitor Mode", () => {
  it("is drawn with no Chrome on the box, and a click says it is not installed and how to get it", async () => {
    status = { available: true, installed: false };
    launch = {
      status: 503,
      body: { available: true, installed: false, ok: false, error: "Google Chrome is not installed on this ClawBox", code: "not_installed" },
    };
    render(<ChromeDesktop />);
    const icon = await chromeIcon();
    expect(icon.textContent).toContain("Google Chrome");

    fireEvent.click(icon);
    // What is missing, and the one command that installs it.
    expect(await screen.findByText(/Google Chrome is not installed/)).toBeInTheDocument();
    expect(screen.getByText(/sudo bash install\.sh --step google_chrome_install/)).toBeInTheDocument();
    // Nothing opened in its place: the kiosk's own browser is not Chrome.
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("says the same when the server cannot be reached for an icon drawn as missing", async () => {
    status = { available: true, installed: false };
    render(<ChromeDesktop />);
    const icon = await chromeIcon();
    fetchStub.mockImplementation(async () => {
      throw new TypeError("Failed to fetch");
    });
    fireEvent.click(icon);
    expect(await screen.findByText(/Google Chrome is not installed/)).toBeInTheDocument();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("opens Chrome exactly as before when it is installed — no toast, no fallback window", async () => {
    status = { available: true, installed: true };
    render(<ChromeDesktop />);
    fireEvent.click(await chromeIcon());
    await waitFor(() => expect(launches()).toEqual([{}]));
    await wait(50);
    expect(screen.queryByText(/Google Chrome is not installed/)).toBeNull();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("opens a Chrome installed since the page loaded, on the next click", async () => {
    status = { available: true, installed: false };
    render(<ChromeDesktop />);
    fireEvent.click(await chromeIcon());
    await waitFor(() => expect(launches()).toEqual([{}]));
    await wait(50);
    expect(screen.queryByText(/Google Chrome is not installed/)).toBeNull();
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("does not call a Chrome installed since the page loaded 'not installed' when it fails to start", async () => {
    status = { available: true, installed: false };
    launch = {
      status: 500,
      body: { available: true, ok: false, error: "Google Chrome could not be started: EACCES", code: "launch_failed" },
    };
    render(<ChromeDesktop />);
    fireEvent.click(await chromeIcon());
    // The ordinary fallback for a launch that failed, as for an icon drawn as installed.
    await waitFor(() => expect(windowOpen).toHaveBeenCalledWith("https://www.google.com/", "_blank", "noopener"));
    expect(screen.queryByText(/Google Chrome is not installed/)).toBeNull();
  });

  it("is a plain link on the box's screen while the session cannot open Chrome: Google in a new tab, no POST", async () => {
    status = { available: false };
    render(<ChromeDesktop />);
    const icon = await chromeIcon();
    expect(icon.textContent).toContain("Google Chrome");
    fireEvent.click(icon);
    await waitFor(() => expect(windowOpen).toHaveBeenCalledWith(...GOOGLE_TAB));
    await wait(50);
    expect(launches()).toEqual([]);
    expect(screen.queryByText(/Google Chrome is not installed/)).toBeNull();
  });

  it("is a link too when the server cannot be asked", async () => {
    status = new TypeError("Failed to fetch");
    render(<ChromeDesktop />);
    fireEvent.click(await chromeIcon());
    await waitFor(() => expect(windowOpen).toHaveBeenCalledWith(...GOOGLE_TAB));
    expect(launches()).toEqual([]);
  });

  it("off the box's screen (a laptop or a phone on the LAN) is a link that never asks the server about Chrome", async () => {
    loadFrom("http://192.0.2.20/");
    // What the session's own screen would be told; this page does not ask.
    status = { available: true, installed: true };
    render(<ChromeDesktop />);
    fireEvent.click(await chromeIcon());
    await waitFor(() => expect(windowOpen).toHaveBeenCalledWith(...GOOGLE_TAB));
    await wait(50);
    expect(chromeRequests()).toBe(0);
  });

  it("on the box's screen draws nothing until the server has answered — never the link first", async () => {
    let release: (body: unknown) => void = () => {};
    status = new Promise((resolve) => { release = resolve; });
    render(<ChromeDesktop />);
    await waitFor(() => expect(chromeRequests()).toBe(1));
    await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="desktop-files"] button')).not.toBeNull());
    await wait(100);
    expect(document.querySelector(CHROME_ICON)).toBeNull();

    release({ available: true, installed: true });
    fireEvent.click(await chromeIcon());
    await waitFor(() => expect(launches()).toEqual([{}]));
    expect(windowOpen).not.toHaveBeenCalled();
  });

  // A layout saved on 4.3 or later holds "chrome" (the hidden app was only left
  // out of the drawing, never out of `desktop_apps`). One saved before 4.3
  // lacks it, and its first 4.3 load counted it as offered all the same; the
  // re-offer at shed version 2 puts it on the grid once
  // (DESKTOP_APPS_REOFFER_BY_VERSION in page.tsx).
  const ALL_KNOWN = apps.map((a) => a.id);
  it.each([
    ["saved on 4.3 or later", { desktop_apps: ["settings", "files", "chrome"], desktop_apps_known: ALL_KNOWN, desktop_apps_shed: 1, icon_grid: { "desktop-settings": { row: 0, col: 0 }, "desktop-files": { row: 1, col: 0 } } }],
    ["saved before 4.3 and loaded on it since", { desktop_apps: ["settings", "files"], desktop_apps_known: ALL_KNOWN, desktop_apps_shed: 1 }],
    ["saved before 4.3 and not loaded since", { desktop_apps: ["settings", "files"], desktop_apps_shed: 1 }],
  ])("is drawn on a desktop with a layout %s", async (_, saved) => {
    prefs = saved;
    status = { available: false };
    render(<ChromeDesktop />);
    // The loaded layout is the one drawn: the desktop writes it back once
    // applied, the saved list as it was and any new built-in after it.
    await waitFor(() => expect(writtenDesktopApps()).toContain("chrome"), { timeout: 5_000 });
    expect((writtenDesktopApps() as string[]).slice(0, saved.desktop_apps.length)).toEqual(saved.desktop_apps);
    fireEvent.click(await chromeIcon());
    await waitFor(() => expect(windowOpen).toHaveBeenCalledWith(...GOOGLE_TAB));
  });

  it("stays off a desktop whose owner removed it after the re-offer", async () => {
    prefs = { desktop_apps: ["settings", "files"], desktop_apps_known: ALL_KNOWN, desktop_apps_shed: 2 };
    status = { available: false };
    render(<ChromeDesktop />);
    // The saved layout is drawn: the default grid's Terminal is gone from it.
    await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="desktop-files"] button')).not.toBeNull());
    await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="desktop-terminal"]')).toBeNull());
    await wait(100);
    expect(document.querySelector(CHROME_ICON)).toBeNull();
  });

  // The agent's `ui_open_app chrome` reaches every open desktop through the
  // ring. Files, pushed after it, shows the poll has handled the Chrome entry.
  it.each([
    ["the session's own screen opens the native window", null, [{}]],
    ["a desktop off loopback opens nothing: its icon is a link, not one for a poll to pop up", "http://192.0.2.20/", []],
  ])("on an agent's Chrome open, %s", async (_, url, expected) => {
    if (url) loadFrom(url);
    status = { available: true, installed: true };
    render(<ChromeDesktop />);
    await chromeIcon();
    expect(screen.queryByTestId("chrome-window-files")).toBeNull();
    ring = [
      { id: "open-chrome", ts: Date.now(), type: "open_app", appId: "chrome" },
      { id: "open-files", ts: Date.now(), type: "open_app", appId: "files" },
    ];
    expect(await screen.findByTestId("chrome-window-files", {}, { timeout: 6_000 })).toBeInTheDocument();
    await waitFor(() => expect(launches()).toEqual(expected));
    await wait(50);
    expect(launches()).toEqual(expected);
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it("on an agent's Chrome open, the box's screen whose icon is a link opens nothing: no Google tab, no POST", async () => {
    status = new TypeError("Failed to fetch");
    render(<ChromeDesktop />);
    await chromeIcon();
    ring = [
      { id: "open-chrome", ts: Date.now(), type: "open_app", appId: "chrome" },
      { id: "open-files", ts: Date.now(), type: "open_app", appId: "files" },
    ];
    expect(await screen.findByTestId("chrome-window-files", {}, { timeout: 6_000 })).toBeInTheDocument();
    await wait(50);
    expect(launches()).toEqual([]);
    expect(windowOpen).not.toHaveBeenCalled();
  });

  it.each([undefined, "window", "iframe", false])("replaces a live manifest default while preserving explicit owner launch=%j", async ownerLaunch => {
    prefs = {
      installed_apps: ["review-app"],
      installed_meta: { "review-app": {
        name: "Before registration", color: "#f97316", iconUrl: "", webappUrl: "/apps/review-app/",
        manifestLaunch: "window", public: false,
        ...(ownerLaunch !== undefined ? { launch: ownerLaunch } : {}),
      } },
    };
    render(<ChromeDesktop />);
    await chromeIcon();
    const icon = () => document.querySelector<HTMLButtonElement>('[data-desktop-icon-id="review-app"] button')!;
    await waitFor(() => expect(icon()).not.toBeNull());
    fireEvent.click(icon());
    if (ownerLaunch === undefined || ownerLaunch === "window") {
      await waitFor(() => expect(windowOpen).toHaveBeenCalledWith(new URL("/apps/review-app/", window.location.href).href, "_blank", "noopener,noreferrer"));
    } else {
      expect(await screen.findByTestId("chrome-window-installed-review-app")).toBeInTheDocument();
      fireEvent.click(screen.getByTestId("chrome-window-installed-review-app").querySelector('[aria-label="Close"]')!);
      expect(windowOpen).not.toHaveBeenCalled();
    }
    windowOpen.mockClear();
    ring = [{ id: "register-review", ts: Date.now(), type: "register_webapp", appId: "review-app", name: "After registration", url: "/apps/review-app/" }];
    await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="review-app"]')?.textContent).toContain("After registration"), { timeout: 6_000 });
    fireEvent.click(icon());
    if (ownerLaunch === "window") {
      await waitFor(() => expect(windowOpen).toHaveBeenCalledWith(new URL("/apps/review-app/", window.location.href).href, "_blank", "noopener,noreferrer"));
    } else {
      expect(await screen.findByTestId("chrome-window-installed-review-app")).toBeInTheDocument();
      expect(windowOpen).not.toHaveBeenCalled();
    }
  });
});
