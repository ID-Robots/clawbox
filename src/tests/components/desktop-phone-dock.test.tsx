import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { rememberPhoneChatClosed } from "@/lib/mobile-chat-first";
import { phoneCellsKey } from "@/lib/phone-icon-grid";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// TASK-3946: held upright the phone's home screen has a dock — Chat, Browser,
// Files, Settings — in place of the bar, and a swipe down opens the system
// panel. The dock's apps are not drawn a second time on the pages, and no
// saved position changes for it: on its side the phone shows them as before.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const answer = (body: unknown) => ({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
const DOCK = ["clawbox", "browser", "files", "settings"];
const grid = Object.fromEntries(["settings", "clawbox", "terminal", "files", "browser", "store"].map((id, row) => [`desktop-${id}`, { row, col: 0 }]));
const prefs = { desktop_apps: ["settings", "clawbox", "terminal", "files", "browser", "store"], icon_grid: grid };
// Upright on 390x844: four columns, six rows a page.
const cells = {
  "desktop-settings": { row: 0, col: 0 }, "desktop-clawbox": { row: 0, col: 1 }, "desktop-files": { row: 2, col: 3 },
  "desktop-browser": { row: 7, col: 2 }, "desktop-terminal": { row: 1, col: 0 }, "desktop-store": { row: 1, col: 1 },
};
let me: Record<string, unknown>;
let saved: Array<Record<string, unknown>>;

const size = (width: number, height: number) => {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
};
const turn = (width: number, height: number) => act(() => { size(width, height); window.dispatchEvent(new Event("resize")); });

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  rememberPhoneChatClosed(true);
  me = { username: "clawbox", isOwner: true, multiUser: false };
  saved = [];
  size(390, 844);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(() => window.innerWidth);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 24, window.innerWidth, window.innerHeight - 132));
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: null } : { ok: true });
    if (url.includes("/setup-api/preferences")) {
      if (!read) saved.push(JSON.parse(String(init?.body ?? "{}")));
      return answer(read ? prefs : { ok: true });
    }
    if (url.includes("/setup-api/users/me")) return answer(me);
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }));
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); size(1024, 768); });

const icon = (id: string) => document.querySelector<HTMLElement>(`[data-desktop-icon-id="desktop-${id}"]`);
const dockIds = () => [...document.querySelectorAll<HTMLElement>("[data-dock-app]")].map((el) => el.dataset.dockApp);
const storedCells = () => JSON.parse(window.localStorage.getItem(phoneCellsKey("clawbox")) ?? "null") as { cells: Record<string, unknown> } | null;
const finger = (target: EventTarget, type: string, x: number, y: number) =>
  act(() => { target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, isPrimary: true, pointerType: "touch", button: 0, clientX: x, clientY: y })); });
const swipe = (from: [number, number], to: [number, number]) => {
  const on = icon("terminal")!.querySelector("button")!;
  finger(on, "pointerdown", ...from);
  finger(window, "pointermove", (from[0] + to[0]) / 2, (from[1] + to[1]) / 2);
  finger(window, "pointermove", ...to);
  finger(window, "pointerup", ...to);
};

async function home() {
  render(<ChromeDesktop />);
  await waitFor(() => expect(icon("terminal")).toBeTruthy());
  await waitFor(() => expect(screen.getByTestId("phone-dock")).toBeInTheDocument());
}

describe("the phone's dock", () => {
  it("holds Chat, Browser, Files and Settings, which the pages do not draw again", async () => {
    await home();
    expect(dockIds()).toEqual(DOCK);
    for (const id of DOCK) expect(icon(id), id).toBeNull();
    // Every other app is still on the pages, a dockless one too.
    for (const id of ["terminal", "store", "clawkeep"]) await waitFor(() => expect(icon(id), id).toBeTruthy());
    expect(screen.queryByTestId("shelf-power-button")).not.toBeInTheDocument();
    expect(screen.queryByTestId("shelf-tray")).not.toBeInTheDocument();
  });

  it("leaves out an app this person does not have", async () => {
    me = { username: "member", isOwner: false, multiUser: true, orgMode: true };
    render(<ChromeDesktop />);
    await waitFor(() => expect(dockIds()).toEqual(["clawbox", "files", "settings"]));
  });

  it("opens its app", async () => {
    await home();
    fireEvent.click(screen.getByTestId("phone-dock-files"));
    await waitFor(() => expect(screen.getByTestId("mobile-app-window")).toBeInTheDocument());
    // The handle strip stands under the app; the dock is the home screen's.
    expect(screen.queryByTestId("phone-dock")).not.toBeInTheDocument();
    expect(screen.getByTestId("shelf-phone-nav")).toHaveAttribute("data-compact");
  });

  it("changes no saved position: on its side the phone shows each icon where it was", async () => {
    const before = JSON.stringify({ cols: 4, rows: 6, cells });
    window.localStorage.setItem(phoneCellsKey("clawbox"), before);
    await home();
    expect(icon("terminal")!.style.left).toBe("0%");
    expect(window.localStorage.getItem(phoneCellsKey("clawbox"))).toBe(before);

    turn(740, 360);
    await waitFor(() => expect(icon("files")).toBeTruthy());
    expect(screen.queryByTestId("phone-dock")).not.toBeInTheDocument();
    expect(screen.getByTestId("shelf-power-button")).toBeInTheDocument();
    for (const id of DOCK) expect(icon(id), id).toBeTruthy();
    expect([icon("files")!.style.left, icon("files")!.style.top]).toEqual(["300px", "220px"]);
    expect(window.localStorage.getItem(phoneCellsKey("clawbox"))).toBe(before);
    for (const body of saved) if ("icon_grid" in body) expect(body.icon_grid).toEqual(grid);
  });

  it("keeps the dock apps' saved cells when an icon is dropped on a page", async () => {
    window.localStorage.setItem(phoneCellsKey("clawbox"), JSON.stringify({ cols: 4, rows: 6, cells }));
    await home();
    const terminal = icon("terminal")!.querySelector("button")!;
    finger(terminal, "pointerdown", 40, 200);
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    finger(window, "pointermove", 60, 400);
    finger(window, "pointermove", 60, 560);
    finger(window, "pointerup", 60, 560);
    await waitFor(() => expect(storedCells()!.cells["desktop-terminal"]).toEqual({ row: 4, col: 0 }));
    for (const id of DOCK) expect(storedCells()!.cells[`desktop-${id}`], id).toEqual(cells[`desktop-${id}` as keyof typeof cells]);
  });

  it.each([
    ["the cell the icon stood in", cells["desktop-clawbox"], { row: 0, col: 0 }],
    ["a free one when another dock app holds that", { row: 0, col: 0 }, null],
  ])("gives a dock app whose saved cell an icon is dropped on %s", async (_name, chat, settings) => {
    // Terminal has no saved cell: it is drawn in the first one, and dropped on the one Settings holds.
    window.localStorage.setItem(phoneCellsKey("clawbox"), JSON.stringify({ cols: 4, rows: 6, cells: { ...cells, "desktop-terminal": undefined, "desktop-clawbox": chat, "desktop-settings": { row: 4, col: 0 } } }));
    await home();
    expect([icon("terminal")!.style.left, icon("terminal")!.style.top]).toEqual(["0%", "0%"]);
    const terminal = icon("terminal")!.querySelector("button")!;
    finger(terminal, "pointerdown", 40, 60);
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    finger(window, "pointermove", 60, 400);
    finger(window, "pointermove", 60, 560);
    finger(window, "pointerup", 60, 560);
    await waitFor(() => expect(storedCells()!.cells["desktop-terminal"]).toEqual({ row: 4, col: 0 }));
    const now = storedCells()!.cells;
    if (settings) expect(now["desktop-settings"]).toEqual(settings);
    for (const id of DOCK) expect(now[`desktop-${id}`], id).toBeDefined();
    expect(now["desktop-clawbox"]).toEqual(chat);
    const taken = Object.values(now).map((cell) => JSON.stringify(cell));
    expect(new Set(taken).size).toBe(taken.length);
  });
});

describe("the swipe down on the phone's home screen", () => {
  it("opens the system panel, with what the bar held", async () => {
    await home();
    expect(screen.queryByTestId("system-tray")).not.toBeInTheDocument();
    swipe([200, 300], [206, 420]);
    const panel = await screen.findByRole("dialog", { name: "System panel" });
    for (const name of [/Restart$/, /Shut Down$/, /Lock$/, "Close"]) expect(within(panel).getByRole("button", { name }), String(name)).toBeInTheDocument();
    expect(within(panel).getByTestId("tray-session-user")).toHaveTextContent("clawbox");
    expect(within(panel).getByTestId("tray-clawkeep")).toBeInTheDocument();
    // The finger ended over an icon: no app opened.
    expect(screen.queryByTestId("mobile-app-window")).not.toBeInTheDocument();
  });

  it("is not a page swipe, a swipe up, a short drag or an icon being carried", async () => {
    await home();
    swipe([300, 300], [100, 380]);
    swipe([200, 420], [200, 300]);
    swipe([200, 300], [200, 318]);
    const terminal = icon("terminal")!.querySelector("button")!;
    finger(terminal, "pointerdown", 40, 60);
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    finger(window, "pointermove", 40, 200);
    finger(window, "pointermove", 40, 400);
    finger(window, "pointerup", 40, 400);
    expect(screen.queryByTestId("system-tray")).not.toBeInTheDocument();
  });

  it("consumes the finger's moves on the pages, upright only, so the next tap is a tap", async () => {
    await home();
    const move = () => {
      const e = new Event("touchmove", { bubbles: true, cancelable: true });
      screen.getByTestId("desktop-surface").dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(move()).toBe(true);
    turn(740, 360);
    await waitFor(() => expect(screen.queryByTestId("phone-dock")).not.toBeInTheDocument());
    expect(move()).toBe(false);
  });

  it("opens from the dock's button without a gesture, and Escape puts the focus back", async () => {
    await home();
    const button = screen.getByRole("button", { name: "System panel" });
    button.focus();
    fireEvent.click(button);
    const panel = await screen.findByRole("dialog", { name: "System panel" });
    await waitFor(() => expect(panel).toContainElement(document.activeElement as HTMLElement));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("system-tray")).not.toBeInTheDocument());
    await waitFor(() => expect(button).toHaveFocus());
  });
});
