import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { dispatchOpenSettingsSection, handoffSettingsSection } from "@/lib/ui-events";

/**
 * Settings → System → Users (TASK-2130). Users was a sidebar row of its own;
 * it is a tab of System now, beside the device's figures, and the owner's
 * alone:
 *
 *  - the sidebar (and the phone's list) has no Users row, and System's Users
 *    tab is the same panel — the list, the add-user form, remove;
 *  - every way in that named the old section — the cold-open handoff, the
 *    live event, the standalone page's `?section=users` handoff — lands on
 *    System with Users open, and a link to `system` or the System row opens
 *    the figures again;
 *  - anyone signed in who is not the owner gets System without tabs and no
 *    Users anywhere, a link to it included; a link to Users waits for
 *    `/users/me` rather than drawing the list for a moment for someone it is
 *    not for.
 */

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

// English, because these assertions read the labels a person sees.
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    locale: "en",
    localeResolved: true,
    setLocale: () => {},
    t: (key: string, params?: Record<string, string | number>) => {
      let str = translations.en[key] ?? key;
      if (params) for (const [k, v] of Object.entries(params)) str = str.replaceAll(`{${k}}`, String(v));
      return str;
    },
  }),
}));

vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/components/TelegramConfiguringOverlay", () => ({ default: () => null }));
vi.mock("@/components/AIModelsStep", () => ({ default: () => <div data-testid="ai-models-step" /> }));

const GiB = 1024 ** 3;

const STATS = {
  overview: { hostname: "clawbox", os: "Ubuntu", kernel: "5.15", uptime: "1h", arch: "arm64", platform: "linux" },
  cpu: { usage: 12, model: "ARMv8", cores: 6, loadAvg: ["2.69", "2.10", "1.90"], speed: 1800 },
  memory: { total: 7.4 * GiB, used: 5.8 * GiB, free: 1.6 * GiB, usedPercent: 78, swap: { used: 0, total: 0, percent: 0 } },
  temperature: { value: 56.1, display: "56.1°C" },
  gpu: { usage: 0 },
  storage: [],
  network: [],
  timestamp: 0,
};

const LISTING = {
  owner: { username: "clawbox" },
  users: [{ username: "ivan", createdAt: "2026-10-20T09:30:00.000Z" }],
  currentUser: "clawbox",
  signIn: { available: true },
};

const OWNER = { username: "clawbox", isOwner: true, multiUser: true, openclawShared: false };
const IVAN = { username: "ivan", isOwner: false, multiUser: true, openclawShared: false };

const ui: UISettings = {
  wallpaperId: "default",
  wpFit: "fill",
  wpBgColor: "#000000",
  wpOpacity: 100,
  mascotHidden: false,
  wallpapers: [{ id: "default", name: "Default" }],
  customWallpapers: [],
  onWallpaperChange: vi.fn(),
  onWpFitChange: vi.fn(),
  onWpBgColorChange: vi.fn(),
  onWpOpacityChange: vi.fn(),
  onMascotToggle: vi.fn(),
  onWallpaperUpload: vi.fn(),
  onCustomWallpaperDelete: vi.fn(),
};

function jsonResponse(data: unknown) {
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
}

/** What `/users/me` answers: a person, a request that has not come back yet, or a failure. */
type Me = typeof OWNER | typeof IVAN | "pending" | "fail";
let me: Me = OWNER;
/** Answers a `"pending"` /users/me. */
let releaseMe: ((who: typeof OWNER | typeof IVAN) => void) | null = null;
/** Every request this render made, as `METHOD url`. */
let calls: string[] = [];

function serve() {
  calls = [];
  releaseMe = null;
  vi.stubGlobal("fetch", vi.fn((input: string | URL | undefined, init?: RequestInit) => {
    const url = String(input ?? "");
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);
    if (url === "/setup-api/users/me") {
      if (me === "fail") return Promise.reject(new TypeError("Failed to fetch"));
      if (me === "pending") {
        return new Promise((resolve) => {
          releaseMe = (who) => resolve({ ok: true, status: 200, json: () => Promise.resolve(who) });
        });
      }
      return jsonResponse(me);
    }
    if (url === "/setup-api/users" && method === "GET") return jsonResponse(LISTING);
    if (url.startsWith("/setup-api/system/stats")) return jsonResponse(STATS);
    if (url === "/setup-api/update/status") return jsonResponse({ phase: "idle", steps: [] });
    if (url.startsWith("/setup-api/update/versions")) {
      return jsonResponse({ clawbox: { current: "v1.0.0", target: null }, openclaw: { current: "1.0.0", target: null } });
    }
    if (url === "/setup-api/providers/status") return jsonResponse({ harness: "openclaw", defaultProvider: null, degraded: false, providers: [] });
    if (url === "/setup-api/setup/status") return jsonResponse({ setup_complete: true });
    if (url === "/setup-api/harness/active") return jsonResponse({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return jsonResponse({});
  }));
}

type PendingSlot = Window & { __clawboxPendingSettingsSection?: unknown };

const sidebar = () => screen.getByRole("navigation", { name: "Settings" });
/** A sidebar row by its label (its accessible name also carries the icon's ligature and the status line). */
const navRow = (label: string) =>
  within(sidebar()).queryAllByRole("button").find((b) => within(b).queryByText(label, { exact: true })) ?? null;
const usersRequested = () => calls.filter((c) => c === "GET /setup-api/users").length;
const statsRequested = () => calls.filter((c) => c.startsWith("GET /setup-api/system/stats")).length;

/** Mounts Settings and waits for the sidebar and the session answer. */
async function mount() {
  render(<SettingsApp ui={ui} />);
  await waitFor(() => expect(navRow("Look and language")).not.toBeNull());
  await waitFor(() => expect(calls).toContain("GET /setup-api/users/me"));
}

beforeEach(() => {
  me = OWNER;
  _resetSessionUserForTest();
  serve();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as PendingSlot).__clawboxPendingSettingsSection;
});

const PEOPLE = () => screen.queryByTestId("settings-users-section");

describe("Settings → People", () => {
  it("is a page of its own, with the list, the add form and remove; Health holds none of it", async () => {
    await mount();
    fireEvent.click(navRow("Health")!);
    expect(await screen.findByRole("region", { name: "Health" })).toBeInTheDocument();
    expect(PEOPLE()).toBeNull();
    expect(usersRequested()).toBe(0);

    fireEvent.click(navRow("People")!);
    const page = await screen.findByRole("region", { name: "People" });
    expect(await within(page).findByTestId("users-row-ivan")).toBeInTheDocument();
    expect(within(page).getByTestId("users-add-form")).toBeInTheDocument();
    expect(within(page).getByRole("button", { name: "Remove" })).toBeInTheDocument();
    expect(navRow("People")).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("heading", { level: 2, name: "People" })).toBeInTheDocument();
  });

  it("polls the box's figures only while a page shows them", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await mount();
    fireEvent.click(navRow("Health")!);
    await screen.findByRole("region", { name: "Health" });
    await waitFor(() => expect(statsRequested()).toBeGreaterThan(0));

    const onHealth = statsRequested();
    act(() => { vi.advanceTimersByTime(3_000); });
    expect(statsRequested()).toBe(onHealth + 1);

    fireEvent.click(navRow("People")!);
    await screen.findByTestId("settings-users-section");
    const onPeople = statsRequested();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(statsRequested()).toBe(onPeople);

    fireEvent.click(navRow("Health")!);
    await waitFor(() => expect(statsRequested()).toBe(onPeople + 1));
  });

  it("on a phone, stops polling the figures once Back shows the list of pages", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const width = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
    try {
      handoffSettingsSection("system");
      render(<SettingsApp ui={ui} />);
      await screen.findByRole("region", { name: "Health" });
      await waitFor(() => expect(statsRequested()).toBeGreaterThan(0));
      const onHealth = statsRequested();
      act(() => { vi.advanceTimersByTime(3_000); });
      expect(statsRequested()).toBe(onHealth + 1);

      // Back to the list: nothing of Health is drawn.
      fireEvent.click(screen.getByTestId("settings-back"));
      await waitFor(() => expect(screen.queryByRole("region", { name: "Health" })).toBeNull());
      const onList = statsRequested();
      act(() => { vi.advanceTimersByTime(60_000); });
      expect(statsRequested()).toBe(onList);
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  });
});

describe("Every old way into Users lands on People", () => {
  it("a cold open asked for `users` (the handoff the standalone page's ?section=users makes)", async () => {
    // What /app/settings?section=users does before Settings has mounted.
    handoffSettingsSection("users");
    await mount();
    expect(await screen.findByTestId("settings-users-section")).toBeInTheDocument();
    expect(navRow("People")).toHaveAttribute("aria-current", "page");
    expect(navRow("Home")).not.toHaveAttribute("aria-current");
    // Taken, so the next cold open is not sent there again.
    expect((window as PendingSlot).__clawboxPendingSettingsSection).toBeUndefined();
  });

  it("a link to `users` while Settings is already open, and one to `system` after it", async () => {
    await mount();
    expect(navRow("Home")).toHaveAttribute("aria-current", "page");
    act(() => dispatchOpenSettingsSection("users"));
    expect(await screen.findByTestId("settings-users-section")).toBeInTheDocument();
    expect(navRow("People")).toHaveAttribute("aria-current", "page");

    act(() => dispatchOpenSettingsSection("system"));
    await waitFor(() => expect(navRow("Health")).toHaveAttribute("aria-current", "page"));
    expect(PEOPLE()).toBeNull();
  });

  it("on a phone the old link opens People", async () => {
    const width = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 400 });
    try {
      handoffSettingsSection("users");
      render(<SettingsApp ui={ui} />);
      expect(await screen.findByTestId("settings-users-section")).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  });
});

describe("People is the owner's", () => {
  it("anyone else has no such page, wherever a link asked to go", async () => {
    me = IVAN;
    handoffSettingsSection("users");
    await mount();
    await waitFor(() => expect(navRow("Look and language")).toHaveAttribute("aria-current", "page"));
    expect(navRow("People")).toBeNull();
    expect(PEOPLE()).toBeNull();

    // A live link to Users, from anywhere, shows nothing of it.
    fireEvent.click(navRow("Health")!);
    act(() => dispatchOpenSettingsSection("users"));
    await waitFor(() => expect(navRow("Look and language")).toHaveAttribute("aria-current", "page"));
    expect(PEOPLE()).toBeNull();
    // The list was never even asked for.
    expect(usersRequested()).toBe(0);
  });

  it("a link to it waits for /users/me rather than drawing the list for someone it is not for", async () => {
    me = "pending";
    handoffSettingsSection("users");
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(navRow("People")).toHaveAttribute("aria-current", "page"));
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(PEOPLE()).toBeNull();
    expect(usersRequested()).toBe(0);
    expect(statsRequested()).toBe(0);

    await waitFor(() => expect(releaseMe).not.toBeNull());
    await act(async () => { releaseMe!(IVAN); });
    await waitFor(() => expect(navRow("People")).toBeNull());
    expect(PEOPLE()).toBeNull();
    expect(usersRequested()).toBe(0);
  });

  it("…and draws it once the answer is the owner", async () => {
    me = "pending";
    handoffSettingsSection("users");
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(releaseMe).not.toBeNull());
    expect(PEOPLE()).toBeNull();
    await act(async () => { releaseMe!(OWNER); });
    expect(await screen.findByTestId("settings-users-section")).toBeInTheDocument();
  });

  it("a /users/me that cannot be had counts as the owner's, as it does on the desktop", async () => {
    me = "fail";
    handoffSettingsSection("users");
    await mount();
    expect(await screen.findByTestId("settings-users-section")).toBeInTheDocument();
  });
});
