import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";

// As in desktop-wallpaper-upload.test.tsx: neither draws a wallpaper, and
// mounting them for every case starves the worker pool.
vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({
  default: () => null,
  CHAT_PANEL_GAP: 12,
}));

/**
 * The live wallpaper on the desktop (TASK-3678): the choice is read from and
 * saved with the appearance preferences (`wp_live`), the app is drawn in the
 * wallpaper layer behind the icons, and the frame is gone while a maximized
 * window covers the desktop. A box that holds no choice draws nothing.
 */

// Whole-desktop mounts; listed in src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const PAINTS_SOON = { timeout: 8_000 };

const SOLAR = {
  name: "Solar System",
  color: "#0b1d3a",
  iconUrl: "",
  webappUrl: "/apps/solar-system/",
};

/** The preferences the box answers on mount. */
let prefs: Record<string, unknown> = {};
/** Every preference body the desktop POSTed, in order. */
const saved: Record<string, unknown>[] = [];

function answer(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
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
    if (url.includes("/setup-api/preferences?all=1")) return answer(prefs);
    return answer({});
  }));
}

function liveLayer(): HTMLElement | null {
  return screen.queryByTestId("live-wallpaper");
}

/** The bodies that carried `wp_live`, in order. */
function savedLive(): Record<string, unknown>[] {
  return saved.filter((body) => "wp_live" in body);
}

async function mountDesktop() {
  render(<ChromeDesktop />);
  await waitFor(() => expect(screen.getByTestId("desktop-root")).toBeTruthy());
  // The installed app's icon is on the grid once the preference load landed.
  await waitFor(() => expect(document.querySelector('[data-desktop-icon-id="solar-system"]')).not.toBeNull(), PAINTS_SOON);
  await import("@/lib/translations");
  await vi.dynamicImportSettled();
  await act(async () => {});
}

async function openAppearanceSettings() {
  fireEvent.contextMenu(screen.getByTestId("desktop-surface"));
  const menu = await screen.findByTestId("desktop-context-menu", {}, PAINTS_SOON);
  const settings = Array.from(menu.querySelectorAll("button"))
    .find((b) => /settings/i.test(b.textContent || ""));
  expect(settings).toBeTruthy();
  fireEvent.click(settings!);
  fireEvent.click(await screen.findByRole("button", { name: /look and language/i }, PAINTS_SOON));
}

beforeAll(async () => {
  await import("@/components/SettingsApp");
});

beforeEach(() => {
  window.localStorage.clear();
  prefs = { installed_apps: ["solar-system"], installed_meta: { "solar-system": SOLAR } };
  saved.length = 0;
  resetHarnessCache();
  Element.prototype.scrollIntoView = vi.fn();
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

describe("live wallpaper on the desktop", () => {
  it("is off on a box that holds no choice: no frame, and nothing is written", async () => {
    await mountDesktop();
    expect(liveLayer()).toBeNull();
    expect(document.querySelector("iframe")).toBeNull();
    // Well past the 500 ms debounce of the appearance write.
    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(savedLive()).toEqual([]);
  });

  it("draws nothing for a saved app that is no longer installed", async () => {
    prefs = { ...prefs, wp_live: "gone-app" };
    await mountDesktop();
    expect(liveLayer()).toBeNull();
  });

  it("draws the saved app over the whole desktop, behind the icons, at the saved opacity", async () => {
    prefs = { ...prefs, wp_live: "solar-system", wp_opacity: 70 };
    await mountDesktop();
    const layer = await waitFor(() => {
      const el = liveLayer();
      expect(el).not.toBeNull();
      return el!;
    }, PAINTS_SOON);
    const iframe = layer.querySelector("iframe")!;
    expect(iframe.getAttribute("src")).toBe("/apps/solar-system/?screensaver=1");
    expect(iframe.style.pointerEvents).toBe("none");
    expect(iframe.getAttribute("tabindex")).toBe("-1");
    expect(iframe.style.opacity).toBe("0.7");
    // A child of the desktop element itself (it spans every monitor), and
    // before the icon surface, which paints over it.
    expect(layer.parentElement).toBe(screen.getByTestId("desktop-root"));
    const surface = screen.getByTestId("desktop-surface");
    expect(layer.compareDocumentPosition(surface) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("removes the frame while a maximized window covers the desktop and puts it back when restored", async () => {
    prefs = { ...prefs, wp_live: "solar-system" };
    await mountDesktop();
    await waitFor(() => expect(liveLayer()).not.toBeNull(), PAINTS_SOON);
    await openAppearanceSettings();
    // A window that does not cover the desktop leaves it alone.
    expect(liveLayer()).not.toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: /^maximi[sz]e$/i }, PAINTS_SOON));
    await waitFor(() => expect(liveLayer()).toBeNull(), PAINTS_SOON);
    expect(document.querySelector("iframe[src*='screensaver=1']")).toBeNull();

    fireEvent.click(await screen.findByRole("button", { name: /^restore$/i }, PAINTS_SOON));
    await waitFor(() => expect(liveLayer()).not.toBeNull(), PAINTS_SOON);
  });

  it("picking an app in Settings saves it as its own write and draws it; Off saves \"\" and removes it", async () => {
    await mountDesktop();
    await openAppearanceSettings();
    const select = await screen.findByRole("combobox", { name: /live wallpaper/i }, PAINTS_SOON) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ["", "Off"],
      ["solar-system", "Solar System"],
    ]);
    expect(screen.getByText(/graphics chip busy all the time/i)).toBeTruthy();

    fireEvent.change(select, { target: { value: "solar-system" } });
    await waitFor(() => expect(liveLayer()).not.toBeNull(), PAINTS_SOON);
    await waitFor(() => expect(savedLive().at(-1)?.wp_live).toBe("solar-system"), PAINTS_SOON);
    // A write of its own: an appearance write from a stale tab must not carry it back.
    expect(savedLive().at(-1)).not.toHaveProperty("wp_fit");

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(liveLayer()).toBeNull(), PAINTS_SOON);
    await waitFor(() => expect(savedLive().at(-1)?.wp_live).toBe(""), PAINTS_SOON);
  });
});
