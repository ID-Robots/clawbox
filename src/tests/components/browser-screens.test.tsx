import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@/tests/helpers/test-utils";
import BrowserApp from "@/components/BrowserApp";
import VNCApp from "@/components/VNCApp";
import { resetHarnessCache } from "@/lib/client-harness";
import { resetBrowserAutoLaunch } from "@/lib/browser-auto-launch";

/**
 * The Agent Browser's screens and tabs (TASK-3885): the row under the header
 * lists the open tabs of the browser on the screen being watched (a click brings
 * one to the front), a box with only its own screen shows no picker, a box with
 * more switches the live picture by screen id alone, and a screen that ends is
 * said to have ended while the app goes back to the main one.
 */

vi.mock("@/lib/i18n", () => ({
  useT: () => ({
    t: (key: string, params?: Record<string, string | number>) => {
      const table: Record<string, string> = {
        "browser.openBrowser": "Open Browser",
        "browser.closeBrowser": "Close Browser",
        "browser.openSettings": "Settings",
        "browser.openInVNC": "Open in VNC",
        "vnc.pasteToRemote": "Paste to VNC",
        "browser.screens.label": "Screen",
        "browser.screens.main": "Main screen",
        "browser.screens.live": "live",
        "browser.screens.until": `until ${params?.time ?? ""}`,
        "browser.screens.ended": `The screen "${params?.label ?? ""}" has ended. Showing the main screen.`,
        "browser.tabs.label": "Open tabs",
        "browser.tabs.empty": "No tabs open",
        "browser.tabs.run": "Run",
        "browser.tabs.runTitle": "Opened by a coding run",
        "browser.tabs.activateFailed": "That tab could not be brought to the front.",
      };
      return table[key] ?? key;
    },
  }),
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

class MockRFB {
  static instances: MockRFB[] = [];
  disconnect = vi.fn();
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  sendKey = vi.fn();
  focus = vi.fn();
  blur = vi.fn();
  constructor(target: HTMLElement, public url: string, public options: { credentials: { password: string } }) {
    target.appendChild(document.createElement("canvas"));
    MockRFB.instances.push(this);
  }
}
vi.mock("@novnc/novnc", () => ({ default: MockRFB }));

const json = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  redirected: false,
  url: "http://localhost/",
  json: async () => body,
});

const MAIN = { id: "main", main: true, label: "", until: null, hasPassword: false };
const DEMO = { id: "demo", main: false, label: "Demo desk", until: null, hasPassword: true };
const tab = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id, title, url: `https://example.org/${id}`, front: false, run: false, ...extra });

const READY = {
  chromium: { installed: true, path: "/usr/bin/chromium", version: "Chromium 146", serviceSafe: true },
  browser: { running: true, pid: 4242, cdpReady: true },
  enabled: true,
  cdpPort: 18800,
  setupComplete: true,
  autoOpen: true,
  startUrl: "about:blank",
};

/** What the box answers right now; a test changes it between polls. */
const box = {
  screens: [MAIN] as Array<Record<string, unknown>>,
  tabs: { main: [tab("A", "Docs", { front: true }), tab("B", "Mail")] } as Record<string, Array<Record<string, unknown>>>,
  password: "demo-pass" as string | null,
  activateStatus: 200,
};
let fetchMock: ReturnType<typeof vi.fn>;

/** The titles of the tabs drawn, without the icon's glyph name. */
const names = (tabs: HTMLElement[]) => tabs.map((t) => t.querySelector(".br-tab-name")?.textContent);

/** Another answer for the addresses that contain `needle`; null leaves the box's own. */
function answerWith(needle: string, answer: (url: string) => unknown) {
  const own = fetchMock.getMockImplementation() as typeof fetch;
  fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) =>
    (String(input).includes(needle) ? await answer(String(input)) : null) ?? own(input, init));
}

const calls = (needle: string, method?: string) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url).includes(needle) && (!method || (init as RequestInit | undefined)?.method === method));

beforeEach(() => {
  resetHarnessCache();
  resetBrowserAutoLaunch();
  MockRFB.instances.length = 0;
  box.screens = [MAIN];
  box.tabs = { main: [tab("A", "Docs", { front: true }), tab("B", "Mail")] };
  box.password = "demo-pass";
  box.activateStatus = 200;
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/setup-api/harness/active")) return json({ active: "openclaw", edition: "openclaw" });
    if (url.includes("/setup-api/browser/manage")) return json(READY);
    if (url.includes("/setup-api/vnc/screens/tabs")) {
      const id = new URL(url, "http://box.local").searchParams.get("screen") ?? "";
      if (id !== "main" && !box.screens.some((s) => s.id === id)) return json({ code: "screen_gone" }, 404);
      return json({ tabs: box.tabs[id] ?? [] });
    }
    if (url.includes("/setup-api/vnc/screens/activate")) return json({ ok: box.activateStatus < 400 }, box.activateStatus);
    if (url.includes("/setup-api/vnc/screens/password")) return json({ password: box.password });
    if (url.includes("/setup-api/vnc/screens")) return json({ screens: box.screens });
    if (url.includes("/setup-api/vnc")) return json({ available: true, wsPort: 6080 });
    return json({});
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("a box with one screen", () => {
  it("shows today's app plus the tabs of its browser — and no screen picker", async () => {
    const { findAllByTestId, queryByTestId, getByTestId } = render(<BrowserApp />);
    const tabs = await findAllByTestId("browser-tab");
    expect(names(tabs)).toEqual(["Docs", "Mail"]);
    expect(tabs[0]).toHaveAttribute("aria-current", "true");
    expect(tabs[1]).not.toHaveAttribute("aria-current");
    expect(queryByTestId("browser-screen-picker")).toBeNull();
    // The header is today's: Close, Paste to VNC, Open in VNC.
    expect(getByTestId("browser-close")).toBeInTheDocument();
    expect(getByTestId("browser-paste")).toBeInTheDocument();
    expect(getByTestId("browser-open-vnc")).toBeInTheDocument();
    // …and the picture is the box's own, named by no id.
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));
    expect(MockRFB.instances[0].url).toMatch(/\/novnc-ws$/);
    expect(MockRFB.instances[0].options.credentials.password).toBe("");
  });

  it("says so when no tab is open, and marks a coding run's tab as the run's", async () => {
    box.tabs = { main: [] };
    const first = render(<BrowserApp />);
    expect(await first.findByText("No tabs open")).toBeInTheDocument();
    first.unmount();

    box.tabs = { main: [tab("A", "Docs", { front: true }), tab("run:browser-1", "Run page", { run: true })] };
    const second = render(<BrowserApp />);
    const tabs = await second.findAllByTestId("browser-tab");
    expect(tabs[1]).toHaveAttribute("data-run", "true");
    expect(tabs[1]).toHaveTextContent("Run");
    expect(tabs[1]).toHaveAttribute("title", expect.stringContaining("Opened by a coding run"));
    expect(tabs[0]).not.toHaveAttribute("data-run");
  });

  it("brings a tab to the front on a click, naming the screen and the tab and nothing else", async () => {
    const { findAllByTestId } = render(<BrowserApp />);
    const tabs = await findAllByTestId("browser-tab");
    box.tabs = { main: [tab("A", "Docs"), tab("B", "Mail", { front: true })] };
    fireEvent.click(tabs[1]);
    await waitFor(() => expect(calls("/setup-api/vnc/screens/activate", "POST")).toHaveLength(1));
    const [, init] = calls("/setup-api/vnc/screens/activate", "POST")[0];
    expect(JSON.parse(String((init as RequestInit).body))).toEqual({ screen: "main", tab: "B" });
    await waitFor(async () => expect((await findAllByTestId("browser-tab"))[1]).toHaveAttribute("aria-current", "true"));
  });

  it("says when a tab could not be brought forward, and offers to dismiss it", async () => {
    box.activateStatus = 502;
    const { findAllByTestId, findByTestId, queryByTestId, getByRole } = render(<BrowserApp />);
    fireEvent.click((await findAllByTestId("browser-tab"))[1]);
    expect(await findByTestId("browser-screens-notice")).toHaveTextContent("That tab could not be brought to the front.");
    fireEvent.click(getByRole("button", { name: "vnc.dismiss" }));
    expect(queryByTestId("browser-screens-notice")).toBeNull();
  });
});

describe("a box with a second screen", () => {
  beforeEach(() => {
    box.screens = [MAIN, DEMO];
    box.tabs = { ...box.tabs, demo: [tab("X", "Second desk", { front: true })] };
  });

  it("offers a picker with each screen's label and state, the main one first", async () => {
    const { findByTestId } = render(<BrowserApp />);
    const picker = await findByTestId("browser-screen-picker") as HTMLSelectElement;
    expect(picker).toHaveAccessibleName("Screen");
    expect([...picker.options].map((o) => [o.value, o.textContent])).toEqual([
      ["main", "Main screen"],
      ["demo", "Demo desk · live"],
    ]);
    expect(picker.value).toBe("main");
  });

  it("switches the live picture and the tabs by screen id alone, and hides what only the main screen has", async () => {
    const { findByTestId, findAllByTestId, queryByTestId } = render(<BrowserApp />);
    const picker = await findByTestId("browser-screen-picker");
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));

    fireEvent.change(picker, { target: { value: "demo" } });
    expect(names(await findAllByTestId("browser-tab"))).toEqual(["Second desk"]);
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    // The picture: the id in the socket's address, the password the gated route handed over.
    expect(MockRFB.instances[1].url).toMatch(/\/novnc-ws\?screen=demo$/);
    expect(MockRFB.instances[1].options.credentials.password).toBe("demo-pass");
    expect(MockRFB.instances[0].disconnect).toHaveBeenCalled();
    expect(calls("/setup-api/vnc/screens/password", "POST")).toHaveLength(1);
    expect(JSON.parse(String((calls("/setup-api/vnc/screens/password", "POST")[0][1] as RequestInit).body))).toEqual({ screen: "demo" });
    // Open and Close act on the main screen's browser, Paste on its display: not here.
    expect(queryByTestId("browser-close")).toBeNull();
    expect(queryByTestId("browser-open")).toBeNull();
    expect(queryByTestId("browser-paste")).toBeNull();
    expect(queryByTestId("browser-state")).toBeNull();

    // Back to the main screen: its picture, its buttons.
    fireEvent.change(picker, { target: { value: "main" } });
    expect(names(await findAllByTestId("browser-tab"))).toEqual(["Docs", "Mail"]);
    await waitFor(() => expect(MockRFB.instances).toHaveLength(3));
    expect(MockRFB.instances[2].url).toMatch(/\/novnc-ws$/);
    expect(await findByTestId("browser-close")).toBeInTheDocument();
    expect(await findByTestId("browser-paste")).toBeInTheDocument();
    // The client never sent a port or an address: only ids.
    for (const [url, init] of fetchMock.mock.calls) {
      expect(`${String(url)} ${String((init as RequestInit | undefined)?.body ?? "")}`).not.toMatch(/\d{4,5}\b(?!\w)|ws:\/\//);
    }
  });

  it("says the screen has ended, and goes back to the main one, when the screen disappears", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { findByTestId, findAllByTestId, queryByTestId, getByTestId } = render(<BrowserApp />);
    const picker = await findByTestId("browser-screen-picker");
    // The main picture first: one still loading at the switch is dropped, and there would never be two.
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));
    fireEvent.change(picker, { target: { value: "demo" } });
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    expect(queryByTestId("browser-close")).toBeNull();

    // Whoever started the screen stopped it.
    box.screens = [MAIN];
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });

    expect(await findByTestId("browser-screens-notice")).toHaveTextContent('The screen "Demo desk" has ended. Showing the main screen.');
    expect(queryByTestId("browser-screen-picker")).toBeNull();
    expect(names(await findAllByTestId("browser-tab"))).toEqual(["Docs", "Mail"]);
    await waitFor(() => expect(MockRFB.instances.at(-1)?.url).toMatch(/\/novnc-ws$/));
    expect(getByTestId("browser-close")).toBeInTheDocument();
  });

  it("goes back too when only the tabs answer 404 for the screen", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { findByTestId } = render(<BrowserApp />);
    const picker = await findByTestId("browser-screen-picker") as HTMLSelectElement;
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));
    fireEvent.change(picker, { target: { value: "demo" } });
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    // The list still names it (a stale read) but the tabs route no longer does.
    answerWith("/screens/tabs?screen=demo", () => json({ code: "screen_gone" }, 404));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(await findByTestId("browser-screens-notice")).toHaveTextContent("has ended");
    expect(picker.value).toBe("main");
    expect([...picker.options].map((o) => o.value)).toEqual(["main", "demo"]);
  });

  it("stays on the screen the person chose while a list without the one they left was still being read", async () => {
    const desk2 = { ...DEMO, id: "desk2", label: "Desk two" };
    box.screens = [MAIN, DEMO, desk2];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { findByTestId, queryByTestId } = render(<BrowserApp />);
    const picker = await findByTestId("browser-screen-picker") as HTMLSelectElement;
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));
    fireEvent.change(picker, { target: { value: "demo" } });
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));

    // The next poll's list has arrived, its body has not.
    let body!: (value: unknown) => void;
    const reading = vi.fn(() => new Promise((resolve) => { body = resolve; }));
    let held = false;
    answerWith("/setup-api/vnc/screens", (url) => {
      if (held || !url.endsWith("/screens")) return null;
      held = true;
      return { ...json(null), json: reading };
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(reading).toHaveBeenCalled();
    fireEvent.change(picker, { target: { value: "desk2" } });
    await act(async () => { body({ screens: [MAIN, desk2] }); });

    expect(picker.value).toBe("desk2");
    expect(queryByTestId("browser-screens-notice")).toBeNull();
  });

  it("does not show one screen's failed tab click on the screen chosen after it", async () => {
    const { findByTestId, findAllByTestId, queryByTestId } = render(<BrowserApp />);
    const picker = await findByTestId("browser-screen-picker");
    let answer!: (value: unknown) => void;
    answerWith("/screens/activate", () => new Promise((resolve) => { answer = resolve; }));
    fireEvent.click((await findAllByTestId("browser-tab"))[1]);
    await waitFor(() => expect(answer).toBeDefined());
    fireEvent.change(picker, { target: { value: "demo" } });
    await act(async () => { answer(json({ code: "activate_failed" }, 502)); });
    expect(names(await findAllByTestId("browser-tab"))).toEqual(["Second desk"]);
    expect(queryByTestId("browser-screens-notice")).toBeNull();
  });
});

describe("polling", () => {
  it("asks about every 3 seconds while the page is visible and not at all while it is hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<BrowserApp />);
    await waitFor(() => expect(calls("/setup-api/vnc/screens/tabs").length).toBeGreaterThanOrEqual(1));
    const tabsReads = () => calls("/setup-api/vnc/screens/tabs").length;

    const before = tabsReads();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(tabsReads()).toBe(before + 1);

    const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const hiddenAt = tabsReads();
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(tabsReads()).toBe(hiddenAt);

    // Back on screen: one read at once, then the beat again.
    state.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await waitFor(() => expect(tabsReads()).toBe(hiddenAt + 1));
  });
});

describe("watching an extra screen in the Remote Desktop's view", () => {
  const connect = (rfb: MockRFB) => act(() => {
    rfb.addEventListener.mock.calls.find((call) => call[0] === "connect")?.[1]?.();
  });

  it("has no paste button and no paste bridge — the bridge writes the box's own display", async () => {
    box.password = null;
    const extra = render(<VNCApp screen="demo" />);
    await waitFor(() => expect(MockRFB.instances).toHaveLength(1));
    expect(MockRFB.instances[0].url).toMatch(/\/novnc-ws\?screen=demo$/);
    connect(MockRFB.instances[0]);
    await waitFor(() => expect(MockRFB.instances[0].focus).toHaveBeenCalled());
    expect(extra.queryByTitle("Paste to VNC")).toBeNull();
    extra.unmount();

    // The box's own screen still has it.
    const own = render(<VNCApp />);
    await waitFor(() => expect(MockRFB.instances).toHaveLength(2));
    connect(MockRFB.instances[1]);
    expect(await own.findByTitle("Paste to VNC")).toBeInTheDocument();
    // Nothing of the paste route was asked for on the extra screen.
    expect(calls("/setup-api/vnc/clipboard")).toHaveLength(0);
  });

  it("shows the server's words and a retry — never the repair — when the screen is gone", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => (
      String(input).includes("/screens/password") ? json({ error: "That screen is not there any more.", code: "screen_gone" }, 404) : json({})
    ));
    const { findByText, queryByText } = render(<VNCApp screen="demo" />);
    expect(await findByText("That screen is not there any more.")).toBeInTheDocument();
    expect(queryByText("vnc.repairButton")).toBeNull();
    expect(queryByText("vnc.retryConnection")).not.toBeNull();
  });
});
