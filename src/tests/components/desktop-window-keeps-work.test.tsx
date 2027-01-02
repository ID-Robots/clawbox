import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { snapshotDesktop, type DesktopState } from "@/lib/desktop-state";
import { resetMobileBackForTests } from "@/lib/mobile-back";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-4061: minimizing a window took its app off the page, and closing one
// asked nothing, so a text typed in the Files editor was gone either way, and
// Settings came back on Home with an empty search. The desktop, Files and
// Settings are the real ones; the box behind them is stubbed.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/LiveActivityApp", () => ({ default: () => <p data-testid="live-activity-stub" /> }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ISO = "2026-09-01T10:00:00.000Z";
const DRAFT = "a line that is not saved";

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
}

const VAULT = {
  initialised: true, plugin: { state: "wired", vault: "/tmp/vault" }, git: { branch: "main", head: null, commits: 1 }, lint: { errors: 0, warnings: 0, ok: true },
  vault: { path: "/tmp/vault", pages: 1, invalidPages: 0, verifiedPages: 0, claims: 0, domains: [], truncated: false },
};
const VAULT_KEPT = {
  ingest: { exclude: [".git"], skipCodeProjects: true, parallel: 4, folders: [] }, nightly: { enabled: true, time: "03:00" },
  contradictions: { enabled: true }, domains: [], golden: { enabled: true, maxQuestions: 50 }, verification: { perOwner: 5, outbound: false, languages: [] },
};
const VAULT_SETTINGS = {
  settings: VAULT_KEPT, defaults: VAULT_KEPT,
  limits: { ingestParallel: { min: 1, max: 256 }, ingestFolders: 20, domains: 100 }, nightly: { nextRunAt: null }, rates: {},
};

let saved: DesktopState | null = null;
let fetched: string[] = [];

function screenSize(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
}

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  resetMobileBackForTests();
  fetched = [];
  window.localStorage.clear();
  window.localStorage.setItem("clawbox.files.viewMode", "grid");
  screenSize(1440, 900);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    fetched.push(url);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: saved } : { ok: true });
    if (url.includes("/setup-api/preferences")) return answer(read ? { desktop_apps: ["settings", "files"] } : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (/\/setup-api\/files\/(Documents\/)?notes\.txt$/.test(url)) return answer("saved text");
    if (url.endsWith("/setup-api/prime-radiant/status")) return answer(VAULT);
    if (url.endsWith("/setup-api/prime-radiant/settings")) return answer(read ? VAULT_SETTINGS : { ...VAULT_SETTINGS, settings: { ...VAULT_KEPT, ingest: { ...VAULT_KEPT.ingest, exclude: [DRAFT] } } });
    if (url.includes("/setup-api/files?dir=")) {
      const notes = { name: "notes.txt", type: "file", size: 10, modified: ISO };
      const inRoot = new URL(url, "http://box").searchParams.get("dir") === "";
      return answer({ files: inRoot ? [{ name: "Documents", type: "directory", size: null, modified: ISO }, notes] : [notes] });
    }
    return { ...answer({}), ok: false, status: 404 };
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  screenSize(1024, 768);
});

async function desktop(...windows: { id: string; appId: string; minimized?: boolean }[]) {
  saved = snapshotDesktop(windows.map((win, i) => ({ zIndex: 100 + i, minimized: false, x: 40 + 30 * i, y: 40 + 30 * i, width: 900, height: 600, ...win })), { savedAt: 1 });
  render(<ChromeDesktop />);
  await screen.findByTestId("desktop-root");
}

const win = (appId: string) => screen.queryByTestId(`chrome-window-${appId}`);
const shown = (appId: string) => screen.findByTestId(`chrome-window-${appId}`);
const press = (appId: string, name: "Minimize" | "Close") => fireEvent.click(within(win(appId)!.querySelector<HTMLElement>("[data-window-controls]")!).getByRole("button", { name }));
const shelf = (appId: string) => fireEvent.click(screen.getByTestId(`shelf-app-${appId}`));
/** jsdom knows `inert` as an attribute only. */
const onScreen = (el: HTMLElement | null) => el !== null && !el.hasAttribute("inert");
/** Minimizes with the title bar's button, which waits for its animation. */
async function minimize(appId: string) {
  press(appId, "Minimize");
  await waitFor(() => expect(onScreen(win(appId))).toBe(false));
}
async function restore(appId: string) {
  shelf(appId);
  await waitFor(() => expect(onScreen(win(appId))).toBe(true));
}
/** Opens notes.txt in a Files window and types over it. */
async function typeDraft(root: HTMLElement) {
  fireEvent.doubleClick(await within(root).findByTitle("notes.txt"));
  const editor = await within(root).findByRole("textbox", { name: "notes.txt" });
  await waitFor(() => expect(editor).toHaveValue("saved text"));
  fireEvent.change(editor, { target: { value: DRAFT } });
}
const question = (root: HTMLElement) => within(root).queryByRole("alertdialog", { name: /Discard unsaved changes/ });
const files = { id: "files-1", appId: "files" };

describe("a minimized window", () => {
  it("has the unsaved text and the open folder when it comes back", async () => {
    await desktop(files);
    fireEvent.doubleClick(await within(await shown("files")).findByTitle("Documents"));
    await within(win("files")!).findByText("~/Documents");
    await typeDraft(win("files")!);

    await minimize("files");
    await restore("files");
    expect(within(win("files")!).getByRole("textbox", { name: "notes.txt" })).toHaveValue(DRAFT);
    expect(within(win("files")!).getByText("~/Documents")).toBeInTheDocument();
  });

  it("has the page and the search of Settings when it comes back", async () => {
    await desktop({ id: "settings-1", appId: "settings" });
    fireEvent.click(await within(await shown("settings")).findByTestId("settings-nav-appearance", {}, { timeout: 10_000 }));
    const page = () => within(win("settings")!).getByTestId("settings-nav-appearance");
    await waitFor(() => expect(page()).toHaveAttribute("aria-current"));
    fireEvent.change(within(win("settings")!).getByTestId("settings-search"), { target: { value: "wallpaper" } });

    await minimize("settings");
    await restore("settings");
    expect(within(win("settings")!).getByTestId("settings-search")).toHaveValue("wallpaper");
    fireEvent.change(within(win("settings")!).getByTestId("settings-search"), { target: { value: "" } });
    expect(page()).toHaveAttribute("aria-current");
  });

  it("is out of sight, of the Tab order and of a screen reader", async () => {
    await desktop(files);
    await typeDraft(await shown("files"));
    const editor = screen.getByRole("textbox", { name: "notes.txt" });
    await minimize("files");

    // Still on the page, and out of reach there: `inert` takes it from the mouse, from Tab and from a screen reader.
    expect(editor.isConnected).toBe(true);
    expect(win("files")).toHaveAttribute("inert");
    expect(win("files")).toHaveStyle({ visibility: "hidden", opacity: "0" });
    expect(editor).not.toBeVisible();
    expect(screen.queryByRole("textbox", { name: "notes.txt" })).toBeNull();
  });

  it("keeps quiet: Settings asks the box for no figures until it is back", async () => {
    const set = vi.spyOn(globalThis, "setInterval");
    const clear = vi.spyOn(globalThis, "clearInterval");
    /** Home's look at the figures: the clocks set for it that still run. */
    const clocks = () => set.mock.results.filter((one, i) => set.mock.calls[i][1] === 15_000 && !clear.mock.calls.some(([id]) => id === one.value)).length;
    const asked = () => fetched.filter((url) => url.includes("/system/stats?")).length;
    await desktop();
    await screen.findByTestId("shelf-app-settings");
    const others = clocks();
    shelf("settings");
    await shown("settings");
    await waitFor(() => expect(clocks()).toBe(others + 1), { timeout: 10_000 });

    await minimize("settings");
    await waitFor(() => expect(clocks()).toBe(others));
    const before = asked();
    await restore("settings");
    await waitFor(() => expect(clocks()).toBe(others + 1));
    expect(asked()).toBe(before + 1);
  });

  it("still leaves the page where its app holds no text and reads on a clock", async () => {
    await desktop({ id: "live-activity-1", appId: "live-activity" });
    await screen.findByTestId("live-activity-stub");
    await minimize("live-activity");
    expect(screen.queryByTestId("live-activity-stub")).toBeNull();
  });

  it("restored minimized by a reload, is mounted once it is opened", async () => {
    await desktop({ ...files, minimized: true });
    await screen.findByTestId("shelf-app-files");
    expect(win("files")).toBeNull();
    await restore("files");
    expect(await within(win("files")!).findByTitle("notes.txt")).toBeInTheDocument();
  });
});

describe("closing a window", () => {
  it("over unsaved text asks first: Cancel keeps both, Discard closes it", async () => {
    await desktop(files);
    await typeDraft(await shown("files"));

    press("files", "Close");
    expect(question(win("files")!)).toBeInTheDocument();
    fireEvent.click(within(question(win("files")!)!).getByRole("button", { name: "Cancel" }));
    expect(question(win("files")!)).toBeNull();
    expect(within(win("files")!).getByRole("textbox", { name: "notes.txt" })).toHaveValue(DRAFT);

    press("files", "Close");
    fireEvent.click(within(question(win("files")!)!).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(win("files")).toBeNull());
  });

  it("without unsaved text asks nothing", async () => {
    await desktop(files);
    fireEvent.doubleClick(await within(await shown("files")).findByTitle("notes.txt"));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "notes.txt" })).toHaveValue("saved text"));
    press("files", "Close");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() => expect(win("files")).toBeNull());
  });

  it("the file's own X still closes the file only, after the window's question was cancelled", async () => {
    await desktop(files);
    await typeDraft(await shown("files"));
    press("files", "Close");
    fireEvent.click(within(question(win("files")!)!).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(win("files")!).getByTestId("files-viewer").querySelector<HTMLElement>('button[aria-label="Close"]')!);
    fireEvent.click(within(question(win("files")!)!).getByRole("button", { name: "Discard" }));
    expect(screen.queryByTestId("files-viewer")).toBeNull();
    expect(win("files")).not.toBeNull();
  });

  it("from the shelf's menu closes the rest and brings the one with unsaved text to the front to ask, minimized too", async () => {
    await desktop(files, { id: "files-2", appId: "files" });
    const [first] = await screen.findAllByTestId("chrome-window-files");
    await typeDraft(first);
    shelf("files");
    await waitFor(() => expect(onScreen(first)).toBe(false));

    fireEvent.contextMenu(screen.getByTestId("shelf-app-files"));
    fireEvent.click(await screen.findByText("Close", { selector: "button" }));
    await waitFor(() => expect(screen.getAllByTestId("chrome-window-files")).toEqual([first]));
    expect(onScreen(first)).toBe(true);
    fireEvent.click(within(question(first)!).getByRole("button", { name: "Cancel" }));
    expect(within(first).getByRole("textbox", { name: "notes.txt" })).toHaveValue(DRAFT);
  });

  it("by the browser's Back asks too", async () => {
    await desktop(files);
    await typeDraft(await shown("files"));
    fireEvent(window, new PopStateEvent("popstate", { state: null }));
    await waitFor(() => expect(question(win("files")!)).toBeInTheDocument());
    fireEvent.click(within(question(win("files")!)!).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(win("files")).toBeNull());
  });

  it("in the phone's Recents brings it on screen and asks there", async () => {
    screenSize(390, 844);
    await desktop(files);
    await typeDraft(await screen.findByTestId("mobile-app-window"));
    fireEvent.click(screen.getByTestId("shelf-home-handle"));
    await waitFor(() => expect(screen.queryByTestId("mobile-app-window")).toBeNull());

    fireEvent.click(screen.getByTestId("shelf-recents-button"));
    const card = (await screen.findAllByTestId("phone-recents-card")).find((one) => one.textContent?.includes("Files"))!;
    fireEvent.click(within(card).getByTestId("phone-recents-close"));
    const phone = await screen.findByTestId("mobile-app-window");
    expect(screen.queryByTestId("phone-recents")).toBeNull();
    fireEvent.click(within(question(phone)!).getByRole("button", { name: "Cancel" }));
    expect(within(phone).getByRole("textbox", { name: "notes.txt" })).toHaveValue(DRAFT);
  });
});

describe("closing Prime Radiant", () => {
  const app = "prime-radiant";
  const asked = () => screen.queryByTestId("prime-radiant-discard");
  const exclude = async () => {
    fireEvent.click(await within(win(app)!).findByTestId("prime-radiant-exclude-open", {}, { timeout: 5_000 }));
    return screen.findByTestId("prime-radiant-exclude");
  };
  const page = async (name: RegExp) => fireEvent.click(await within(win(app)!).findByRole("button", { name }, { timeout: 10_000 }));
  async function open() {
    await desktop({ id: "prime-radiant-1", appId: app });
    await shown(app);
    await page(/^Settings$/);
    return exclude();
  }

  it("over unsaved settings asks first, from another of its pages too: Cancel keeps both, Discard closes it", async () => {
    fireEvent.change(await open(), { target: { value: DRAFT } });
    await page(/^Pages$/);
    press(app, "Close");
    fireEvent.click(within(asked()!).getByRole("button", { name: "Cancel" }));
    expect(asked()).toBeNull();
    await page(/^Settings$/);
    expect(await exclude()).toHaveValue(DRAFT);

    press(app, "Close");
    fireEvent.click(within(asked()!).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(win(app)).toBeNull());
  });

  it("with its settings put back asks nothing, by Undo and by hand", async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: DRAFT } });
    fireEvent.change(box, { target: { value: ".git" } });
    expect(screen.queryByTestId("prime-radiant-settings-undo")).toBeNull();
    fireEvent.change(box, { target: { value: DRAFT } });
    fireEvent.click(screen.getByTestId("prime-radiant-settings-undo"));
    press(app, "Close");
    expect(asked()).toBeNull();
    await waitFor(() => expect(win(app)).toBeNull());
  });

  it("with its settings saved asks nothing", async () => {
    fireEvent.change(await open(), { target: { value: DRAFT } });
    fireEvent.click(screen.getByTestId("prime-radiant-settings-save"));
    await waitFor(() => expect(screen.queryByTestId("prime-radiant-settings-save")).toBeNull());
    press(app, "Close");
    expect(asked()).toBeNull();
    await waitFor(() => expect(win(app)).toBeNull());
  });
});
