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
// What the desktop hands the screensaver, as attributes. Its idle timer is
// src/tests/components/screensaver.test.tsx's.
vi.mock("@/components/Screensaver", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/Screensaver")>()),
  default: (props: { appId: string | null; url: string | null; name: string; minutes: number }) => (
    <div
      data-testid="screensaver-props"
      data-app={props.appId ?? ""}
      data-url={props.url ?? ""}
      data-name={props.name}
      data-minutes={props.minutes}
    />
  ),
}));

/**
 * The screensaver setting (TASK-3677): read from the box with the other
 * appearance preferences, shown in Settings → Look and language, saved back.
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

function screensaverProps() {
  const el = screen.getByTestId("screensaver-props");
  return { app: el.dataset.app, url: el.dataset.url, name: el.dataset.name, minutes: el.dataset.minutes };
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

describe("desktop screensaver setting", () => {
  it("reads the box's choice and hands the screensaver that app and those minutes", async () => {
    stored = { ...INSTALLED, ui_screensaver_app: "solar-system", ui_screensaver_minutes: 5 };
    await mountDesktop();
    await waitFor(() => expect(screensaverProps()).toEqual({
      app: "solar-system", url: "/apps/solar-system/", name: "Solar System", minutes: "5",
    }));

    await openAppearanceSettings();
    const select = await screen.findByTestId("screensaver-app", {}, PAINTS_SOON) as HTMLSelectElement;
    expect(select.value).toBe("solar-system");
    // Off, and only the installed app that has a page.
    expect(Array.from(select.options).map((o) => o.value)).toEqual(["", "solar-system"]);
    expect((screen.getByTestId("screensaver-minutes") as HTMLInputElement).value).toBe("5");
  });

  it("is Off on a box that never chose, and writes nothing for it", async () => {
    stored = { ...INSTALLED };
    await mountDesktop();
    await openAppearanceSettings();
    const select = await screen.findByTestId("screensaver-app", {}, PAINTS_SOON) as HTMLSelectElement;
    expect(select.value).toBe("");
    const minutes = screen.getByTestId("screensaver-minutes") as HTMLInputElement;
    expect(minutes.value).toBe("10");
    expect(minutes.disabled).toBe(true);
    expect(screensaverProps().app).toBe("");
    // Past the writer's 500 ms debounce: still nothing about the screensaver.
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(screensaverWrites()).toEqual([]);
  });

  it("is Off when the chosen app is no longer installed", async () => {
    stored = { ...INSTALLED, installed_apps: ["notes-skill"], ui_screensaver_app: "solar-system" };
    await mountDesktop();
    await openAppearanceSettings();
    const select = await screen.findByTestId("screensaver-app", {}, PAINTS_SOON) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(screensaverProps().app).toBe("");
  });

  it("saves the app and the minutes the owner picks, and Off", async () => {
    stored = { ...INSTALLED };
    await mountDesktop();
    await openAppearanceSettings();
    const select = await screen.findByTestId("screensaver-app", {}, PAINTS_SOON);

    fireEvent.change(select, { target: { value: "solar-system" } });
    await waitFor(() => expect(screensaverWrites().at(-1)).toEqual({ ui_screensaver_app: "solar-system" }), PAINTS_SOON);
    // A delay change writes the delay alone: it never carries the app over
    // an Off another tab saved meanwhile.
    fireEvent.change(screen.getByTestId("screensaver-minutes"), { target: { value: "1" } });
    await waitFor(() => expect(screensaverWrites().at(-1)).toEqual({ ui_screensaver_minutes: 1 }), PAINTS_SOON);
    expect(screensaverProps()).toMatchObject({ app: "solar-system", minutes: "1" });

    fireEvent.change(select, { target: { value: "" } });
    await waitFor(() => expect(screensaverWrites().at(-1)).toEqual({ ui_screensaver_app: "" }), PAINTS_SOON);
    expect(screensaverProps().app).toBe("");
  });
});
