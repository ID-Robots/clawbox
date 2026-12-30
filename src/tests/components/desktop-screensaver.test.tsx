import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";

// The whole desktop shell, as in desktop-wallpaper-delete.test.tsx: neither the
// mascot nor the chat popup has anything to do with the screensaver.
vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  default: () => null,
  CHAT_PANEL_GAP: 12,
}));
/**
 * There is no screensaver (TASK-4052): a box that has one stored from an
 * earlier version starts as any other, never covers the screen and says
 * nothing more about it.
 */

// Mounts the whole desktop once per case and waits on the 500 ms debounced
// preference POST — the same ceilings as the wallpaper suites.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const PAINTS_SOON = { timeout: 8_000 };

/** The preferences the box answers on mount. */
let stored: Record<string, unknown> = {};
/** Every preference body the desktop POSTed, in order. */
const saved: Record<string, unknown>[] = [];

const INSTALLED = {
  installed_apps: ["solar-system", "notes-skill"],
  installed_meta: {
    "solar-system": { name: "Solar System", color: "#000", iconUrl: "", webappUrl: "/apps/solar-system/" },
    // A skill: nothing to show.
    "notes-skill": { name: "Notes", color: "#000", iconUrl: "" },
  },
};

function answer(body: unknown) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/preferences") && init?.method === "POST") {
      try { saved.push(JSON.parse(String(init.body)) as Record<string, unknown>); } catch { /* not ours */ }
      return answer({ ok: true });
    }
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (url.includes("/setup-api/preferences?all=1")) return answer(stored);
    return answer({});
  }));
}

function screensaverWrites() {
  return saved.filter((body) => "ui_screensaver_app" in body || "ui_screensaver_minutes" in body);
}

async function mountDesktop() {
  render(<ChromeDesktop />);
  await waitFor(() => expect(screen.getByTestId("desktop-root")).toBeTruthy());
}

async function openAppearanceSettings() {
  fireEvent.contextMenu(screen.getByTestId("desktop-surface"));
  const menu = await screen.findByTestId("desktop-context-menu", {}, PAINTS_SOON);
  const settings = Array.from(menu.querySelectorAll("button")).find((b) => /settings/i.test(b.textContent || ""));
  expect(settings).toBeTruthy();
  fireEvent.click(settings!);
  fireEvent.click(await screen.findByRole("button", { name: /look and language/i }, PAINTS_SOON));
}

beforeAll(async () => {
  await import("@/components/SettingsApp");
});

beforeEach(() => {
  window.localStorage.clear();
  stored = {};
  saved.length = 0;
  resetHarnessCache();
  Element.prototype.scrollIntoView = vi.fn();
  // A plain function: the shared `matchMedia` mock is emptied after each case.
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent: () => false,
    }),
  });
  installFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetHarnessCache();
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  window.localStorage.clear();
});

describe("a box that has a screensaver stored", () => {
  it("starts normally, shows none and offers none", async () => {
    stored = { ...INSTALLED, ui_mascot_hidden: 1, ui_screensaver_app: "solar-system", ui_screensaver_minutes: 1 };
    await mountDesktop();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    } finally {
      vi.useRealTimers();
    }
    expect(document.querySelector("iframe")).toBeNull();
    expect(screen.queryByTestId("screensaver")).toBeNull();

    await openAppearanceSettings();
    expect(await screen.findByRole("group", { name: "Theme" }, PAINTS_SOON)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/screensaver/i);
    // The rest of the same save was read, and nothing is written back about it.
    expect(screen.getByRole("switch", { name: "Show Mascot" })).toHaveAttribute("aria-checked", "false");
    expect(screensaverWrites()).toEqual([]);
  });
});
