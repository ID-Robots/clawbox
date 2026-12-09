import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { snapshotDesktop, type DesktopState } from "@/lib/desktop-state";
import { mobileBackDepth, resetMobileBackForTests } from "@/lib/mobile-back";
import { resetPhoneSnapshotsForTests } from "@/components/PhoneRecents";

// TASK-3385: on the phone, Home and a switch in Recents used to unmount the
// app on screen, so an unsaved edit in the Files editor was gone when the
// window came back. A window that has been on screen now stays mounted,
// hidden, with its draft — and claims no Back while it is off screen.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/SettingsApp", () => ({ default: () => <div data-testid="settings-app-stub" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const ISO = "2026-09-01T10:00:00.000Z";

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
}

let saved: DesktopState | null = null;

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  resetMobileBackForTests();
  resetPhoneSnapshotsForTests();
  window.localStorage.clear();
  Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 844, configurable: true });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.includes("/setup-api/desktop/state")) return answer(method === "PUT" ? { ok: true } : { user: "clawbox", state: saved });
    if (url.includes("/setup-api/preferences")) return answer(method === "GET" ? { desktop_apps: ["settings", "files"] } : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (url.includes("/setup-api/files/notes.txt")) return answer("saved text");
    if (url.includes("/setup-api/files?dir=")) return answer({ files: [{ name: "notes.txt", type: "file", size: 10, modified: ISO }] });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 768, configurable: true });
});

/** Opens notes.txt in the Files window on screen and types over it. */
async function typeDraft() {
  const win = await screen.findByTestId("mobile-app-window");
  fireEvent.doubleClick(await within(win).findByTitle("notes.txt"));
  const editor = await within(win).findByRole("textbox", { name: "notes.txt" });
  await waitFor(() => expect(editor).toHaveValue("saved text"));
  fireEvent.change(editor, { target: { value: "unsaved draft" } });
  expect(editor).toHaveValue("unsaved draft");
}

/** Taps the Recents card of `title` and returns the window that comes on screen. */
async function switchTo(title: string) {
  fireEvent.click(screen.getByTestId("shelf-recents-button"));
  const card = (await screen.findAllByTestId("phone-recents-card")).find((c) => c.textContent?.includes(title));
  fireEvent.click(within(card!).getByTestId("phone-recents-switch"));
  await waitFor(() => expect(screen.queryByTestId("phone-recents")).toBeNull());
  return screen.findByTestId("mobile-app-window");
}

describe("an unsaved Files edit on the phone", () => {
  it("is still there after Home and back through Recents, with Files the only app", async () => {
    saved = snapshotDesktop([
      { id: "files-1", appId: "files", zIndex: 100, minimized: false, x: 0, y: 0, width: 390, height: 700 },
    ], { savedAt: 1 });
    render(<ChromeDesktop />);
    await typeDraft();
    expect(mobileBackDepth()).toBe(1);

    fireEvent.click(screen.getByTestId("shelf-home-handle"));
    await waitFor(() => expect(screen.queryByTestId("mobile-app-window")).toBeNull());
    // Off screen: not drawn (opacity too, so no child with a transition
    // shows through), nothing in it can be reached, and its Back level is let go.
    expect(document.querySelector(".mobile-app-window[inert]")).toHaveStyle({ visibility: "hidden", opacity: "0" });
    expect(screen.queryByRole("textbox", { name: "notes.txt" })).toBeNull();
    expect(mobileBackDepth()).toBe(0);

    const win = await switchTo("Files");
    expect(within(win).getByRole("textbox", { name: "notes.txt" })).toHaveValue("unsaved draft");
    expect(mobileBackDepth()).toBe(1);
  });

  it("is still there after switching to another app in Recents and back", async () => {
    saved = snapshotDesktop([
      { id: "settings-1", appId: "settings", zIndex: 100, minimized: true, x: 0, y: 0, width: 390, height: 700 },
      { id: "files-1", appId: "files", zIndex: 101, minimized: false, x: 0, y: 0, width: 390, height: 700 },
    ], { savedAt: 1 });
    render(<ChromeDesktop />);
    await typeDraft();

    const settings = await switchTo("Settings");
    expect(within(settings).getByTestId("settings-app-stub")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "notes.txt" })).toBeNull();
    expect(mobileBackDepth()).toBe(0);

    const files = await switchTo("Files");
    expect(within(files).getByRole("textbox", { name: "notes.txt" })).toHaveValue("unsaved draft");
  });
});
