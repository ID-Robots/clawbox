/**
 * Settings → Connections (TASK-3709): the owner's accounts elsewhere, each with
 * its state in plain words, on the page the Google card's old links land on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { dispatchOpenSettingsSection } from "@/lib/ui-events";
import { translations } from "@/lib/translations";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    locale: "en",
    localeResolved: true,
    setLocale: () => {},
    t: (key: string, params?: Record<string, string | number>) =>
      Object.entries(params ?? {}).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), translations.en[key] ?? key),
  }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/components/TelegramConfiguringOverlay", () => ({ default: () => null }));

const ui: UISettings = {
  wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false,
  wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
  onWallpaperChange: vi.fn(), onWpFitChange: vi.fn(), onWpBgColorChange: vi.fn(), onWpOpacityChange: vi.fn(),
  onMascotToggle: vi.fn(), onWallpaperUpload: vi.fn(), onCustomWallpaperDelete: vi.fn(),
};
const GOOGLE_OFF = { configured: false, connected: false, email: null, scopes: [], pending: false, ownClient: false };

type PendingWindow = Window & { __clawboxPendingSettingsSection?: unknown; __clawboxPendingSettingsFocus?: unknown };
let answers: Record<string, unknown>;

beforeEach(() => {
  _resetSessionUserForTest();
  answers = {
    "/setup-api/users/me": { username: "clawbox", isOwner: true, multiUser: false, openclawShared: false, orgMode: false },
    "/setup-api/google/connect": GOOGLE_OFF,
  };
  vi.stubGlobal("fetch", vi.fn((input: string | URL | undefined) => {
    const body = answers[String(input ?? "")] ?? {};
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as PendingWindow).__clawboxPendingSettingsSection;
  delete (window as PendingWindow).__clawboxPendingSettingsFocus;
});

/** Settings, opened from the desktop on Connections. */
async function openPage() {
  (window as PendingWindow).__clawboxPendingSettingsSection = "connections";
  render(<SettingsApp ui={ui} />);
  expect(await screen.findByRole("heading", { level: 2, name: "Connections" })).toBeInTheDocument();
}

describe("Settings → Connections", () => {
  it.each([["set up, not connected", true, "Not connected"], ["without its client id", false, "Not available on this ClawBox yet"]])(
    "shows Google %s", async (_what, configured, says) => {
      answers["/setup-api/google/connect"] = { ...GOOGLE_OFF, configured };
      await openPage();
      const card = screen.getByTestId("google-connect-panel");
      await waitFor(() => expect(within(card).getByTestId("google-connect-state")).toHaveTextContent(says));
      expect(within(card).queryAllByRole("button")).toHaveLength(configured ? 1 : 0);
    });

  it("is where the old link to the Google card lands, from a closed Settings and from an open one", async () => {
    dispatchOpenSettingsSection("channels", "set-google");
    const cold = render(<SettingsApp ui={ui} />);
    expect(await screen.findByTestId("google-connect-panel")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Connections" })).toBeInTheDocument();
    cold.unmount();

    render(<SettingsApp ui={ui} />);
    act(() => dispatchOpenSettingsSection("channels"));
    expect(await screen.findByTestId("settings-channels-list")).toBeInTheDocument();
    expect(screen.queryByTestId("google-connect-panel")).toBeNull();
    act(() => dispatchOpenSettingsSection("channels", "set-google"));
    expect(await screen.findByTestId("google-connect-panel")).toBeInTheDocument();
  });

  it("is where a search for the Google card goes", async () => {
    render(<SettingsApp ui={ui} />);
    fireEvent.change(await screen.findByTestId("settings-search"), { target: { value: "google calendar" } });
    fireEvent.click(await screen.findByTestId("settings-found-google"));
    expect(await screen.findByRole("heading", { level: 2, name: "Connections" })).toBeInTheDocument();
    expect(document.getElementById("set-google")).toContainElement(screen.getByTestId("google-connect-panel"));
  });
});
