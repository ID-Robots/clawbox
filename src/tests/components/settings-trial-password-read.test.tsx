import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import { translations } from "@/lib/translations";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { handoffSettingsSection } from "@/lib/ui-events";

/**
 * Settings → System → Device, password card, in a browser a trial link signed
 * in (TASK-3117): a failed read of "has the owner still to choose a password?"
 * is not a "no". The card says the box could not be asked and offers to ask
 * again, instead of a current-password field with no sign.
 */

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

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

const OWNER = { username: "clawbox", isOwner: true, multiUser: true, openclawShared: false };
const GiB = 1024 ** 3;
const STATS = {
  overview: { hostname: "clawbox", os: "Ubuntu", kernel: "5.15", uptime: "1h", arch: "x64", platform: "linux" },
  cpu: { usage: 10, model: "CPU", cores: 8, loadAvg: ["1.00", "1.00", "1.00"], speed: 1900 },
  memory: { total: 16 * GiB, used: 4 * GiB, free: 12 * GiB, usedPercent: 25, swap: { used: 0, total: 0, percent: 0 } },
  temperature: { value: null },
  gpu: null,
  storage: [],
  network: [],
  timestamp: 0,
};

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

function jsonResponse(data: unknown, status = 200) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(data) });
}

let trialReads = 0;

beforeEach(() => {
  _resetSessionUserForTest();
  trialReads = 0;
  document.cookie = "clawbox_trial=1; Path=/";
  vi.stubGlobal("fetch", vi.fn((input: string | URL | undefined) => {
    const url = String(input ?? "");
    if (url === "/setup-api/trial") {
      trialReads += 1;
      // The first read fails; the one the owner asks for answers.
      return trialReads === 1 ? jsonResponse({}, 503) : jsonResponse({ trial: true, passwordPending: true });
    }
    if (url === "/setup-api/users/me") return jsonResponse(OWNER);
    if (url.startsWith("/setup-api/system/stats")) return jsonResponse(STATS);
    if (url === "/setup-api/users") return jsonResponse({ owner: { username: "clawbox" }, users: [], currentUser: "clawbox", signIn: { available: true } });
    if (url === "/setup-api/update/status") return jsonResponse({ phase: "idle", steps: [] });
    if (url.startsWith("/setup-api/update/versions")) {
      return jsonResponse({ clawbox: { current: "v1.0.0", target: null }, openclaw: { current: "1.0.0", target: null } });
    }
    if (url === "/setup-api/providers/status") return jsonResponse({ harness: "openclaw", defaultProvider: null, degraded: false, providers: [] });
    if (url === "/setup-api/setup/status") return jsonResponse({ setup_complete: true });
    if (url === "/setup-api/harness/active") return jsonResponse({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return jsonResponse({});
  }));
});

afterEach(() => {
  document.cookie = "clawbox_trial=; Max-Age=0; Path=/";
  vi.unstubAllGlobals();
});

describe("Settings → Your password: a trial's password state that could not be read", () => {
  it("says so on the password card and asks again on Retry", async () => {
    handoffSettingsSection("password");
    render(<SettingsApp ui={ui} />);
    const panel = await screen.findByRole("region", { name: "Your password" });
    const unread = await within(panel).findByTestId("trial-password-unread");
    expect(unread).toHaveTextContent("ClawBox could not check whether this trial still needs a password of yours.");
    expect(within(panel).queryByTestId("trial-password-hint")).toBeNull();

    fireEvent.click(within(unread).getByRole("button", { name: "Retry" }));
    await within(panel).findByTestId("trial-password-hint");
    await waitFor(() => expect(within(panel).queryByTestId("trial-password-unread")).toBeNull());
    expect(trialReads).toBe(2);
    expect(within(panel).queryByLabelText("Current password")).toBeNull();
  });
});

describe("Settings → Your password: the confirm window", () => {
  it("hides the new password again each time it opens", async () => {
    trialReads = 1;
    handoffSettingsSection("password");
    render(<SettingsApp ui={ui} />);
    fireEvent.change(await screen.findByLabelText("New password"), { target: { value: "correct-horse-9" } });
    fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "correct-horse-9" } });
    const ask = () => fireEvent.click(screen.getByRole("button", { name: translations.en["settings.security.updatePassword"] }));
    ask();
    fireEvent.click(await screen.findByRole("button", { name: translations.en["settings.security.revealPassword"] }));
    expect(screen.getByText("correct-horse-9")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: translations.en["cancel"] }));
    await waitFor(() => expect(screen.queryByText("correct-horse-9")).toBeNull());
    ask();
    await screen.findByRole("button", { name: translations.en["settings.security.revealPassword"] });
    expect(screen.queryByText("correct-horse-9")).toBeNull();
  });
});
