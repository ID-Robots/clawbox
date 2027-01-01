import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { TOAST_EVENT } from "@/components/ToastHost";
import { resetHarnessCache } from "@/lib/client-harness";
import { rememberPhoneChatClosed } from "@/lib/mobile-chat-first";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-4193: the dock of a phone held upright, on the real desktop page.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: ({ isOpen }: { isOpen: boolean }) => (isOpen ? <div data-testid="chat-stub" /> : null), CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/SettingsApp", () => ({ default: () => <div data-testid="settings-app-stub" /> }));
vi.mock("@/components/FilesApp", () => ({ default: () => <div data-testid="files-app-stub" /> }));
vi.mock("@/components/AppStore", () => ({ default: () => <div data-testid="store-app-stub" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

/** What the box holds: every preference write lands here and the next load reads it. */
let prefs: Record<string, unknown>;
/** What the preferences' answer waits for. */
let prefsGate: Promise<void>;

const size = (width: number, height: number) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
};

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  // Closed last time: the load lands on the home screen, not in the chat.
  rememberPhoneChatClosed(true);
  size(412, 915);
  prefsGate = Promise.resolve();
  prefs = {
    desktop_apps: ["settings", "files", "store", "clawbox"],
    installed_apps: ["notes"],
    installed_meta: { notes: { name: "Notes", color: "#0ea5e9", webappUrl: "/setup-api/webapps?app=notes" } },
  };
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: null } : { ok: true });
    if (url.includes("/setup-api/preferences")) {
      if (!read) Object.assign(prefs, JSON.parse(String(init?.body)));
      if (read) await prefsGate;
      return answer(read ? prefs : { ok: true });
    }
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("portrait") && window.innerHeight >= window.innerWidth, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  size(1024, 768);
});

const dockIds = () => [...screen.getByTestId("phone-dock").children].map((place) => place.querySelector("button")?.dataset.testid?.slice("phone-dock-app-".length) ?? null);
const gridIcon = (id: string) => document.querySelector<HTMLElement>(`[data-desktop-icon-id="${id}"] button`)!;
async function openHome() {
  const view = render(<ChromeDesktop />);
  await waitFor(() => { expect(dockIds()).not.toContain(null); expect(gridIcon("notes")).toBeTruthy(); });
  return view;
}
/** The menu of a grid icon, as a long press opens it, and one of its lines pressed. */
async function fromGridMenu(iconId: string, line: string) {
  fireEvent.contextMenu(gridIcon(iconId), { clientX: 100, clientY: 200 });
  fireEvent.click(await within(await screen.findByTestId("desktop-context-menu")).findByText(line));
}

describe("the dock of a phone held upright", () => {
  it("opens with a tap what the grid icon opens, and those icons stay in the grid", async () => {
    await openHome();
    expect(dockIds()).toEqual(["clawbox", "settings", "files", "store"]);
    for (const [id, opened] of [["clawbox", "chat-stub"], ["settings", "settings-app-stub"], ["files", "files-app-stub"], ["store", "store-app-stub"]]) {
      for (const tap of [() => gridIcon(`desktop-${id}`), () => screen.getByTestId(`phone-dock-app-${id}`)]) {
        await waitFor(() => expect(screen.getByTestId("phone-dock")).toBeInTheDocument());
        fireEvent.click(tap());
        expect(await screen.findByTestId(opened)).toBeInTheDocument();
        // Under the app the bar is the handle strip, and its handle leads home.
        expect(screen.queryByTestId("phone-dock")).toBeNull();
        expect(screen.getByTestId("shelf-phone-nav")).toHaveAttribute("data-compact", "true");
        fireEvent.click(screen.getByTestId("shelf-home-handle"));
      }
    }
  });

  it("opens Recents and the power menu from the thin row", async () => {
    await openHome();
    fireEvent.click(screen.getByTestId("shelf-power-button"));
    await waitFor(() => expect(screen.getByTestId("system-tray").className).not.toContain("pointer-events-none"));
    fireEvent.click(screen.getByTestId("shelf-recents-button"));
    expect(await screen.findByTestId("phone-recents")).toBeInTheDocument();
  });

  it("refuses a fifth app in words, takes one once there is room, and is the same after a reload", async () => {
    const said: string[] = [];
    const listen = (e: Event) => { said.push((e as CustomEvent<{ message: string }>).detail.message); };
    window.addEventListener(TOAST_EVENT, listen);
    try {
      const view = await openHome();
      await fromGridMenu("notes", "Add to dock");
      expect(said).toEqual(["The dock is full. Remove an app from it first."]);
      expect(dockIds()).toEqual(["clawbox", "settings", "files", "store"]);
      expect(prefs.ui_phone_dock).toBeUndefined();

      fireEvent.contextMenu(screen.getByTestId("phone-dock-app-settings"), { clientX: 150, clientY: 820 });
      fireEvent.click(within(await screen.findByTestId("phone-dock-menu")).getByText("Remove from dock"));
      expect(dockIds()).toEqual(["clawbox", null, "files", "store"]);
      expect(gridIcon("desktop-settings")).toBeTruthy();
      await fromGridMenu("notes", "Add to dock");
      expect(dockIds()).toEqual(["clawbox", "installed-notes", "files", "store"]);
      await waitFor(() => expect(prefs.ui_phone_dock).toEqual(["clawbox", "installed-notes", "files", "store"]));
      // Apart from the shelf's pins.
      expect(prefs.pinned_apps ?? {}).toEqual({});

      view.unmount();
      await openHome();
      expect(dockIds()).toEqual(["clawbox", "installed-notes", "files", "store"]);
      // In the dock already, the grid icon's menu takes it out.
      await fromGridMenu("notes", "Remove from dock");
      expect(dockIds()).toEqual(["clawbox", null, "files", "store"]);
    } finally {
      window.removeEventListener(TOAST_EVENT, listen);
    }
  });

  it("offers no change before the saved dock is read", async () => {
    let readPrefs = () => {};
    prefsGate = new Promise((resolve) => { readPrefs = resolve; });
    prefs.ui_phone_dock = ["files", "", "clawbox", "settings"];
    render(<ChromeDesktop />);
    const hold = async () => {
      fireEvent.contextMenu(await screen.findByTestId("phone-dock-app-settings"), { clientX: 150, clientY: 820 });
      return within(await screen.findByTestId("phone-dock-menu"));
    };
    expect((await hold()).queryByText("Remove from dock")).toBeNull();
    await act(async () => { readPrefs(); });
    await waitFor(() => expect(dockIds()).toEqual(["files", null, "clawbox", "settings"]));
    expect((await hold()).getByText("Remove from dock")).toBeInTheDocument();
  });

  it("stands clear of the pages and their dots, over the phone's own home indicator", async () => {
    // Three columns of a small phone: more pages than one, so the dots are there.
    size(320, 568);
    await openHome();
    const dots = screen.getByTestId("phone-page-dots");
    // jsdom rewrites the comma inside max().
    expect(dots.style.bottom).toMatch(/^calc\(116px \+ max\(8px.*env\(safe-area-inset-bottom\)\)\)$/);
    expect(screen.getByTestId("desktop-surface").style.paddingBottom).toMatch(/^calc\(144px \+ max\(8px.*env\(safe-area-inset-bottom\)\)\)$/);
  });

  it("leaves an uninstalled app's place empty", async () => {
    prefs.ui_phone_dock = ["clawbox", "installed-gone", "files", "store"];
    render(<ChromeDesktop />);
    await waitFor(() => expect(dockIds()).toEqual(["clawbox", null, "files", "store"]));
  });

  it("is not there on its side or on a wider screen", async () => {
    const view = await openHome();
    size(740, 360);
    act(() => { window.dispatchEvent(new Event("resize")); });
    await waitFor(() => expect(screen.queryByTestId("phone-dock")).toBeNull());
    expect(screen.getByTestId("shelf-chat-button")).toBeInTheDocument();
    expect(screen.getByTestId("shelf-launcher-button")).toBeInTheDocument();
    view.unmount();
    size(1024, 768);
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-desktop-apps")).toBeInTheDocument();
    expect(screen.queryByTestId("phone-dock")).toBeNull();
  });
});
