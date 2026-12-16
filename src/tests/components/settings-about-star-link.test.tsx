import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { translations } from "@/lib/translations";

vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    locale: "en",
    setLocale: () => {},
    t: (key: string, params?: Record<string, string | number>) => {
      let s = translations.en[key] ?? key;
      for (const [k, v] of Object.entries(params ?? {})) s = s.replaceAll(`{${k}}`, String(v));
      return s;
    },
  }),
}));
vi.mock("next/image", () => ({ default: (props: Record<string, unknown>) => <img alt="" {...props} /> }));
vi.mock("@/components/TelegramConfiguringOverlay", () => ({ default: () => null }));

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

describe("Settings → About: Star ClawBox on GitHub", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn((input: string | URL | undefined) => {
      const url = String(input ?? "");
      if (url.startsWith("/setup-api/update/versions")) {
        return jsonResponse({ clawbox: { current: "v4.0.0", target: null, updateAvailable: false }, openclaw: { current: "2.0.0", target: null } });
      }
      if (url.startsWith("/setup-api/system/stats")) return jsonResponse({ overview: { hostname: "clawbox", os: "Linux", kernel: "5.15", arch: "arm64", platform: "linux", uptime: "1h" } });
      if (url === "/setup-api/providers/status") return jsonResponse({ harness: "openclaw", defaultProvider: "clawai", degraded: false, providers: [] });
      if (url === "/setup-api/ai-models/status") return jsonResponse({ connected: false, provider: null, providerLabel: null, mode: null, model: null });
      if (url === "/setup-api/ai-models/oauth/providers") return jsonResponse({ providers: [] });
      if (url === "/setup-api/wifi/status") return jsonResponse({ connected: false, ssid: null });
      if (url === "/setup-api/update/status") return jsonResponse({ phase: "idle", steps: [] });
      return jsonResponse({});
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("links to the repository in a new tab", async () => {
    render(<SettingsApp ui={ui} />);
    await screen.findByRole("navigation");
    fireEvent.click(screen.getByRole("button", { name: new RegExp(translations.en["settings.about"]) }));

    const link = await screen.findByRole("link", { name: new RegExp(translations.en["settings.starOnGitHub"]) });
    expect(link).toHaveAttribute("href", "https://github.com/ID-Robots/clawbox");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
  });
});
