/**
 * TASK-4318: the switches of the whole box in Settings — the assistant's tools,
 * the file protection, what it does by itself — show their value to everybody
 * and can only be pressed by the owner (the routes refuse anybody else).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { BackgroundTaskInline } from "@/components/BackgroundTaskProgress";
import { translations } from "@/lib/translations";
import { dispatchOpenSettingsSection } from "@/lib/ui-events";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({ locale: "en", localeResolved: true, setLocale: () => {}, t: (key: string) => translations.en[key] ?? key }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/components/TelegramConfiguringOverlay", () => ({ default: () => null }));

const ui: UISettings = {
  wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false,
  wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
  onWallpaperChange: vi.fn(), onWpFitChange: vi.fn(), onWpBgColorChange: vi.fn(), onWpOpacityChange: vi.fn(),
  onMascotToggle: vi.fn(), onWallpaperUpload: vi.fn(), onCustomWallpaperDelete: vi.fn(),
};
const OWNER = { username: "clawbox", isOwner: true, multiUser: true };
const SECOND = { username: "alice", isOwner: false, multiUser: true };
const OWNER_ONLY = "Only the owner of the box can change this.";
const TASK = {
  id: "t1", kind: "demo", group: "demo", title: "Demo", state: "running", steps: [], status: "Working", percent: null, total: null,
  etaSeconds: null, log: [], logCount: 0, error: null, result: null, cancellable: true, cancelRequested: false,
};
const PAGES: [string, string, string[]][] = [
  ["harness", "/setup-api/harness/mcp", ["clawbox-mcp-switch"]],
  ["harness", "/setup-api/settings/path-guard", ["path-guard-switch"]],
  ["jobs", "/setup-api/background-jobs", ["bg-job-switch-checkIns", "bg-job-switch-memoryReview"]],
];

type PendingWindow = Window & { __clawboxPendingSettingsSection?: unknown };
/** Who /users/me names; null answers 503. */
let me: typeof OWNER | null;

beforeEach(() => {
  _resetSessionUserForTest();
  vi.stubGlobal("fetch", vi.fn((input: string | URL | undefined) => {
    if (String(input) === "/setup-api/users/me" && me === null) return Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({}) });
    const body = ({
      "/setup-api/users/me": me,
      "/setup-api/harness/mcp": { enabled: true, registered: { openclaw: true, hermes: null } },
      "/setup-api/settings/path-guard": { enabled: true, loaded: true },
      "/setup-api/background-jobs": {
        harness: "openclaw", degraded: false,
        jobs: [{ id: "checkIns", enabled: true, supported: true, key: "a" }, { id: "memoryReview", enabled: true, supported: true, key: "b" }],
      },
      "/setup-api/background-jobs/tasks?id=t1": { task: TASK },
    } as Record<string, unknown>)[String(input ?? "")] ?? {};
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as PendingWindow).__clawboxPendingSettingsSection;
});

/** Every answer already out has landed. */
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });

const posts = (route: string) =>
  vi.mocked(fetch).mock.calls.filter(([input, init]) => String(input) === route && init?.method === "POST");

describe.each(PAGES)("Settings → %s, %s", (page, route, switches) => {
  it("shows a second person the value, says whose it is, and cannot be pressed", async () => {
    me = SECOND;
    (window as PendingWindow).__clawboxPendingSettingsSection = page;
    render(<SettingsApp ui={ui} />);
    for (const id of switches) {
      const sw = await screen.findByTestId(id);
      expect(sw).toBeDisabled();
      expect(sw).toHaveAttribute("aria-checked", "true");
      expect(sw).toHaveAccessibleDescription(OWNER_ONLY);
      fireEvent.click(sw);
    }
    expect(posts(route)).toHaveLength(0);
  });

  it("offers nothing to press until the box has said who is signed in", async () => {
    me = SECOND;
    const answered = fetch;
    let sayWho = () => {};
    const asked = new Promise<void>((resolve) => { sayWho = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input) === "/setup-api/users/me") await asked;
      return answered(input, init);
    }));
    (window as PendingWindow).__clawboxPendingSettingsSection = page;
    render(<SettingsApp ui={ui} />);
    await settle();
    for (const id of switches) expect(screen.queryByTestId(id)).toBeNull();
    sayWho();
    for (const id of switches) expect(await screen.findByTestId(id)).toBeDisabled();
  });

  it("stays locked when the box could not say who is signed in, and opens once it names the owner", async () => {
    me = null;
    (window as PendingWindow).__clawboxPendingSettingsSection = page;
    render(<SettingsApp ui={ui} />);
    for (const id of switches) {
      const sw = await screen.findByTestId(id);
      expect(sw).toBeDisabled();
      expect(sw).toHaveAccessibleDescription(OWNER_ONLY);
      fireEvent.click(sw);
    }
    expect(posts(route)).toHaveLength(0);
    // Coming back to the page asks again who is looking.
    me = OWNER;
    act(() => dispatchOpenSettingsSection("appearance"));
    await waitFor(() => expect(screen.queryByTestId(switches[0])).toBeNull());
    act(() => dispatchOpenSettingsSection(page));
    await waitFor(() => expect(screen.getByTestId(switches[0])).toBeEnabled());
  });

  it("is the owner's to press, with nothing said", async () => {
    me = OWNER;
    (window as PendingWindow).__clawboxPendingSettingsSection = page;
    render(<SettingsApp ui={ui} />);
    const sw = await screen.findByTestId(switches[0]);
    expect(sw).toBeEnabled();
    expect(screen.queryByText(OWNER_ONLY)).toBeNull();
    fireEvent.click(sw);
    await waitFor(() => expect(posts(route)).toHaveLength(1));
  });
});

describe("the work a Settings row started", () => {
  it("has a Cancel for the owner", async () => {
    me = OWNER;
    render(<BackgroundTaskInline taskId="t1" />);
    expect(await screen.findByTestId("settings-task-cancel")).toBeEnabled();
  });

  it("has none for a second person, whom the box would refuse", async () => {
    me = SECOND;
    render(<BackgroundTaskInline taskId="t1" />);
    await screen.findByTestId("settings-task-log-toggle");
    await settle();
    expect(screen.queryByTestId("settings-task-cancel")).toBeNull();
  });

  it("has none when the box could not say who is signed in", async () => {
    me = null;
    render(<BackgroundTaskInline taskId="t1" />);
    await screen.findByTestId("settings-task-log-toggle");
    await settle();
    expect(screen.queryByTestId("settings-task-cancel")).toBeNull();
  });

  it("has none while the box has not said yet", async () => {
    me = SECOND;
    const answered = fetch;
    vi.stubGlobal("fetch", vi.fn((input: string | URL) => (String(input) === "/setup-api/users/me" ? new Promise(() => {}) : answered(input))));
    render(<BackgroundTaskInline taskId="t1" />);
    await screen.findByTestId("settings-task-log-toggle");
    await settle();
    expect(screen.queryByTestId("settings-task-cancel")).toBeNull();
  });
});
