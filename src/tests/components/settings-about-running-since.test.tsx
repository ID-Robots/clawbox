import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { translations } from "@/lib/translations";

const lang = vi.hoisted(() => ({ locale: "en" }));
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    locale: lang.locale,
    setLocale: () => {},
    t: (key: string, params?: Record<string, string | number>) => {
      let s = translations[lang.locale as "en"][key] ?? key;
      for (const [k, v] of Object.entries(params ?? {})) s = s.replaceAll(`{${k}}`, String(v));
      return s;
    },
  }),
}));
vi.mock("next/image", () => ({ default: (props: Record<string, unknown>) => <img alt="" {...props} /> }));
vi.mock("@/components/TelegramConfiguringOverlay", () => ({ default: () => null }));

const noop = () => {};
const ui: UISettings = {
  wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false,
  wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
  onWallpaperChange: noop, onWpFitChange: noop, onWpBgColorChange: noop, onWpOpacityChange: noop,
  onMascotToggle: noop, onWallpaperUpload: noop, onCustomWallpaperDelete: noop,
};

let age: unknown;
const fetchMock = vi.fn((input: string | URL | undefined) => {
  const url = String(input ?? "");
  const data = url === "/setup-api/system/age" ? { age }
    : url.startsWith("/setup-api/system/stats") ? { overview: { arch: "arm64", platform: "linux" } }
    : url === "/setup-api/providers/status" ? { harness: "openclaw", providers: [] }
    : url === "/setup-api/ai-models/oauth/providers" ? { providers: [] }
    : url === "/setup-api/update/status" ? { phase: "idle", steps: [] } : {};
  return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(data) });
});

async function openAbout() {
  render(<SettingsApp ui={ui} />);
  await screen.findByRole("navigation");
  fireEvent.click(screen.getByTestId("settings-nav-more"));
  fireEvent.click(screen.getByRole("button", { name: new RegExp(translations[lang.locale as "en"]["set.about"]) }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/setup-api/system/age", expect.anything()));
  await screen.findByText("arm64 linux");
}

describe("Settings → About: how old the ClawBox is (TASK-3940)", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(navigator, "languages", "get").mockReturnValue(["en-GB", "en"]);
  });
  afterEach(() => {
    lang.locale = "en";
    fetchMock.mockClear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["en", "Running since1 February 2026 (10 months, 23 days)"],
    ["bg", "Работи от1 февруари 2026 г. (10 месеца и 23 дни)"],
  ])("says since when it runs, in the UI's language (%s)", async (locale, text) => {
    lang.locale = locale;
    age = { since: "2026-02-01", years: 0, months: 10, days: 23, birthday: false };
    await openAbout();
    expect((await screen.findByTestId("settings-about-running-since")).textContent).toBe(text);
  });

  it("shows no line on a box that never saved the date", async () => {
    age = null;
    await openAbout();
    expect(screen.queryByTestId("settings-about-running-since")).toBeNull();
  });
});
