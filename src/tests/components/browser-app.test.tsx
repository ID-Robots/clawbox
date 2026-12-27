import type { ReactNode } from "react";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@/tests/helpers/test-utils";
import BrowserApp from "@/components/BrowserApp";
import { resetHarnessCache } from "@/lib/client-harness";
import { resetBrowserAutoLaunch } from "@/lib/browser-auto-launch";

/**
 * The Browser app's three faces and its one-click launch.
 *
 * The app IS the browser now: the home face shows the device's screen and
 * starts Chromium if it is not running. The cards it used to be live in the
 * settings page (browser-settings-panel.test.tsx) and the wizard
 * (browser-setup-wizard.test.tsx); what is pinned here is which face appears,
 * when the automatic launch fires, and — just as important — when it does not.
 */

vi.mock("@/lib/i18n", () => ({
  useT: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      const table: Record<string, string> = {
        "browser.checkingStatus": "Checking browser status...",
        "browser.title": "Browser Integration",
        "browser.openSettings": "Settings",
        "browser.back": "Back",
        "browser.openBrowser": "Open Browser",
        "browser.opening": "Opening...",
        "browser.closeBrowser": "Close Browser",
        "browser.openInVNC": "Open in VNC",
        "browser.startingChromium": "Starting Chromium…",
        "browser.moveBrowsing": "Move it here",
        "browser.chromiumRequired": "Chromium is required.",
        "browser.errorNotServiceSafe": "Only the snap build is installed.",
        "browser.settings.notRunning": "Not running",
        "browser.settings.runningPid": `Running · PID ${params?.pid ?? ""}`,
        "browser.agentHeadlessMessage": "The assistant is browsing in its own background browser.",
      };
      return table[key] ?? key;
    },
  }),
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

// The home face mounts the real VNCApp, which dynamically imports noVNC.
vi.mock("@novnc/novnc", () => ({
  default: class {
    disconnect = vi.fn();
    // The screen connects as soon as somebody listens for it: Paste waits for a screen to paste to.
    addEventListener = vi.fn((type: string, heard: () => void) => { if (type === "connect") setTimeout(heard, 0); });
    removeEventListener = vi.fn();
    sendKey = vi.fn();
    focus = vi.fn();
    blur = vi.fn();
    constructor(target: HTMLElement) { target.appendChild(document.createElement("canvas")); }
  },
}));

const json = (body: unknown) => ({
  ok: true,
  status: 200,
  redirected: false,
  url: "http://localhost/",
  json: async (): Promise<unknown> => body,
});

/**
 * Serve each route its own answer, so a test can describe a whole device
 * rather than one endpoint — the app reads four of them (the manage status,
 * the harness, the VNC screen and, on a write, the setup route).
 */
function stubDevice(status: Record<string, unknown>, harness = "openclaw") {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    void init;
    const url = String(input);
    if (url.includes("/setup-api/harness/active")) return json({ active: harness, edition: harness });
    if (url.includes("/setup-api/browser/manage")) return json(status);
    if (url.includes("/setup-api/browser/setup")) return json({ setupComplete: true, autoOpen: true, startUrl: "https://www.google.com" });
    if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
    return json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const READY_STATUS = {
  chromium: { installed: true, path: "/usr/bin/chromium-browser", version: "Chromium 146", serviceSafe: true },
  browser: { running: true, pid: 4242, cdpReady: true },
  enabled: true,
  cdpPort: 18800,
  setupComplete: true,
  autoOpen: true,
  startUrl: "https://www.google.com",
};

const postedActions = (fetchMock: ReturnType<typeof stubDevice>) =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url).includes("/setup-api/browser/manage") && (init as RequestInit | undefined)?.method === "POST")
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)).action);

describe("BrowserApp", () => {
  beforeEach(() => {
    // The harness lookup is cached for the document's lifetime; without this a
    // later test would be answered from an earlier test's device.
    resetHarnessCache();
    // The automatic launch belongs to the desktop session rather than to a
    // mount (that is what the minimize test below is about), and a fact that
    // outlives a mount outlives a test too — every test here opens a fresh
    // desktop.
    resetBrowserAutoLaunch();
    stubDevice(READY_STATUS);
  });

  it("shows the device's screen, not a panel of steps", async () => {
    const { findByTestId, queryByRole } = render(<BrowserApp />);

    expect(await findByTestId("browser-close")).toBeInTheDocument();
    expect(await findByTestId("browser-state")).not.toHaveTextContent(/PID|4242/);
    // The install/link cards moved to the settings page.
    expect(queryByRole("button", { name: /Install Chromium/i })).toBeNull();
  });

  it("opens the Remote Desktop window on request", async () => {
    const onOpenApp = vi.fn();
    const { findByTestId } = render(<BrowserApp onOpenApp={onOpenApp} />);

    fireEvent.click(await findByTestId("browser-open-vnc"));
    expect(onOpenApp).toHaveBeenCalledWith("vnc");
  });

  it("starts Chromium by itself when the app opens on a stopped browser", async () => {
    const fetchMock = stubDevice({ ...READY_STATUS, browser: { running: false, cdpReady: false } });
    render(<BrowserApp />);

    await waitFor(() => expect(postedActions(fetchMock)).toEqual(["open-browser"]));
  });

  it("says what it is doing while the launch is in flight", async () => {
    // The real route blocks for up to fifteen seconds; a POST that never
    // settles is what that looks like from here.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/setup-api/harness/active")) return json({ active: "openclaw", edition: "openclaw" });
      if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
      if (url.includes("/setup-api/browser/manage") && init?.method === "POST") return new Promise(() => {});
      return json({ ...READY_STATUS, browser: { running: false, cdpReady: false } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { findByTestId } = render(<BrowserApp />);

    expect(await findByTestId("browser-starting-pill")).toHaveTextContent("Starting Chromium…");
  });

  it("launches once, however many times the status is re-read", async () => {
    const fetchMock = stubDevice({ ...READY_STATUS, browser: { running: false, cdpReady: false } });
    render(<BrowserApp />);

    await waitFor(() => expect(postedActions(fetchMock)).toEqual(["open-browser"]));
    await new Promise((r) => setTimeout(r, 60));
    expect(postedActions(fetchMock)).toEqual(["open-browser"]);
  });

  /**
   * A mount is not an opening. ChromeWindow unmounts a minimized window's
   * children, so the guard that says "this window has had its go" cannot live
   * on the component: restoring a minimized Browser window used to start
   * Chromium again on the device's own screen.
   */
  it("does not start Chromium again when a minimized window is restored", async () => {
    const fetchMock = stubDevice({ ...READY_STATUS, browser: { running: false, cdpReady: false } });
    const first = render(<BrowserApp />);
    await waitFor(() => expect(postedActions(fetchMock)).toEqual(["open-browser"]));

    // Minimize (the desktop drops the children) and restore (they mount anew).
    first.unmount();
    const second = render(<BrowserApp />);

    await second.findByTestId("browser-state");
    await new Promise((r) => setTimeout(r, 60));
    expect(postedActions(fetchMock)).toEqual(["open-browser"]);
  });

  /**
   * And the case that made it matter: the owner closed the browser by hand.
   * A window that re-opened it on the next restore would be overruling them
   * on the appliance's own screen.
   */
  it("never re-opens a browser the owner closed, however often the window comes back", async () => {
    let running = true;
    const posted: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/setup-api/harness/active")) return json({ active: "openclaw", edition: "openclaw" });
      if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
      if (url.includes("/setup-api/browser/manage") && init?.method === "POST") {
        const action = String(JSON.parse(String(init.body)).action);
        posted.push(action);
        running = action === "open-browser";
        return json({ ok: true });
      }
      if (url.includes("/setup-api/browser/manage")) {
        return json({ ...READY_STATUS, browser: { running, cdpReady: running, pid: 4242 } });
      }
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    const first = render(<BrowserApp />);
    fireEvent.click(await first.findByTestId("browser-close"));
    await waitFor(() => expect(posted).toEqual(["close-browser"]));

    first.unmount();
    const second = render(<BrowserApp />);

    // The strip offers the launch by hand, and nothing was posted behind it.
    await second.findByTestId("browser-open");
    await new Promise((r) => setTimeout(r, 60));
    expect(posted).toEqual(["close-browser"]);
  });

  it("does not launch when the owner switched that off", async () => {
    const fetchMock = stubDevice({ ...READY_STATUS, browser: { running: false, cdpReady: false }, autoOpen: false });
    const { findByTestId } = render(<BrowserApp />);

    await findByTestId("browser-open");
    expect(postedActions(fetchMock)).toEqual([]);
  });

  /**
   * `open-browser` terminates the headless browser holding the CDP port. That
   * is fair when a person presses the button and not fair as a side effect of
   * the agent's own `ui_open_app("browser")`, so the window offers the action
   * instead of taking it.
   */
  it("does not take the browser away from the agent by itself", async () => {
    const fetchMock = stubDevice({
      ...READY_STATUS,
      browser: { running: false, cdpReady: true, agentBrowsing: true },
    });
    const { findByTestId } = render(<BrowserApp />);

    const move = await findByTestId("browser-move-browsing");
    expect(postedActions(fetchMock)).toEqual([]);

    fireEvent.click(move);
    await waitFor(() => expect(postedActions(fetchMock)).toEqual(["open-browser"]));
  });

  it("does not try to launch a Chromium a system service cannot start", async () => {
    const fetchMock = stubDevice({
      ...READY_STATUS,
      chromium: { installed: true, path: "/snap/bin/chromium", serviceSafe: false },
      browser: { running: false, cdpReady: false },
    });
    const { findByTestId } = render(<BrowserApp />);

    expect(await findByTestId("browser-cannot-run")).toHaveTextContent("Only the snap build is installed.");
    expect(postedActions(fetchMock)).toEqual([]);
  });

  it("shows the wizard until the owner has been through it, and never auto-launches under it", async () => {
    const fetchMock = stubDevice({
      ...READY_STATUS,
      browser: { running: false, cdpReady: false },
      setupComplete: false,
    });
    const { findByTestId, queryByTestId } = render(<BrowserApp />);

    expect(await findByTestId("browser-wizard")).toBeInTheDocument();
    expect(queryByTestId("browser-state")).toBeNull();
    expect(postedActions(fetchMock)).toEqual([]);
  });

  it("keeps the browser screen when the flag is absent on an already-working box", async () => {
    const { setupComplete, ...noFlag } = READY_STATUS;
    void setupComplete;
    stubDevice(noFlag);
    const { findByTestId, queryByTestId } = render(<BrowserApp />);

    await findByTestId("browser-state");
    expect(queryByTestId("browser-wizard")).toBeNull();
  });

  it("stops polling fast for a Chromium that came up but never bound its port", async () => {
    // "Starting" also means "a process exists that has not bound its port",
    // and that state can last for the life of the window. The manage route
    // spawns `chromium --version` and walks the process table on every read,
    // so the launch cadence must expire rather than become the standing one.
    const fetchMock = stubDevice({ ...READY_STATUS, browser: { running: true, pid: 4242, cdpReady: false } });
    const reads = () => fetchMock.mock.calls.filter(
      ([url, init]) => String(url).includes("/setup-api/browser/manage")
        && (init as RequestInit | undefined)?.method !== "POST",
    ).length;

    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<BrowserApp />);
      await vi.waitFor(() => expect(reads()).toBeGreaterThan(0));
      await vi.advanceTimersByTimeAsync(30_000);
      // 1.5 s apart while the launch is being followed.
      expect(reads()).toBeGreaterThan(10);

      // Past the window the launch earns, the cadence is the idle one: five
      // seconds, so half a minute is a handful of reads rather than twenty.
      await vi.advanceTimersByTimeAsync(30_000);
      const settled = reads();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads() - settled).toBeLessThan(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries ONE header: the state, Close, Paste, Full screen and Settings in a row, and no title bar above it", async () => {
    const { findByTestId, queryByText, getByTestId } = render(<BrowserApp />);
    const header = await findByTestId("browser-header");
    for (const id of ["browser-state", "browser-close", "browser-paste", "browser-open-vnc", "browser-open-settings"]) {
      expect(header.contains(getByTestId(id)), id).toBe(true);
    }
    // The title bar repeated the window's own title; it is gone.
    expect(queryByText("Browser Integration")).toBeNull();
    // The paste button no longer floats over the screen.
    expect(document.querySelectorAll('[title="vnc.pasteToRemote"]')).toHaveLength(1);
  });

  it("lets the header WRAP, so a phone can still reach Settings", async () => {
    const { findByTestId } = render(<BrowserApp />);
    const header = await findByTestId("browser-header");
    // Held to one line these five controls measure 556 px, and the app's frame
    // on a phone is 390 px of `overflow-hidden` with nothing scrollable in
    // between: Open in VNC was cut in half and Settings — the reason the
    // settings live in this app at all — was off the screen entirely.
    expect(header).toHaveClass("br-top");
    const css = readFileSync("src/components/browser/browser.css", "utf8");
    expect(css).toMatch(/\.br-top \{[^}]*flex-wrap: wrap/);
    expect(css).toMatch(/\.br-do \{[^}]*flex-wrap: wrap/);
  });

  /**
   * The x64 laptop test (2026-11-10): the header said "● Running · PID
   * 1339876" beside four 44 px buttons. A PID is nothing an owner acts on, and
   * the buttons were a phone's touch size on a 1150 px window. The header now
   * says one word while the browser simply runs, its buttons are the kit's small
   * ones, and the ones that drop their label on a narrow window are
   * still named — by aria-label and title — for a screen reader and a hover.
   */
  it("shows no PID for a running browser, and compact, named buttons", async () => {
    const { findByTestId, getByTestId } = render(<BrowserApp />);
    const header = await findByTestId("browser-header");
    await findByTestId("browser-close");
    expect(document.body.textContent ?? "").not.toMatch(/PID|4242/);

    const buttons = Array.from(header.querySelectorAll("button"));
    expect(buttons.map((b) => b.dataset.testid)).toEqual(["browser-close", "browser-paste", "browser-open-vnc", "browser-open-settings"]);
    for (const button of buttons) {
      expect(button, button.dataset.testid).toHaveAccessibleName();
      // The kit's small button: compact on a desktop, a finger's size on a phone.
      expect(button, button.dataset.testid).toHaveAttribute("data-small");
    }
    expect(getByTestId("browser-close")).toHaveAccessibleName("Close Browser");
    // The three that go icon-only on a narrow window keep their names.
    for (const [id, name] of [["browser-paste", "vnc.pasteToRemote"], ["browser-open-vnc", "Open in VNC"], ["browser-open-settings", "Settings"]]) {
      expect(getByTestId(id), id).toHaveAccessibleName(name);
      expect(getByTestId(id), id).toHaveAttribute("aria-label", name);
      expect(getByTestId(id), id).toHaveAttribute("title", name);
    }

    fireEvent.click(getByTestId("browser-open-settings"));
    const back = await findByTestId("browser-settings-back");
    // Back says where it goes: the app's own name.
    expect(back).toHaveAccessibleName(/app\.browser/);
  });

  it("says that the browser is closed, over the screen, with one button that opens it", async () => {
    stubDevice({ ...READY_STATUS, browser: { running: false, cdpReady: false }, autoOpen: false });
    const { findByTestId, findByRole, queryByTestId } = render(<BrowserApp />);
    const open = await findByTestId("browser-open");
    expect(open).toHaveAccessibleName("Open Browser");
    expect(await findByTestId("browser-state")).toHaveTextContent("Not running");
    expect((await findByTestId("browser-closed")).contains(open)).toBe(true);
    expect(document.querySelectorAll('[data-testid="browser-open"]')).toHaveLength(1);

    // The card can be put aside to look at the screen under it; the button is in the header then.
    fireEvent.click(await findByRole("button", { name: "browser.lookAtScreen" }));
    expect(queryByTestId("browser-closed")).toBeNull();
    expect((await findByTestId("browser-header")).contains(await findByTestId("browser-open"))).toBe(true);
  });

  it("shows the card about a closed browser again after it was open in between", async () => {
    const box = { ...READY_STATUS, browser: { running: false, cdpReady: false } as Record<string, unknown>, autoOpen: false };
    stubDevice(box);
    const { findByTestId, findByRole, queryByTestId } = render(<BrowserApp />);
    fireEvent.click(await findByRole("button", { name: "browser.lookAtScreen" }));
    expect(queryByTestId("browser-closed")).toBeNull();
    // Opened, and closed again: that is news, and not what was put aside.
    box.browser = READY_STATUS.browser;
    fireEvent.click(await findByTestId("browser-open"));
    await findByTestId("browser-close");
    box.browser = { running: false, cdpReady: false };
    fireEvent.click(await findByTestId("browser-close"));
    expect(await findByTestId("browser-closed")).toBeInTheDocument();
  });

  it("opens the screen's paste dialog from the header's Paste to VNC button", async () => {
    const { findByTestId, findByRole } = render(<BrowserApp />);
    const paste = await findByTestId("browser-paste");
    // Nothing to paste to until the screen is there.
    await waitFor(() => expect(paste).toBeEnabled());
    fireEvent.click(paste);
    expect(await findByRole("dialog")).toBeInTheDocument();
  });

  it("shows Back where Settings was on the settings page, and none of the browser controls", async () => {
    const { findByTestId, queryByTestId } = render(<BrowserApp />);
    fireEvent.click(await findByTestId("browser-open-settings"));
    expect(await findByTestId("browser-settings-back")).toBeInTheDocument();
    expect(queryByTestId("browser-header")).toBeNull();
    expect(queryByTestId("browser-paste")).toBeNull();
    expect(queryByTestId("browser-close")).toBeNull();
    expect(queryByTestId("browser-open-vnc")).toBeNull();
  });

  it("goes on watching the screen that was chosen after a look at the settings", async () => {
    const fetchMock = stubDevice(READY_STATUS);
    const real = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input).includes("/screens/tabs") ? json({ tabs: [] }) : String(input).includes("/screens") ? json({ screens: [{ id: "main", main: true, label: "main", until: null }, { id: "team-1", main: false, label: "team-1", until: null }] }) : real(input, init)));
    const { findByTestId, getByTestId, findByRole } = render(<BrowserApp />);
    const picker = await findByRole("combobox");
    fireEvent.change(picker, { target: { value: "team-1" } });
    fireEvent.click(getByTestId("browser-open-settings"));
    fireEvent.click(await findByTestId("browser-settings-back"));
    expect(await findByRole("combobox")).toHaveValue("team-1");
  });

  it("lets no late answer of the bar that was left choose another screen", async () => {
    const fetchMock = stubDevice(READY_STATUS);
    const real = fetchMock.getMockImplementation()!;
    let late: (() => void) | null = null;
    let hold = false;
    const both = { screens: [{ id: "main", main: true, label: "main", until: null }, { id: "team-1", main: false, label: "team-1", until: null }] };
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/screens/tabs")) return json({ tabs: [] });
      if (!String(input).includes("/screens")) return real(input, init);
      if (!hold) return json(both);
      hold = false;
      return new Promise((resolve) => { late = () => resolve(json({ screens: both.screens.slice(0, 1) })); });
    });
    const { findByTestId, getByTestId, findByRole } = render(<BrowserApp />);
    const picker = await findByRole("combobox");
    hold = true;
    fireEvent.change(picker, { target: { value: "team-1" } });
    await waitFor(() => expect(late).not.toBeNull());
    fireEvent.click(getByTestId("browser-open-settings"));
    fireEvent.click(await findByTestId("browser-settings-back"));
    expect(await findByRole("combobox")).toHaveValue("team-1");
    await act(async () => { late!(); await new Promise((r) => setTimeout(r, 20)); });
    expect(await findByRole("combobox")).toHaveValue("team-1");
  });

  it("says on the settings page too that the box does not answer", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const fetchMock = stubDevice(READY_STATUS);
      const real = fetchMock.getMockImplementation()!;
      const { findByTestId, queryByTestId } = render(<BrowserApp />);
      fireEvent.click(await findByTestId("browser-open-settings"));
      await findByTestId("browser-settings-back");
      expect(queryByTestId("browser-no-answer")).toBeNull();
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => (
        String(input).includes("/setup-api/browser/manage") ? { ...json(null), ok: false, status: 502 } : real(input, init)));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await findByTestId("browser-no-answer")).toHaveTextContent("browser.errorUnreachable");
    } finally { vi.useRealTimers(); }
  });

  it("switches to the settings page and back", async () => {
    const { findByTestId, queryByTestId } = render(<BrowserApp />);

    fireEvent.click(await findByTestId("browser-open-settings"));
    expect(await findByTestId("browser-settings-panel")).toBeInTheDocument();
    expect(queryByTestId("browser-state")).toBeNull();

    fireEvent.click(await findByTestId("browser-settings-back"));
    expect(await findByTestId("browser-state")).toBeInTheDocument();
  });

  it("says what went wrong, in this device's words, when a launch is refused", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/setup-api/harness/active")) return json({ active: "openclaw", edition: "openclaw" });
      if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
      if (url.includes("/setup-api/browser/manage") && init?.method === "POST") {
        return { ok: false, status: 400, json: async () => ({ error: "Chromium not installed", code: "chromium_not_service_safe" }) };
      }
      return json({ ...READY_STATUS, browser: { running: false, cdpReady: false } });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { findByTestId, findAllByText } = render(<BrowserApp />);

    fireEvent.click(await findByTestId("browser-open"));
    // The stable code, said in the owner's language — not the route's English.
    expect((await findAllByText("Only the snap build is installed.")).length).toBeGreaterThan(0);
  });

  it("says that the box does not answer, and offers to install nothing on the strength of that", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/setup-api/browser/manage")) return { ok: false, status: 502, json: async (): Promise<unknown> => null };
      if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
      return json({});
    }));
    const { findByTestId, queryByTestId } = render(<BrowserApp />);
    expect(await findByTestId("browser-no-answer")).toHaveTextContent("browser.errorUnreachable");
    expect(await findByTestId("browser-state")).toHaveTextContent("browser.noAnswer");
    expect(queryByTestId("browser-cannot-run")).toBeNull();
    expect(queryByTestId("browser-closed")).toBeNull();
  });

  /**
   * TASK-1480: the owner's own signed-in browser, on a profile and port they
   * configured, opened by them rather than by ClawBox. It is Running — and it
   * is not ClawBox's to close, so the header offers Open (which brings it
   * forward) where Close would have been.
   */
  describe("the owner's own browser", () => {
    const OWNER_STATUS = {
      ...READY_STATUS,
      cdpPort: 9222,
      profileDir: "/home/clawbox/.config/google-chrome-debug",
      ownProfile: false,
      browser: { running: true, pid: 4242, cdpReady: true, external: true },
    };

    it("is running (no PID shown), offers Open rather than Close, and is never auto-launched over", async () => {
      const fetchMock = stubDevice(OWNER_STATUS);
      const { findByTestId, queryByTestId } = render(<BrowserApp />);

      expect(await findByTestId("browser-state")).not.toHaveTextContent(/PID|4242|Not running|Starting/);
      expect(await findByTestId("browser-open")).toBeEnabled();
      expect(queryByTestId("browser-close")).toBeNull();
      expect(postedActions(fetchMock)).toEqual([]);

      fireEvent.click(await findByTestId("browser-open"));
      await waitFor(() => expect(postedActions(fetchMock)).toEqual(["open-browser"]));
    });

    it("says it is running without remote debugging rather than 'Starting' for ever", async () => {
      stubDevice({ ...OWNER_STATUS, browser: { running: true, pid: 4242, cdpReady: false, external: true, noRemoteDebugging: true } });
      const { findByTestId, queryByText } = render(<BrowserApp />);

      expect(await findByTestId("browser-state")).toHaveTextContent("browser.runningNoDebugging");
      expect(queryByText("Starting Chromium…")).toBeNull();
    });

    it("offers Open, never Close, for the box's one browser shared with the assistant", async () => {
      const fetchMock = stubDevice({ ...OWNER_STATUS, browser: { running: true, pid: 4242, cdpReady: true, shared: true } });
      const { findByTestId, queryByTestId } = render(<BrowserApp />);

      expect(await findByTestId("browser-open")).toBeEnabled();
      expect(queryByTestId("browser-close")).toBeNull();
      expect(postedActions(fetchMock)).toEqual([]);
    });

    it("still offers Close for the owner's browser when ClawBox started it", async () => {
      stubDevice({ ...OWNER_STATUS, browser: { running: true, pid: 4242, cdpReady: true } });
      const { findByTestId, queryByTestId } = render(<BrowserApp />);

      expect(await findByTestId("browser-close")).toBeInTheDocument();
      expect(queryByTestId("browser-open")).toBeNull();
    });
  });
});

describe("BrowserApp setup on a box that has never been asked", () => {
  beforeEach(() => {
    resetHarnessCache();
    resetBrowserAutoLaunch();
  });

  /**
   * The device as the manage route really answers it: with no stored flag,
   * setup counts as finished once the browser works (Chromium there AND the
   * link on — getBrowserSetupComplete). Step 2 is what turns the link on, so a
   * wizard that never stored "not finished" flipped to the home face on the
   * very next status read and step 3 was never shown.
   */
  function stubFreshDevice() {
    let flag: boolean | null = null;
    let enabled = false;
    const status = () => ({
      chromium: { installed: true, path: "/opt/cft/chrome", version: "Google Chrome for Testing 153", serviceSafe: true },
      browser: { running: false, pid: null, cdpReady: false },
      enabled,
      cdpPort: 18800,
      setupComplete: flag ?? enabled,
      autoOpen: true,
      startUrl: "about:blank",
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
      if (url.includes("/setup-api/harness/active")) return json({ active: "openclaw", edition: "openclaw" });
      if (url.includes("/setup-api/browser/manage")) {
        if (init?.method === "POST" && body?.action === "enable") enabled = true;
        return json(init?.method === "POST" ? { ok: true } : status());
      }
      if (url.includes("/setup-api/browser/setup")) {
        if (typeof body?.setupComplete === "boolean") flag = body.setupComplete;
        return json({ setupComplete: flag ?? false, autoOpen: true, startUrl: "about:blank" });
      }
      if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
      return json({});
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("shows step 3 after step 2 turns the link on", async () => {
    stubFreshDevice();
    const { findByTestId, queryByTestId } = render(<BrowserApp />);

    fireEvent.click(await findByTestId("browser-wizard-start"));
    fireEvent.click(await findByTestId("browser-wizard-next"));
    fireEvent.click(await findByTestId("browser-wizard-link"));
    // The link is on (the device now "works"), and the window is still the wizard.
    await findByTestId("browser-wizard-link-done");
    fireEvent.click(await findByTestId("browser-wizard-next-open"));

    expect(await findByTestId("browser-wizard-open")).toBeInTheDocument();
    expect(queryByTestId("browser-state")).toBeNull();
  });
});
