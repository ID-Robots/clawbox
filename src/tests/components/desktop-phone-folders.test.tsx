import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { snapshotDesktop, type DesktopState } from "@/lib/desktop-state";
import { rememberPhoneChatClosed } from "@/lib/mobile-chat-first";
import { phoneCellsKey, type PhoneIconCells } from "@/lib/phone-icon-grid";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-3950: folders on the phone's home screen, on the desktop as a whole: a
// finger makes one, carries an app out of it, the menus do the same without
// dragging. The rules themselves: phone-folders.test.ts.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const DESKTOP = ["settings", "files", "terminal", "store"];
const grid = Object.fromEntries(DESKTOP.map((id, row) => [`desktop-${id}`, { row, col: 0 }]));
const F1 = "phone-folder:1";
let prefs: Record<string, unknown>;
let links: Array<Record<string, unknown>>;
let saved: Array<Record<string, unknown>>;
/** The windows the box brings back. */
let desktop: DesktopState | null;

const size = (width: number, height: number) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
};
const turn = (width: number, height: number) => act(() => { size(width, height); window.dispatchEvent(new Event("resize")); });

// Upright on 390x844: four columns of 97.5px, six rows of 118.67px from 24px down.
const CELL_H = (844 - 132) / 6;
const middleOf = (row: number, col: number): [number, number] => [(col + 0.5) * 97.5, 24 + (row + 0.5) * CELL_H];

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  rememberPhoneChatClosed(true);
  prefs = {
    desktop_apps: DESKTOP,
    icon_grid: grid,
    installed_apps: ["notes", "todo"],
    installed_meta: {
      notes: { name: "Notes", color: "#123456", iconUrl: "", webappUrl: "/apps/notes/" },
      todo: { name: "Todo", color: "#654321", iconUrl: "", webappUrl: "/apps/todo/" },
    },
  };
  links = [];
  saved = [];
  desktop = null;
  size(390, 844);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => window.innerWidth);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function rect(this: HTMLElement) {
    // The open folder's panel, in the middle of the screen; the grid otherwise.
    return this.dataset?.testid === "phone-folder-panel" ? new DOMRect(20, 300, 350, 200) : new DOMRect(0, 24, window.innerWidth, window.innerHeight - 132);
  });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: desktop } : { ok: true });
    if (url.includes("/setup-api/preferences")) {
      if (!read) saved.push(JSON.parse(String(init?.body ?? "{}")));
      return answer(read ? prefs : { ok: true });
    }
    if (url.includes("/setup-api/apps/public-link")) return answer({ links });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); size(1024, 768); });

const icon = (id: string) => document.querySelector<HTMLElement>(`[data-desktop-icon-id="${id}"]`);
const button = (id: string) => icon(id)!.querySelector("button")!;
const cellOf = (id: string) => ({ row: Math.round(parseFloat(icon(id)!.style.top) / (100 / 6)), col: Math.round(parseFloat(icon(id)!.style.left) / 25) });
const stored = () => JSON.parse(window.localStorage.getItem(phoneCellsKey("clawbox")) ?? "null") as PhoneIconCells | null;
const store = (value: Partial<PhoneIconCells>) => window.localStorage.setItem(phoneCellsKey("clawbox"), JSON.stringify({ cols: 4, rows: 6, cells: {}, ...value }));
const finger = (target: EventTarget, type: string, [x, y]: [number, number]) =>
  act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, pointerType: "touch", button: 0, clientX: x, clientY: y })); });
const lift = async (id: string, from: [number, number]) => {
  finger(button(id), "pointerdown", from);
  await act(async () => { await new Promise((r) => setTimeout(r, 600)); });
};
const drag = async (id: string, from: [number, number], ...points: [number, number][]) => {
  await lift(id, from);
  for (const p of points) finger(window, "pointermove", p);
};
const drop = (at: [number, number]) => finger(window, "pointerup", at);
const menuOf = async (id: string) => {
  fireEvent.contextMenu(button(id), { clientX: 200, clientY: 300 });
  return screen.findByTestId("desktop-context-menu");
};

async function home() {
  render(<ChromeDesktop />);
  await waitFor(() => expect(screen.getByTestId("phone-dock")).toBeInTheDocument());
  // The folders are the signed-in user's own, and the installed apps are read after
  // that: until both are there, the pages hold neither.
  await waitFor(() => {
    for (const id of Object.keys(stored()?.folders ?? {})) expect(icon(id), id).toBeTruthy();
    expect(document.querySelector('[data-desktop-icon-id="todo"], [data-folder-preview="todo"]')).toBeTruthy();
  });
}
const START = { notes: { row: 0, col: 0 }, todo: { row: 0, col: 1 }, "desktop-terminal": { row: 0, col: 2 }, "desktop-store": { row: 0, col: 3 } };
const FOLDER: Partial<PhoneIconCells> = { cells: { [F1]: { row: 1, col: 1 }, "desktop-store": { row: 0, col: 3 } }, folders: { [F1]: { name: "Work", apps: ["notes", "todo", "desktop-terminal"] } } };

describe("a folder made by dragging", () => {
  it("is shown while the finger is on the middle of an icon, and made by letting go there", async () => {
    store({ cells: START });
    await home();
    await drag("notes", middleOf(0, 0), middleOf(1, 0), middleOf(0, 1));
    expect(screen.getByTestId("phone-drop-folder")).toBeInTheDocument();
    // Near the edge it is the swap it always was, on an empty cell the move.
    finger(window, "pointermove", [middleOf(0, 1)[0] + 42, middleOf(0, 1)[1]]);
    expect(screen.queryByTestId("phone-drop-folder")).not.toBeInTheDocument();
    expect(screen.getByTestId("desktop-drop-cell")).toBeInTheDocument();
    finger(window, "pointermove", middleOf(4, 1));
    expect(screen.queryByTestId("phone-drop-folder")).not.toBeInTheDocument();
    finger(window, "pointermove", middleOf(0, 1));
    drop(middleOf(0, 1));

    await waitFor(() => expect(icon(F1)).toBeTruthy());
    expect(cellOf(F1)).toEqual({ row: 0, col: 1 });
    expect([icon("notes"), icon("todo")]).toEqual([null, null]);
    const folder = screen.getByRole("button", { name: "Folder, folder, 2 apps" });
    expect([...folder.querySelectorAll("[data-folder-preview]")].map((el) => el.getAttribute("data-folder-preview"))).toEqual(["todo", "notes"]);
    expect(stored()!.folders).toEqual({ [F1]: { apps: ["todo", "notes"] } });
    // Nothing of it in what every browser of the box shares.
    for (const body of saved) expect(JSON.stringify(body)).not.toContain("phone-folder");
  });

  it("does not happen near the edge: the two swap", async () => {
    store({ cells: START });
    await home();
    const edge: [number, number] = [middleOf(0, 1)[0] + 42, middleOf(0, 1)[1]];
    await drag("notes", middleOf(0, 0), middleOf(1, 0), edge);
    drop(edge);
    await waitFor(() => expect(cellOf("notes")).toEqual({ row: 0, col: 1 }));
    expect(cellOf("todo")).toEqual({ row: 0, col: 0 });
    expect(stored()).not.toHaveProperty("folders");
  });

  it("is dragged like an icon, and never into another folder", async () => {
    store(FOLDER);
    await home();
    await drag(F1, middleOf(1, 1), middleOf(2, 1), middleOf(0, 3));
    expect(screen.queryByTestId("phone-drop-folder")).not.toBeInTheDocument();
    drop(middleOf(0, 3));
    await waitFor(() => expect(cellOf(F1)).toEqual({ row: 0, col: 3 }));
    expect(cellOf("desktop-store")).toEqual({ row: 1, col: 1 });
    expect(stored()!.folders).toEqual(FOLDER.folders);
  });
});

describe("the open folder", () => {
  const open = async () => {
    // jsdom drops a history step still on its way when the next entry is pushed.
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    button(F1).focus();
    fireEvent.click(button(F1));
    return screen.findByRole("dialog", { name: "Work" });
  };

  it("shows its apps and closes by a tap outside, Escape and Back", async () => {
    store(FOLDER);
    await home();
    const folder = await open();
    for (const name of ["Notes", "Todo", "Terminal"]) expect(within(folder).getByRole("button", { name })).toBeInTheDocument();
    // Opened without a keyboard on the screen: the name is not what has focus.
    expect(screen.getByTestId("phone-folder-name")).not.toHaveFocus();
    fireEvent.click(screen.getByTestId("phone-folder"));
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());

    await open();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());
    expect(button(F1)).toHaveFocus();

    await open();
    act(() => { window.history.back(); });
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());
  });

  it("keeps the folder on the Back that closes an icon's menu over it", async () => {
    store(FOLDER);
    await home();
    await open();
    await menuOf("notes");
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    act(() => { window.history.back(); });
    await waitFor(() => expect(screen.queryByTestId("desktop-context-menu")).not.toBeInTheDocument());
    expect(screen.getByTestId("phone-folder")).toBeInTheDocument();
    act(() => { window.history.back(); });
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());
  });

  it("stays open over a window whose app is gone, and Back closes it alone", async () => {
    const window_ = { zIndex: 100, minimized: false, x: 40, y: 60, width: 400, height: 300 };
    desktop = snapshotDesktop([{ ...window_, id: "installed-gone-1", appId: "installed-gone" }], { savedAt: 1 });
    store(FOLDER);
    await home();
    const depth = () => (window.history.state as { clawboxDepth?: number } | null)?.clawboxDepth;
    await waitFor(() => expect(depth()).toBe(1));
    expect(screen.queryByTestId("mobile-app-window")).not.toBeInTheDocument();

    await open();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.getByTestId("phone-folder")).toBeInTheDocument();
    expect(depth()).toBe(2);
    act(() => { window.history.back(); });
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());
    expect(depth()).toBe(1);

    // One that is drawn still closes it.
    fireEvent.click(within(await open()).getByRole("button", { name: "Terminal" }));
    await waitFor(() => expect(screen.getByTestId("mobile-app-window")).toBeInTheDocument());
    expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument();
    expect(depth()).toBe(2);
    act(() => { window.history.back(); });
    await waitFor(() => expect(screen.queryByTestId("mobile-app-window")).not.toBeInTheDocument());
    expect(depth()).toBe(1);
  });

  it("opens an app and is closed behind it", async () => {
    store(FOLDER);
    await home();
    fireEvent.click(within(await open()).getByRole("button", { name: "Terminal" }));
    await waitFor(() => expect(screen.getByTestId("mobile-app-window")).toBeInTheDocument());
    expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument();
  });

  it("is renamed, also when it is closed with the name still being typed", async () => {
    store(FOLDER);
    await home();
    await open();
    fireEvent.change(screen.getByRole("textbox", { name: "Folder name" }), { target: { value: "Home" } });
    fireEvent.keyDown(screen.getByTestId("phone-folder-name"), { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "Home, folder, 3 apps" })).toBeInTheDocument());
    expect(stored()!.folders![F1]).toEqual({ name: "Home", apps: ["notes", "todo", "desktop-terminal"] });

    // From its own menu, the name is ready to be typed; emptied, the default is back.
    fireEvent.click(within(await menuOf(F1)).getByText("Rename"));
    const name = await screen.findByTestId("phone-folder-name");
    expect(name).toHaveFocus();
    fireEvent.change(name, { target: { value: " " } });
    fireEvent.blur(name);
    await waitFor(() => expect(stored()!.folders![F1]).toEqual({ apps: ["notes", "todo", "desktop-terminal"] }));
  });

  it("lets a finger carry an app out to a page, and keeps one dropped inside it", async () => {
    store(FOLDER);
    await home();
    await open();
    await drag("notes", [80, 380], [120, 400]);
    drop([120, 400]);
    expect(screen.getByTestId("phone-folder")).toBeInTheDocument();
    expect(stored()!.folders).toEqual(FOLDER.folders);

    await drag("notes", [80, 380], [120, 400], middleOf(4, 2));
    // Carried out: the folder is out of the way, the app is not.
    expect(screen.getByTestId("phone-folder")).toHaveStyle({ visibility: "hidden" });
    expect(icon("notes")).toHaveStyle({ visibility: "visible" });
    drop(middleOf(4, 2));
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());
    expect(cellOf("notes")).toEqual({ row: 4, col: 2 });
    expect(stored()!.folders).toEqual({ [F1]: { name: "Work", apps: ["todo", "desktop-terminal"] } });
    expect(stored()!.cells.notes).toEqual({ row: 4, col: 2 });
  });
});

describe("without dragging", () => {
  it("Move to folder starts a new one and fills one that is there, Remove from folder takes an app out", async () => {
    store({ cells: START });
    await home();
    fireEvent.click(within(await menuOf("notes")).getByText("Move to folder"));
    fireEvent.click(await screen.findByText("New folder"));
    // The dock's apps cannot go into a folder upright.
    expect(within(screen.getByTestId("desktop-context-menu")).queryByText("Files")).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByTestId("desktop-context-menu")).getByText("Terminal"));
    await waitFor(() => expect(icon(F1)).toBeTruthy());
    expect(cellOf(F1)).toEqual({ row: 0, col: 0 });

    fireEvent.click(within(await menuOf("todo")).getByText("Move to folder"));
    fireEvent.click(within(await screen.findByTestId("desktop-context-menu")).getByText("Folder"));
    await waitFor(() => expect(stored()!.folders).toEqual({ [F1]: { apps: ["notes", "desktop-terminal", "todo"] } }));

    fireEvent.click(button(F1));
    await screen.findByTestId("phone-folder");
    const menu = await menuOf("todo");
    expect(within(menu).queryByText("Reset position")).not.toBeInTheDocument();
    fireEvent.click(within(menu).getByText("Remove from folder"));
    await waitFor(() => expect(stored()!.folders).toEqual({ [F1]: { apps: ["notes", "desktop-terminal"] } }));
    // On the page, in the free cell next to the folder.
    expect(stored()!.cells.todo).toEqual({ row: 0, col: 1 });
    fireEvent.click(within(await menuOf("notes")).getByText("Remove from folder"));
    // With one app left the folder is gone, open or not.
    await waitFor(() => expect(screen.queryByTestId("phone-folder")).not.toBeInTheDocument());
    expect(stored()).not.toHaveProperty("folders");
    expect(cellOf("desktop-terminal")).toEqual({ row: 0, col: 0 });
  });

  it("a new folder made on its side gives an app only drawn upright the cell its second app left", async () => {
    // Coding stands on the upright pages alone; on its side Todo, new, is drawn in that cell.
    const rest = Object.fromEntries(DESKTOP.map((id, col) => [`desktop-${id}`, { row: 1, col }]));
    store({ cells: { ...rest, "desktop-coding": { row: 0, col: 0 }, notes: { row: 0, col: 1 } } });
    await home();
    expect(cellOf("desktop-coding")).toEqual({ row: 0, col: 0 });
    turn(740, 360);
    await waitFor(() => expect(icon("desktop-coding")).toBeNull());
    fireEvent.click(within(await menuOf("todo")).getByText("Move to folder"));
    fireEvent.click(await screen.findByText("New folder"));
    fireEvent.click(within(screen.getByTestId("desktop-context-menu")).getByText("Notes"));
    await waitFor(() => expect(stored()!.folders).toEqual({ [F1]: { apps: ["todo", "notes"] } }));
    expect(stored()!.cells).toEqual({ ...rest, [F1]: { row: 0, col: 0 }, "desktop-coding": { row: 0, col: 1 } });
    turn(390, 844);
    await waitFor(() => expect(icon("desktop-coding")).toBeTruthy());
    expect([cellOf(F1), cellOf("desktop-coding")]).toEqual([{ row: 0, col: 0 }, { row: 0, col: 1 }]);
  });

  it("a finger's long press opens the menu in the folder, and the click at its end picks nothing", async () => {
    store(FOLDER);
    await home();
    fireEvent.click(button(F1));
    await screen.findByTestId("phone-folder");
    // Near the right edge the menu opens under the finger, and some browsers
    // still send the click of that press.
    await lift("todo", [300, 380]);
    finger(window, "pointerup", [300, 380]);
    const remove = within(await screen.findByTestId("desktop-context-menu")).getByText("Remove from folder");
    fireEvent.click(remove);
    expect(screen.getByTestId("desktop-context-menu")).toBeInTheDocument();
    expect(stored()!.folders![F1].apps).toContain("todo");
    // The next tap is meant, however soon it comes.
    finger(remove, "pointerdown", [300, 380]);
    fireEvent.click(remove);
    await waitFor(() => expect(stored()!.folders![F1].apps).toEqual(["notes", "desktop-terminal"]));
  });

  it("offers no folder for an app in the dock", async () => {
    await home();
    fireEvent.contextMenu(screen.getByTestId("phone-dock-files"));
    const menu = await screen.findByTestId("desktop-context-menu");
    expect(within(menu).queryByText("Move to folder")).not.toBeInTheDocument();
  });

  it("Arrange icons takes the folders away", async () => {
    store(FOLDER);
    await home();
    fireEvent.contextMenu(screen.getByTestId("desktop-surface"));
    fireEvent.click(await screen.findByText("Arrange icons"));
    await waitFor(() => expect(icon("notes")).toBeTruthy());
    expect(icon(F1)).toBeNull();
    expect(stored()).toBeNull();
  });
});

describe("what a folder shows", () => {
  it("leaves the dock's apps out upright and has them on its side; the desktop draws every app on its own", async () => {
    store({ ...FOLDER, folders: { [F1]: { name: "Work", apps: ["desktop-files", "notes", "todo"] } } });
    const before = window.localStorage.getItem(phoneCellsKey("clawbox"));
    await home();
    expect(screen.getByRole("button", { name: "Work, folder, 2 apps" })).toBeInTheDocument();
    expect(screen.getByTestId("phone-dock-files")).toBeInTheDocument();
    turn(740, 360);
    expect(await screen.findByRole("button", { name: "Work, folder, 3 apps" })).toBeInTheDocument();
    expect(icon("desktop-files")).toBeNull();
    turn(1280, 800);
    await waitFor(() => expect(icon("desktop-files")).toBeTruthy());
    expect(icon(F1)).toBeNull();
    for (const id of ["notes", "todo"]) expect(icon(id)).toBeTruthy();
    turn(390, 844);
    expect(await screen.findByRole("button", { name: "Work, folder, 2 apps" })).toBeInTheDocument();
    expect(window.localStorage.getItem(phoneCellsKey("clawbox"))).toBe(before);
  });

  it("lets go of an app uninstalled elsewhere, for good", async () => {
    prefs.installed_apps = ["todo"];
    store(FOLDER);
    await home();
    await waitFor(() => expect(stored()!.folders).toEqual({ [F1]: { name: "Work", apps: ["todo", "desktop-terminal"] } }));
  });

  it("keeps its apps when the box could not say what is installed", async () => {
    prefs = { error: "unavailable" };
    store(FOLDER);
    render(<ChromeDesktop />);
    await waitFor(() => expect(icon("desktop-terminal") ?? icon(F1)).toBeTruthy());
    expect(stored()!.folders).toEqual(FOLDER.folders);
  });

  it("wears the public link badge of an app in it", async () => {
    links = [{ appId: "todo", url: "https://example.com/p/x", expiresAt: null, hasPassword: false }];
    store(FOLDER);
    await home();
    await waitFor(() => expect(within(icon(F1)!).getByTestId(`public-link-badge-${F1}`)).toBeInTheDocument());
  });
});
