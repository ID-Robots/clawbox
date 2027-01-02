import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { blankDoc } from "@/lib/clawdle/model";
import { resetHarnessCache } from "@/lib/client-harness";
import { ARRANGE_ACTIONS, type DesktopAction, type DesktopCommand, type DesktopLook } from "@/lib/desktop-command";
import { runDesktopCommand, type DeskControls } from "@/lib/desktop-hands";
import { ANSWER_WAIT_MS, askDesktop, holdLine, resetDesktopLines, type LineHello } from "@/lib/desktop-line";
import { setDeskScreens, setMonitorSessionWindow } from "@/lib/desktop-screens";
import * as kv from "@/lib/client-kv";
import { snapshotDesktop, type DesktopState } from "@/lib/desktop-state";
import { resetMobileBackForTests } from "@/lib/mobile-back";
import { FRAME_WORDS_REQUEST, FRAME_WORDS_RESULT } from "@/lib/screenshot/frame-capture";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { stubLocation } from "@/tests/helpers/session-switch";
import { OWNER_KEY, createSessionRegistry, handleConnection } from "../../../scripts/terminal-sessions.mjs";

// TASK-4062: what the assistant asks of a desktop, end to end on the page. The
// desktop, its windows, the chat and the line (both ends of it) are the real
// ones; the box behind them is stubbed. Every step goes in as the box's route
// hands it over and is read back off the page.

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));
vi.mock("@/components/SettingsApp", () => ({ default: () => <label>Name<input type="text" data-testid="settings-name" /></label> }));
vi.mock("@/components/FilesApp", () => ({ default: () => <textarea data-testid="files-text" /> }));

/** Every xterm drawn: jsdom has no canvas for the real one. */
const terms: { type: (data: string) => void }[] = [];
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    modes = { bracketedPasteMode: false };
    constructor() {
      let typed: ((data: string) => void) | null = null;
      terms.push({ type: (data) => typed?.(data) });
      const nothing = () => {};
      Object.assign(this, {
        onData: (fn: (data: string) => void) => { typed = fn; return { dispose: nothing }; }, onBell: () => ({ dispose: nothing }), getSelection: () => "",
        ...Object.fromEntries(["loadAddon", "open", "focus", "write", "writeln", "dispose", "clear", "reset", "refresh", "attachCustomKeyEventHandler"].map((name) => [name, nothing])),
      });
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const W = 1600;
const H = 1000;
const SHELF = 56;

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

/** A gateway that connects and has an empty conversation. */
class FakeGatewayWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  constructor(public url: string) {
    sockets.push(String(url));
    if (!String(url).includes("/terminal-ws")) setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "test-nonce" } }), 0);
  }
  send(raw: string) {
    const frame = JSON.parse(raw) as { type: string; id: string; method: string };
    if (frame.type !== "req") return;
    const payload = frame.method === "connect" ? { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } } : { messages: [] };
    setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), frame.method === "connect" ? connectMs : 0);
  }
  close() { this.readyState = FakeGatewayWs.CLOSED; }
  addEventListener() {}
  removeEventListener() {}
  private emit(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent); }
}

let saved: DesktopState | null = null;
let prefs: Record<string, unknown> = {};
let lines: LineHello[] = [];
/** How long the gateway takes to let the chat in. */
let connectMs = 0;
/** Every socket the page opened: a Terminal's session is ended through one of its own. */
let sockets: string[] = [];

function screenSize(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { value: width, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: height, configurable: true });
}

beforeEach(() => {
  resetDesktopLines();
  resetHarnessCache();
  _resetSessionUserForTest();
  resetMobileBackForTests();
  setDeskScreens(null);
  window.localStorage.clear();
  saved = null;
  prefs = { desktop_apps: ["settings", "files", "terminal", "calculator"] };
  lines = [];
  sockets = [];
  connectMs = 0;
  screenSize(W, H);
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("WebSocket", FakeGatewayWs);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const read = (init?.method ?? "GET").toUpperCase() === "GET";
    if (url.includes("/setup-api/desktop/line")) {
      const hello = JSON.parse(String(init?.body)) as LineHello;
      lines.push(hello);
      return answer(await holdLine(null, hello, init?.signal ?? new AbortController().signal) ?? {});
    }
    if (url.includes("/setup-api/desktop/state")) return answer(read ? { user: "clawbox", state: saved } : { ok: true });
    if (url.includes("/setup-api/preferences")) return answer(read ? prefs : { ok: true });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return { ...answer({}), ok: false, status: 404 };
  }));
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  resetDesktopLines();
  setDeskScreens(null);
  vi.unstubAllGlobals();
});

async function desktop() {
  render(<ChromeDesktop />);
  await waitFor(() => expect(lines.length).toBeGreaterThan(0), { timeout: 10_000 });
}

/** What the assistant's tool gets back. Outside act(), which would hold every
 *  render back until the answer that waits for that render. */
async function ask(command: DesktopCommand) {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const was = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    const answered = await askDesktop(null, command);
    if (!answered.heard) throw new Error(`not heard: ${answered.reason}`);
    return answered.result;
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = was;
  }
}
async function did(command: DesktopCommand): Promise<string> {
  const result = await ask(command);
  if (!result.ok) throw new Error(`${result.code}: ${result.message}`);
  return result.did;
}
async function refused(command: DesktopCommand) {
  const result = await ask(command);
  if (result.ok) throw new Error(`done: ${result.did}`);
  return result;
}
async function look(): Promise<DesktopLook> {
  const result = await ask({ action: "look" });
  if (!result.ok || !result.look) throw new Error("no look");
  return result.look;
}

const chat = () => screen.queryByTestId("chat-popup");
const win = (appId: string) => screen.queryByTestId(`chrome-window-${appId}`);
/** Where an element is drawn, off its own style: jsdom lays nothing out. */
const box = (el: HTMLElement | null) => {
  if (!el) throw new Error("not on the desktop");
  return { x: parseFloat(el.style.left), y: parseFloat(el.style.top), width: parseFloat(el.style.width), height: parseFloat(el.style.height) };
};

describe("what a desktop calls itself", () => {
  // TASK-4107: a laptop's kiosk that shows this box's desktop over two monitors was called the ClawBox's own screen.
  it.each([
    ["localhost", "the ClawBox's own screen"], ["clawbox.local", "a computer's browser"],
  ])("a window over a monitor session, loaded from %s, is %s", async (host, name) => {
    const location = stubLocation("/", `http://${host}`);
    setMonitorSessionWindow(true);
    try {
      await desktop();
      expect(lines.at(-1)!.name).toBe(`${name} (${W}x${H})`);
    } finally {
      setMonitorSessionWindow(false);
      location.restore();
    }
  });
});

describe("Prime Radiant, from the assistant", () => {
  it("opens on the tab asked for, where it was asked to, and is worked from behind another window", async () => {
    const box = fetch;
    const status = {
      initialised: true, starterPagesDone: true, git: { branch: "main", head: null, commits: 1 }, plugin: { state: "wired", vault: "/tmp/vault" }, lint: { errors: 0, warnings: 0, ok: true },
      vault: { path: "/tmp/vault", pages: 0, invalidPages: 0, verifiedPages: 0, claims: 0, domains: [], truncated: false },
    };
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => (String(input).endsWith("/prime-radiant/status") ? Promise.resolve(answer(status)) : box(input as string, init)));
    await desktop();
    const seen = async () => { const result = await ask({ action: "radiant_look" }); return result.ok ? result.radiant : result; };
    expect(await seen()).toEqual({ window: "not open" });
    expect(await did({ action: "open", target: "prime-radiant", place: "left", inside: { tab: "ingest" } }))
      .toMatch(/^Prime Radiant is open\. Prime Radiant fills the left, .*\. Prime Radiant shows the Add documents tab\.$/);
    await did({ action: "open", target: "files" });
    expect(await seen()).toEqual({ window: "behind other windows", tab: "ingest" });
    expect(await did({ action: "open_tab", target: "questions" })).toBe("Prime Radiant shows the Test questions tab.");
    expect(await seen()).toEqual({ window: "in front", tab: "questions" });
    expect((await look()).windows.filter((one) => one.app === "prime-radiant")).toHaveLength(1);
  });
});

describe("Clawdle's present mode, from the assistant", () => {
  it("covers the desktop, points, ends for another window, and is never saved with the desktop", async () => {
    // jsdom draws nothing: a context whose every call does nothing.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(new Proxy({}, { get: () => () => ({ width: 0 }), set: () => true }) as never);
    // The canvas's own stream, with an empty page on it.
    vi.stubGlobal("EventSource", class {
      constructor(readonly url: string) {}
      addEventListener(type: string, fn: (e: MessageEvent) => void) {
        if (type === "doc" && this.url.includes("/clawdle/")) setTimeout(() => fn(new MessageEvent("doc", { data: JSON.stringify({ doc: blankDoc("c1"), canUndo: false, canRedo: false }) })), 0);
      }
      close() {}
    });
    await desktop();
    const open = (inside: Record<string, string>) => did({ action: "open", target: "clawdle", inside: { canvasId: "c1", ...inside } });
    const stage = () => screen.queryByTestId("clawdle-presenting");
    expect(await open({ mode: "present" })).toBe("Clawdle is open and in front.");
    await waitFor(() => expect(stage()).toBeInTheDocument());
    await open({ mode: "present", point: "160 100 160 100", way: "frame" });
    expect(stage()).toBeInTheDocument();
    // The part asked for, with its air, of a page of 1600 x 1000.
    await waitFor(() => expect(screen.getByTestId("clawdle-point")).toHaveAttribute("data-way", "frame"));
    const part = box(screen.getByTestId("clawdle-point"));
    for (const [side, percent] of [["x", 9], ["y", 8.4], ["width", 12], ["height", 13.2]] as const) expect(part[side]).toBeCloseTo(percent, 3);
    await open({ mode: "window" });
    await waitFor(() => expect(stage()).toBeNull());
    expect((await look()).windows.filter((one) => one.app === "clawdle")).toHaveLength(1);

    await open({ mode: "present" });
    await waitFor(() => expect(stage()).toBeInTheDocument());
    await did({ action: "open", target: "files" });
    await waitFor(() => expect(stage()).toBeNull());

    // The chat is no window of the list, and comes in front all the same.
    await open({ mode: "present" });
    await waitFor(() => expect(stage()).toBeInTheDocument());
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:open-chat")); });
    await waitFor(() => expect(stage()).toBeNull());

    const kept = snapshotDesktop([{ id: "w1", appId: "clawdle", zIndex: 1, minimized: false, meta: { canvasId: "c1", present: "frame", point: "o1" } }], { savedAt: 1 });
    expect(kept.windows[0].meta).toEqual({ canvasId: "c1" });
  });
});

describe("the chat, from the assistant", () => {
  it("opens, pins left and right, resizes, floats in the middle and a corner, and closes", async () => {
    await desktop();
    expect(await did({ action: "chat_open" })).toMatch(/^The chat floats/);
    expect(chat()).toBeInTheDocument();

    expect(await did({ action: "chat_place", place: "left" })).toBe("The chat is pinned to the left, 420 px wide.");
    expect(parseFloat(chat()!.style.left)).toBeLessThan(4);
    expect(chat()!.style.right).toBe("");

    expect(await did({ action: "chat_place", place: "right", size: "600" })).toBe("The chat is pinned to the right, 600 px wide.");
    expect(chat()!.style.width).toBe("600px");
    expect(parseFloat(chat()!.style.right)).toBeLessThan(4);

    // A size alone leaves it on its side.
    expect(await did({ action: "chat_place", size: "narrower" })).toBe("The chat is pinned to the right, 480 px wide.");

    expect(await did({ action: "chat_place", place: "center", size: "500x600" })).toMatch(/^The chat floats, 500x600 at 550,/);
    const middle = box(chat());
    expect(middle.x + middle.width / 2).toBeCloseTo(W / 2, 0);
    expect(middle.y + middle.height / 2).toBeCloseTo((H - SHELF) / 2, 0);

    await did({ action: "chat_place", place: "top right" });
    expect(box(chat())).toMatchObject({ x: W - 500 - 8, y: 8 });

    // Past the edge is kept on the screen.
    await did({ action: "chat_place", place: "5000,5000" });
    expect(box(chat()).x).toBe(W - 500 - 8);
    expect(box(chat()).y + 600).toBeLessThanOrEqual(H);

    expect(await did({ action: "chat_close" })).toMatch(/^The chat is closed/);
    await waitFor(() => expect(chat()).toBeNull());
    expect((await look()).chat).toMatchObject({ open: false });
    expect(await did({ action: "chat_close" })).toBe("The chat was already closed.");
  });

  it("says the height and the place it then has, when only they change", async () => {
    await desktop();
    await did({ action: "chat_place", place: "550,100", size: "500x600" });
    expect(await did({ action: "chat_place", size: "500x700" })).toBe("The chat floats, 500x700 at 550,100.");
    expect(await did({ action: "chat_place", place: "550,20" })).toBe("The chat floats, 500x700 at 550,20.");
    // Taller than a placed chat is ever drawn (its CSS limit): the size it has, not the one asked for.
    expect(await did({ action: "chat_place", size: "500x2000" })).toBe(`The chat floats, 500x${H - SHELF - 16} at 550,20.`);
  });

  it("fits a monitor lower than it is tall, pinned before or not", async () => {
    await desktop();
    screenSize(3200, H);
    act(() => setDeskScreens([
      { id: "a", label: "Left", main: true, x: 0, y: 0, width: 1600, height: H },
      { id: "b", label: "Right", main: false, x: 1600, y: 0, width: 1600, height: 600 },
    ]));
    for (const place of ["middle", "left"]) {
      await did({ action: "chat_place", place, monitor: 1 });
      expect(await did({ action: "chat_place", monitor: 2 })).toContain("on monitor 2");
      const at = box(chat());
      expect(at.y).toBeGreaterThanOrEqual(0);
      expect(at.y + at.height).toBeLessThanOrEqual(600);
    }
  });

  it("fits a desktop lower than its smallest size, and says it moved", async () => {
    await desktop();
    screenSize(W, 300);
    await did({ action: "chat_place", place: "middle" });
    expect(box(chat()).height).toBeLessThanOrEqual(240);
  });

  it("brings the chat over from the other monitor to stand beside the windows", async () => {
    await desktop();
    screenSize(3200, H);
    act(() => setDeskScreens([
      { id: "a", label: "Left", main: true, x: 0, y: 0, width: 1600, height: H },
      { id: "b", label: "Right", main: false, x: 1600, y: 0, width: 1600, height: H },
    ]));
    await did({ action: "chat_place", place: "middle", monitor: 2 });
    await did({ action: "side_by_side", target: "chat, files, settings" });
    expect((await look()).chat).toMatchObject({ place: "pinned left", monitor: 1 });
    expect(box(win("files")).x).toBeGreaterThanOrEqual(box(chat()).width);
  });

  it("puts a chat that was named on the second monitor, beside the windows and under none", async () => {
    await desktop();
    screenSize(3200, H);
    act(() => setDeskScreens([
      { id: "a", label: "Left", main: true, x: 0, y: 0, width: 1600, height: H },
      { id: "b", label: "Right", main: false, x: 1600, y: 0, width: 1600, height: 900 },
    ]));
    for (const [action, target, side] of [
      ["side_by_side", "chat, files", "left"], ["side_by_side", "files, chat", "right"],
      ["side_by_side", "files, settings, chat", "right"], ["grid", "chat, files, settings, terminal", "left"],
    ] as const) {
      // From the main monitor, pinned there.
      await did({ action: "chat_place", place: "left", monitor: 1 });
      expect(await did({ action, target, monitor: 2 })).toContain("on monitor 2");
      const now = await look();
      expect(now.chat).toMatchObject({ place: "floating", monitor: 2 });
      const its = box(chat());
      expect(its.x).toBeGreaterThanOrEqual(1600);
      expect(its.x + its.width).toBeLessThanOrEqual(3200);
      expect(its.x + its.width / 2 < 2400 ? "left" : "right").toBe(side);
      for (const app of target.split(", ").filter((one) => one !== "chat")) {
        const at = box(win(app));
        expect(at.x).toBeGreaterThanOrEqual(1600);
        expect(at.x + at.width).toBeLessThanOrEqual(3200);
        expect(at.y + at.height).toBeLessThanOrEqual(900);
        if (side === "left") expect(at.x).toBeGreaterThanOrEqual(its.x + its.width);
        else expect(at.x + at.width).toBeLessThanOrEqual(its.x);
      }
    }
  });

  it("moves nothing when the second monitor has no room for the chat and the windows", async () => {
    await desktop();
    screenSize(2300, H);
    act(() => setDeskScreens([
      { id: "a", label: "Left", main: true, x: 0, y: 0, width: 1600, height: H },
      { id: "b", label: "Right", main: false, x: 1600, y: 0, width: 700, height: H },
    ]));
    await did({ action: "chat_place", place: "left", monitor: 1 });
    await did({ action: "open", target: "files" });
    const was = await look();
    for (const [target, what] of [["chat, files", "One window does"], ["files, settings, chat", "2 windows do"]]) {
      expect(await refused({ action: "side_by_side", target, monitor: 2 })).toMatchObject({ code: "not_possible", message: `${what} not fit beside the chat, so nothing was arranged.` });
      expect(await look()).toEqual(was);
    }
  });

  it("names a chat window the same whichever others close, and not by its session", async () => {
    await desktop();
    for (let i = 0; i < 2; i++) {
      await did({ action: "chat_new_tab" });
      fireEvent.click(screen.getByTestId("chat-open-in-window"));
    }
    const ids = async () => (await look()).windows.filter((one) => one.app === "chat").map((one) => one.id);
    const [first, second] = await ids();
    expect(second).toMatch(/^chat-window-[0-9a-z]{1,7}$/);
    await did({ action: "window_close", target: first });
    expect(await ids()).toEqual([second]);
    expect(await refused({ action: "window_close", target: first })).toMatchObject({ code: "not_found" });
    expect(await did({ action: "window_place", target: second, place: "middle" })).toMatch(/^That chat window stands/);
    // The one asked from is always in front, so no name never means it.
    expect(await refused({ action: "window_close" })).toMatchObject({ code: "not_found", message: expect.stringMatching(/only a chat window\. Name it by its id/) });
  });

  it("arranges a chat tab's own window with the others, beside them and on the monitor asked for", async () => {
    await desktop();
    screenSize(3200, H);
    act(() => setDeskScreens([
      { id: "a", label: "Left", main: true, x: 0, y: 0, width: 1600, height: H },
      { id: "b", label: "Right", main: false, x: 1600, y: 0, width: 1600, height: 900 },
    ]));
    await did({ action: "chat_new_tab" });
    fireEvent.click(screen.getByTestId("chat-open-in-window"));
    await did({ action: "chat_close" });
    const its = async () => (await look()).windows.find((one) => one.app === "chat")!;
    const { id } = await its();
    for (const [action, target, monitor, chatLeft] of [
      ["side_by_side", `files,${id}`, 1, false], ["side_by_side", `${id},files`, 1, true],
      ["side_by_side", `files,${id}`, 2, false], ["grid", `${id},files,settings,terminal`, 2, true],
    ] as const) {
      expect(await did({ action, target, monitor })).toContain("That chat window stands");
      const chatAt = await its();
      expect(chatAt).toMatchObject({ monitor });
      const from = monitor === 1 ? 0 : 1600;
      expect(chatAt.x).toBeGreaterThanOrEqual(from);
      expect(chatAt.x! + chatAt.width!).toBeLessThanOrEqual(from + 1600);
      expect(chatAt.width).toBeGreaterThan(700);
      const files = box(win("files"));
      expect(files.x).toBeGreaterThanOrEqual(from);
      expect(files.x + files.width).toBeLessThanOrEqual(from + 1600);
      if (chatLeft) expect(files.x).toBeGreaterThanOrEqual(chatAt.x! + chatAt.width!);
      else expect(files.x + files.width).toBeLessThanOrEqual(chatAt.x!);
    }
  });

  it("moves nothing when a chat tab's own window would not fit its place", async () => {
    await desktop();
    await did({ action: "chat_new_tab" });
    fireEvent.click(screen.getByTestId("chat-open-in-window"));
    await did({ action: "chat_close" });
    const was = await look();
    const { id } = was.windows.find((one) => one.app === "chat")!;
    expect(await refused({ action: "side_by_side", target: `${id},files,settings,terminal,coding` })).toMatchObject({ code: "not_possible", message: "5 windows do not fit on this monitor, so nothing was arranged." });
    expect(await look()).toEqual(was);
  });

  it("comes back pinned when it was pinned, and says so", async () => {
    await desktop();
    await did({ action: "chat_place", place: "left" });
    await did({ action: "chat_close" });
    expect(await did({ action: "chat_open" })).toBe("The chat is pinned to the left, 420 px wide.");
  });

  it("opens a new tab and goes back to one by number or name; a tab that is not there is said", async () => {
    await desktop();
    expect(await did({ action: "chat_new_tab" })).toMatch(/^A new chat tab is open/);
    const tabs = (await look()).chat.tabs;
    expect(tabs).toHaveLength(2);
    expect(tabs[1].shown).toBe(true);
    expect(await did({ action: "chat_tab", target: "1" })).toBe("The chat shows tab 1 of 2.");
    expect((await look()).chat.tabs[0].shown).toBe(true);
    await did({ action: "chat_tab", target: tabs[1].title });
    expect((await look()).chat.tabs[1].shown).toBe(true);
    expect(await refused({ action: "chat_tab", target: "7" })).toMatchObject({ code: "not_found" });
  });
});

describe("a chat that is closed and not connected yet, from the assistant", () => {
  it("opens and shows the tab asked for once it is connected; one that is not there is refused at once", async () => {
    await desktop();
    await did({ action: "chat_new_tab" });
    await did({ action: "chat_close" });
    // The page is loaded again: the tabs are known, the chat has yet to connect.
    cleanup();
    resetDesktopLines();
    lines = [];
    connectMs = 1_000;
    await desktop();
    expect((await look()).chat).toMatchObject({ open: false, tabs: [{ tab: 1 }, { tab: 2, shown: true }] });
    expect(await refused({ action: "chat_tab", target: "7" })).toMatchObject({ code: "not_found" });
    expect(await did({ action: "chat_tab", target: "1" })).toBe("The chat shows tab 1 of 2.");
    expect((await look()).chat).toMatchObject({ open: true, tabs: [{ tab: 1, shown: true }, { tab: 2 }] });
  });
});

describe("a chat's tabs that change while it connects", () => {
  it("shows the one that was named, wherever it then stands", async () => {
    let tabs = ["ClawBox", "Trip", "Taxes"];
    const tried: string[] = [];
    const control = {
      look: () => ({ docked: null, rect: { x: 0, y: 0, width: 400, height: 500 }, tabs: tabs.map((name) => ({ title: name, shown: false })) }),
      showTab: async (index: number) => {
        tried.push(tabs[index]);
        if (tried.length > 1) return true;
        tabs = ["ClawBox", "Taxes"];
        return false;
      },
    };
    const desk = { layout: "desktop", backSettled: () => true, chat: { open: true, zIndex: 1, control, show: () => {}, close: () => {} } } as unknown as DeskControls;
    expect(await runDesktopCommand({ action: "chat_tab", target: "Taxes" }, () => desk)).toEqual({ ok: true, did: "The chat shows tab 2 of 2." });
    expect(tried).toEqual(["Taxes", "Taxes"]);
  });
});

describe("windows, from the assistant", () => {
  it("opens, snaps, moves, resizes, maximizes, restores, minimizes, fronts and closes one", async () => {
    await desktop();
    expect(await did({ action: "open", target: "files" })).toMatch(/is open and in front\.$/);
    expect(win("files")).toBeVisible();

    await did({ action: "window_place", target: "files", place: "left" });
    expect(win("files")).toHaveAttribute("data-snapped", "left");
    expect(box(win("files")).x + box(win("files")).width).toBe(W / 2);

    await did({ action: "window_place", target: "files", place: "bottom right corner" });
    expect(win("files")).toHaveAttribute("data-snapped", "bottom-right");

    await did({ action: "window_place", target: "files", place: "middle", size: "700x500" });
    expect(win("files")).not.toHaveAttribute("data-snapped");
    expect(box(win("files"))).toEqual({ x: 450, y: (H - SHELF - 500) / 2, width: 700, height: 500 });

    await did({ action: "window_place", target: "files", place: "100,80" });
    expect(box(win("files"))).toEqual({ x: 100, y: 80, width: 700, height: 500 });
    await did({ action: "window_place", target: "files", size: "50%x50%" });
    expect(box(win("files"))).toEqual({ x: 100, y: 80, width: 800, height: (H - SHELF) / 2 });

    expect(await did({ action: "window_maximize", target: "files" })).toMatch(/ is maximized\.$/);
    expect(win("files")).toHaveAttribute("data-maximized", "true");
    await did({ action: "window_restore", target: "files" });
    expect(win("files")).not.toHaveAttribute("data-maximized");
    expect(box(win("files"))).toEqual({ x: 100, y: 80, width: 800, height: (H - SHELF) / 2 });

    await did({ action: "open", target: "settings" });
    expect((await look()).windows.find((one) => one.front)?.app).toBe("settings");
    await did({ action: "window_front", target: "Files" });
    expect((await look()).windows.find((one) => one.front)?.app).toBe("files");

    await did({ action: "window_minimize", target: "files" });
    await waitFor(() => expect(win("files")).not.toBeVisible());
    expect((await look()).windows.find((one) => one.app === "files")?.state).toBe("minimized");
    await did({ action: "window_restore", target: "files" });
    expect(win("files")).toBeVisible();

    // No target: the one in front.
    expect(await did({ action: "window_close" })).toMatch(/ is closed\.$/);
    await waitFor(() => expect(win("files")).toBeNull());
    expect(win("settings")).toBeVisible();
    expect(await refused({ action: "window_close", target: "files" })).toMatchObject({ code: "not_found", message: expect.stringContaining("settings") });
  });

  it("keeps a window clear of a pinned chat, and on the screen", async () => {
    await desktop();
    await did({ action: "chat_place", place: "left" });
    await did({ action: "open", target: "files", place: "left" });
    // Beside the chat, not under it.
    expect(box(win("files")).x).toBeGreaterThanOrEqual(420);
    await did({ action: "window_place", target: "files", place: "9000,9000", size: "9000x9000" });
    const at = box(win("files"));
    expect(at.x).toBeGreaterThanOrEqual(420);
    expect(at.x + at.width).toBeLessThanOrEqual(W);
    expect(at.y + at.height).toBeLessThanOrEqual(H - SHELF);
  });

  it("opens an app maximized, minimized or at a side, and says when there is no such app", async () => {
    await desktop();
    await did({ action: "open", target: "files", state: "maximized" });
    expect(win("files")).toHaveAttribute("data-maximized", "true");
    await did({ action: "open", target: "settings", place: "right" });
    expect(win("settings")).toHaveAttribute("data-snapped", "right");
    await did({ action: "open", target: "settings", state: "minimized" });
    await waitFor(() => expect(win("settings")).not.toBeVisible());
    expect(await refused({ action: "open", target: "no-such-app" })).toMatchObject({ code: "not_found" });
  });

  it("puts two side by side, opening one that was not, tiles four, and minimizes all", async () => {
    await desktop();
    await did({ action: "open", target: "files" });
    await did({ action: "side_by_side", target: "files, settings" });
    expect(win("files")).toHaveAttribute("data-snapped", "left");
    expect(win("settings")).toHaveAttribute("data-snapped", "right");

    // The chat is one of the two: pinned, with the window over what is left.
    await did({ action: "side_by_side", target: "chat, files" });
    expect(chat()!.style.left).not.toBe("");
    expect(win("files")).toHaveAttribute("data-maximized", "true");
    await did({ action: "chat_close" });

    await did({ action: "window_new", target: "files" });
    await did({ action: "window_new", target: "files" });
    await did({ action: "grid" });
    const zones = (await look()).windows.map((one) => one.side).sort();
    expect(zones).toEqual(["bottom left", "bottom right", "top left", "top right"]);

    expect(await did({ action: "minimize_all" })).toBe("4 windows are minimized.");
    expect((await look()).windows.every((one) => one.state === "minimized")).toBe(true);
    expect(await did({ action: "minimize_all" })).toBe("No window was open on the desktop.");
  });

  it("remembers a size it was asked for, not a column of an arrangement", async () => {
    await desktop();
    await did({ action: "open", target: "files" });
    await did({ action: "window_place", target: "files", size: "700x500" });
    const kept = () => kv.getJSON("clawbox-winsize-files");
    expect(kept()).toEqual({ width: 700, height: 500 });
    await did({ action: "side_by_side", target: "files,settings,terminal" });
    expect(box(win("files")).width).toBeLessThan(600);
    expect(kept()).toEqual({ width: 700, height: 500 });
  });

  it("arranges the app of that name, not a window whose title only has the name in it; that one is the last resort", async () => {
    prefs = { installed_apps: ["mine"], installed_meta: { mine: { name: "My Files", color: "#f97316", iconUrl: "", webappUrl: "/setup-api/webapps?app=mine" } } };
    await desktop();
    await did({ action: "open", target: "installed-mine" });
    await did({ action: "side_by_side", target: "files, settings" });
    expect(win("files")).toHaveAttribute("data-snapped", "left");
    expect(win("settings")).toHaveAttribute("data-snapped", "right");
    expect(win("installed-mine")).not.toHaveAttribute("data-snapped", "left");

    await did({ action: "side_by_side", target: "settings, my fi" });
    expect(win("settings")).toHaveAttribute("data-snapped", "left");
    expect(win("installed-mine")).toHaveAttribute("data-snapped", "right");
  });

  it("leaves the chat where it is when the windows do not fit beside it", async () => {
    await desktop();
    for (let i = 0; i < 5; i++) await did({ action: "window_new", target: "files" });
    const five = (await look()).windows.map((one) => one.id).join(", ");
    for (const open of [false, true]) {
      if (open) await did({ action: "chat_place", place: "middle" });
      const was = await look();
      expect(await refused({ action: "side_by_side", target: `chat, ${five}` })).toMatchObject({ code: "not_possible", message: expect.stringContaining("nothing was arranged") });
      expect(await look()).toEqual(was);
    }
    // Without the chat there is room for them.
    await did({ action: "side_by_side", target: five });
  });

  it("opens nothing when it then has to refuse, and gives a new window the size asked for", async () => {
    await desktop();
    expect(await refused({ action: "side_by_side", target: "files, no-such-app" })).toMatchObject({ code: "not_found", message: expect.stringContaining("nothing was arranged") });
    expect(await refused({ action: "side_by_side", target: "files, files" })).toMatchObject({ code: "not_found" });
    expect(await refused({ action: "window_new", target: "files", monitor: 5 })).toMatchObject({ code: "not_found" });
    expect(await refused({ action: "window_new", target: "files", place: "next door" })).toMatchObject({ code: "bad_request" });
    expect(await refused({ action: "window_new", target: "files", size: "huge" })).toMatchObject({ code: "bad_request" });
    expect((await look()).windows).toEqual([]);
    await did({ action: "window_new", target: "files", size: "700x500" });
    expect(box(win("files"))).toMatchObject({ width: 700, height: 500 });
  });

  // The browser steps back a moment AFTER it was told to; an entry pushed before
  // it has is lost, and the next close steps out of the desktop's page.
  it("opens nothing before the step back of what it closed has landed", async () => {
    await desktop();
    await did({ action: "open", target: "files" });
    const seen: string[] = [];
    const go = window.history.go.bind(window.history);
    const push = window.history.pushState.bind(window.history);
    vi.spyOn(window.history, "go").mockImplementation((by) => { seen.push("go"); setTimeout(() => go(by), 150); });
    vi.spyOn(window.history, "pushState").mockImplementation((...args) => { seen.push("push"); push(...args); });
    const landed = () => { seen.push("landed"); };
    window.addEventListener("popstate", landed);
    try {
      const closing = ask({ action: "window_close", target: "files" });
      const opening = ask({ action: "open", target: "settings" });
      expect((await closing).ok).toBe(true);
      expect((await opening).ok).toBe(true);
      expect(seen).toEqual(["go", "landed", "push"]);
    } finally {
      window.removeEventListener("popstate", landed);
      vi.restoreAllMocks();
    }
  });

  it("moves a window to the other monitor as it stood, and says when there is none", async () => {
    await desktop();
    await did({ action: "open", target: "files", place: "left" });
    expect(await refused({ action: "window_place", target: "files", monitor: 2 })).toMatchObject({ code: "not_found" });

    screenSize(3200, H);
    act(() => setDeskScreens([
      { id: "a", label: "Left", main: true, x: 0, y: 0, width: 1600, height: H },
      { id: "b", label: "Right", main: false, x: 1600, y: 0, width: 1600, height: H },
    ]));
    expect(await did({ action: "window_place", target: "files", monitor: 2 })).toContain("on monitor 2");
    expect(win("files")).toHaveAttribute("data-snapped", "left");
    expect(box(win("files")).x).toBeGreaterThanOrEqual(1600);
    await did({ action: "window_maximize", target: "files", monitor: 1 });
    expect(box(win("files")).x).toBeLessThan(1600);
    const seen = await look();
    expect(seen.monitors).toHaveLength(2);
    expect(seen.windows[0]).toMatchObject({ app: "files", monitor: 1, state: "maximized" });
    // Maximized it goes over maximized, unless its own size was asked for.
    await did({ action: "open", target: "files", monitor: 2 });
    expect((await look()).windows[0]).toMatchObject({ monitor: 2, state: "maximized" });
    await did({ action: "open", target: "files", monitor: 1, state: "normal" });
    expect((await look()).windows[0]).toMatchObject({ monitor: 1, state: "normal" });
    // Sent over there maximized or snapped, it gets its own size back there, not where it came from.
    for (const there of [{ action: "window_maximize", target: "files", monitor: 2 }, { action: "window_place", target: "files", place: "left", monitor: 2 }] as DesktopCommand[]) {
      const own = (await look()).windows[0];
      await did(there);
      await did({ action: "window_restore", target: "files" });
      expect((await look()).windows[0]).toMatchObject({ monitor: 2, state: "normal", width: own.width, height: own.height });
      await did({ action: "window_place", target: "files", monitor: 1 });
      expect((await look()).windows[0]).toMatchObject({ monitor: 1, state: "normal" });
    }
  });

  it("leaves a window alone while it holds words that may not be saved", async () => {
    await desktop();
    await did({ action: "open", target: "files" });
    fireEvent.input(screen.getByTestId("files-text"), { target: { value: "half a letter" } });

    expect(await refused({ action: "window_close", target: "files" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("not closed") });
    // Minimizing takes the app off the page, and its words with it.
    expect(await refused({ action: "window_minimize", target: "files" })).toMatchObject({ code: "unsaved" });
    expect(await did({ action: "minimize_all" })).toContain("text that is not saved");
    expect(screen.getByTestId("files-text")).toHaveValue("half a letter");
    expect((await look()).windows[0]).toMatchObject({ holds: "unsaved text" });

    // Moving it loses nothing.
    await did({ action: "window_place", target: "files", place: "right" });
    expect(screen.getByTestId("files-text")).toHaveValue("half a letter");

    fireEvent.input(screen.getByTestId("files-text"), { target: { value: "" } });
    expect(await did({ action: "window_close", target: "files" })).toMatch(/ is closed\.$/);
  });
});

describe("a minimized window, from the assistant", () => {
  const session = "11111111-2222-4333-8444-555555555555";
  it("is not closed over a Terminal's sessions, and says to bring it back first; another app's is", async () => {
    saved = snapshotDesktop([
      { id: "terminal-1", appId: "terminal", zIndex: 100, minimized: true, terminal: { tabs: [{ id: 1, session }], activeId: 1, nextId: 2 } },
      { id: "files-1", appId: "files", zIndex: 101, minimized: true },
    ], { savedAt: 1 });
    await desktop();
    expect(await refused({ action: "window_close", target: "terminal" })).toMatchObject({ code: "not_possible", message: expect.stringMatching(/not closed\. Bring it back first/) });
    expect((await look()).windows.map((one) => one.app)).toEqual(["terminal", "files"]);
    expect(sockets.filter((url) => url.includes(`end=${session}`))).toEqual([]);
    expect(await did({ action: "window_close", target: "files" })).toMatch(/ is closed\.$/);
  });
});

// The page, its Terminal and the box's terminal server (scripts/terminal-sessions.mjs)
// are the real ones; the shells and the network between them are not.
describe("a Terminal with two tabs, from the assistant", () => {
  const ids = ["11111111-2222-4333-8444-555555555555", "22222222-2222-4333-8444-555555555555"];
  let killed: string[];
  /** Ends the shell of a tab, as `exit` in it does. */
  let exits: ((e: { exitCode: number }) => void)[];
  /** Run once, when the box is asked about the second tab / to end them. */
  let onAsk: (() => void) | null;
  let onEnd: (() => void) | null;
  /** How long the box takes over the end. */
  let endMs: number;
  let silent: boolean;
  /** The first tab's shell has a job in the background. */
  let jobs: boolean;
  let registry: ReturnType<typeof createSessionRegistry>;

  const front = (pty: { pid?: number }) => {
    if (pty.pid === 1) { const run = onAsk; onAsk = null; run?.(); }
    return { taker: "shell" as const, name: "bash", ...(jobs && pty.pid === 0 ? { jobs: true as const } : {}) };
  };
  type Side = Parameters<typeof handleConnection>[1];
  const serve = (ws: Side, params: string) => handleConnection(registry, ws, {
    owner: OWNER_KEY, params: new URLSearchParams(params), foreground: front, spawn: () => { throw new Error("no new shell"); },
  });
  /** The same shell, open on a second device. */
  const elsewhere = (id: string, data: string) => {
    let hear: (raw: string) => void = () => {};
    serve({ readyState: 1, send: () => {}, close: () => {}, on: (event, fn) => { if (event === "message") hear = fn; } }, `session=${id}`);
    hear(JSON.stringify({ type: "input", data }));
  };
  const here = (data: string) => terms[0].type(data);

  beforeEach(async () => {
    killed = [];
    exits = [];
    onAsk = onEnd = null;
    endMs = 0;
    silent = jobs = false;
    terms.length = 0;
    const names = [...ids];
    registry = createSessionRegistry({ newId: () => names.shift()! });
    for (const [pid, id] of ids.entries()) registry.create({ owner: OWNER_KEY, pty: { pid, write: () => {}, resize: () => {}, kill: () => { killed.push(id); }, onData: () => {}, onExit: (fn) => { exits[pid] = fn; } } });
    vi.stubGlobal("WebSocket", class extends FakeGatewayWs {
      private hear: ((raw: string) => void) | undefined;
      constructor(url: string) {
        super(url);
        if (!url.includes("/terminal-ws")) return;
        const { search } = new URL(url);
        setTimeout(() => {
          if (search.includes("end-idle=")) {
            if (silent) { this.onclose?.(); return; }
            onEnd?.();
          }
          serve({
            readyState: 1,
            // The second tab is the slower one to hear back.
            send: (text) => { setTimeout(() => this.onmessage?.({ data: text } as MessageEvent), search.includes("end-idle=") ? endMs : search.includes(ids[1]) && text.includes("foreground") ? 80 : 0); },
            close: () => {},
            on: (event, fn) => { if (event === "message") this.hear = fn; },
          }, search);
          this.onopen?.();
        }, 0);
      }
      send(raw: string) {
        if (this.url.includes("/terminal-ws")) this.hear?.(raw);
        else super.send(raw);
      }
    });
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    saved = snapshotDesktop([
      { id: "terminal-1", appId: "terminal", zIndex: 100, minimized: false, terminal: { tabs: ids.map((session, i) => ({ id: i + 1, session })), activeId: 1, nextId: 3 } },
    ], { savedAt: 1 });
    await desktop();
    await waitFor(() => expect(sockets.filter((url) => url.includes("?session="))).toHaveLength(2));
    await waitFor(async () => expect((await look()).windows[0].holds).toBeUndefined());
  });

  it("is not closed over a job in the background or suspended, and nothing is asked to end", async () => {
    jobs = true;
    expect(await refused({ action: "window_close", target: "terminal" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("still be running in Terminal") });
    expect(sockets.filter((url) => url.includes("end-idle="))).toEqual([]);
    expect(killed).toEqual([]);
    jobs = false;
    expect(await did({ action: "window_close", target: "terminal" })).toMatch(/ is closed\.$/);
    expect(killed).toEqual(ids);
  });

  it.each([
    ["typed here into the first while the second is still asked", () => { onAsk = () => { setTimeout(() => here("vim notes\r"), 30); }; }],
    ["typed on another device into the first while the second is still asked", () => { onAsk = () => elsewhere(ids[0], "vim notes\r"); }],
    ["typed on another device after both have answered", () => { onEnd = () => elsewhere(ids[1], "half a comm"); }],
  ])("is not closed over what was %s: no shell ends, until it is closed by hand", async (_when, meanwhile) => {
    meanwhile();
    expect(await refused({ action: "window_close", target: "terminal" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("not closed") });
    expect(killed).toEqual([]);
    expect(win("terminal")).toBeVisible();
    // The person's own X asks nothing and ends both, whatever is in them.
    fireEvent.click(within(win("terminal")!).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(killed).toEqual(ids));
    expect(win("terminal")).toBeNull();
  });

  it("leaves the other shell alone when `exit` was sent to one on another device after both have answered; asked again, it closes", async () => {
    onEnd = () => { onEnd = null; elsewhere(ids[0], "exit\r"); exits[0]({ exitCode: 0 }); };
    expect(await refused({ action: "window_close", target: "terminal" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("not closed") });
    expect(killed).toEqual([]);
    expect(win("terminal")).toBeVisible();
    expect(await did({ action: "window_close", target: "terminal" })).toMatch(/ is closed\.$/);
    expect(killed).toEqual([ids[1]]);
  });

  it("closes when both are idle, and ends both shells in one request before the window goes", async () => {
    let open: boolean | null = null;
    onEnd = () => { open = win("terminal") !== null; };
    expect(await did({ action: "window_close", target: "terminal" })).toMatch(/ is closed\.$/);
    expect(open).toBe(true);
    expect(killed).toEqual(ids);
    expect(sockets.filter((url) => url.includes("end-idle="))).toHaveLength(1);
  });

  it("stays for a tab opened while the box ends the others, and says so", async () => {
    onEnd = () => { fireEvent.click(screen.getByTestId("terminal-tab-new")); };
    endMs = 100;
    expect(await refused({ action: "window_close", target: "terminal" })).toMatchObject({ code: "not_possible", message: expect.stringContaining("A new tab was opened in Terminal meanwhile") });
    expect(killed).toEqual(ids);
    expect(win("terminal")).toBeVisible();
  });

  it("stays, and is not called closed, when the box does not answer", async () => {
    silent = true;
    expect(await refused({ action: "window_close", target: "terminal" })).toMatchObject({ code: "not_possible", message: expect.stringMatching(/left open\. Whether they still run is not known/) });
    expect(killed).toEqual([]);
    expect(win("terminal")).toBeVisible();
  });
});

describe("a desktop that goes to the background", () => {
  let state: () => DocumentVisibilityState = () => "visible";
  beforeEach(() => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state() }); });
  afterEach(() => { state = () => "visible"; Reflect.deleteProperty(document, "visibilityState"); });

  it("moves nothing for a command that reaches it there, and says so", async () => {
    await desktop();
    // Hidden between the box's hand-over and the page's reading of it.
    state = () => "hidden";
    expect(await refused({ action: "open", target: "files" })).toMatchObject({ code: "in_background", message: expect.stringContaining("nothing was moved") });
    expect(win("files")).toBeNull();
  });

  it("answers a command it had begun with what became of it", async () => {
    await desktop();
    state = () => (win("files") ? "hidden" : "visible");
    expect(await did({ action: "open", target: "files" })).toMatch(/is open and in front\.$/);
  });
});

describe("a web app's window, from the assistant", () => {
  /** What the app in the frame says when it is asked, or silence. */
  let held: boolean | null;
  const frame = () => document.querySelector<HTMLIFrameElement>('iframe[title="Notes"]')!;

  beforeEach(async () => {
    prefs = { installed_apps: ["notes"], installed_meta: { notes: { name: "Notes", color: "#f97316", iconUrl: "", webappUrl: "/setup-api/webapps?app=notes" } } };
    await desktop();
    await did({ action: "open", target: "installed-notes" });
    const guest = frame().contentWindow!;
    vi.spyOn(guest, "postMessage").mockImplementation(((message: Record<string, { id: string }>) => {
      const asked = message[FRAME_WORDS_REQUEST];
      if (asked && held !== null) setTimeout(() => window.dispatchEvent(new MessageEvent("message", { source: guest, data: { [FRAME_WORDS_RESULT]: { id: asked.id, held } } })), 0);
    }) as never);
  });

  it("stays while the app says a field in it holds words, and closes once it does not", async () => {
    held = true;
    expect(await refused({ action: "window_close", target: "Notes" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("text that may not be saved") });
    expect(await refused({ action: "window_minimize", target: "Notes" })).toMatchObject({ code: "unsaved" });
    expect(await did({ action: "minimize_all" })).toContain("Notes stays");
    expect((await look()).windows[0]).toMatchObject({ holds: "unsaved text" });
    expect(frame()).toBeInTheDocument();
    // Clicked in, and nothing typed: the app's own no is enough.
    held = false;
    frame().focus();
    expect(await did({ action: "window_close", target: "Notes" })).toMatch(/ is closed\.$/);
  });

  it("closes when the app says nothing and nobody was in it, and not once somebody was", async () => {
    held = null;
    expect(await did({ action: "window_close", target: "Notes" })).toMatch(/ is closed\.$/);

    await did({ action: "open", target: "installed-notes" });
    // What Chrome does when the person clicks into a frame, and then beside it.
    act(() => frame().focus());
    fireEvent.blur(window);
    act(() => frame().blur());
    fireEvent.focus(window);
    expect(await refused({ action: "window_close", target: "Notes" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("cannot be seen from the desktop") });
    expect(await refused({ action: "window_minimize", target: "Notes" })).toMatchObject({ code: "unsaved" });
    expect(await did({ action: "minimize_all" })).toContain("Notes stays");
    expect((await look()).windows[0]).toMatchObject({ holds: "maybe unsaved text" });
  });
});

describe("a slow page", () => {
  it("is never said not to have done what it then does", async () => {
    vi.useFakeTimers();
    try {
      /** A desktop that draws a maximized window only after `ms`. */
      const maximize = (ms: number) => {
        const files = { id: "files-1", appId: "files", title: "Files", zIndex: 1, minimized: false };
        const desk = {
          layout: "desktop", insets: { left: 0, right: 0 }, apps: [], windows: [files], chatWindows: [], backSettled: () => true, showWindow: () => {},
          askWindow: () => { setTimeout(() => { desk.windows = [{ ...files, maximized: true, askDone: 1 }]; }, ms); return 1; },
        } as unknown as DeskControls;
        let said: string | undefined;
        void runDesktopCommand({ action: "window_maximize", target: "files" }, () => desk).then((result) => { said = result.ok ? result.did : result.message; });
        return () => said;
      };
      const slow = maximize(4_000);
      await vi.advanceTimersByTimeAsync(4_100);
      expect(slow()).toContain("Files is maximized");
      // Slower than the box waits, it has told the assistant "not known" by itself: no other word may come first.
      const stuck = maximize(ANSWER_WAIT_MS + 500);
      await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
      expect(stuck()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a refusal", () => {
  // Every action, each with a place, a size and a monitor no desktop has.
  it("leaves the desktop as it was: every argument is read before anything moves", async () => {
    await desktop();
    await did({ action: "icon_remove", target: "terminal" });
    await did({ action: "chat_new_tab" });
    fireEvent.click(screen.getByTestId("chat-open-in-window"));
    await did({ action: "window_new", target: "files" });
    await did({ action: "chat_close" });

    const windows = ["files", "chat", (await look()).windows.find((one) => one.app === "chat")!.id];
    const targets: Partial<Record<DesktopAction, string[]>> = {
      open: ["settings", "chat"], chat_tab: ["1"], window_front: windows, window_place: windows, window_minimize: windows, window_maximize: windows,
      window_restore: windows, window_close: windows, window_new: ["files"], side_by_side: ["files, settings", "chat, files"], grid: ["files, settings"],
      icon_move: ["files"], icon_add: ["terminal"], icon_remove: ["files"], bar_pin: ["terminal"], bar_unpin: ["files"], page: ["1"],
    };
    const wrong: string[] = [];
    let was = JSON.stringify(await look());
    for (const action of ["open", ...ARRANGE_ACTIONS] as const) {
      for (const target of targets[action] ?? [undefined]) {
        for (const bad of [{ place: "next door" }, { size: "wide" }, { place: "left", size: "wide" }, { monitor: 7 }]) {
          const result = await ask({ action, ...(target ? { target } : {}), ...bad });
          const now = JSON.stringify(await look());
          const said = result.ok ? "done" : result.code;
          if (said !== ("monitor" in bad ? "not_found" : "bad_request") || now !== was) {
            wrong.push(`${action} ${target ?? ""} ${JSON.stringify(bad)}: ${said}, ${now === was ? "nothing moved" : "the desktop CHANGED"}`);
          }
          was = now;
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("closes the chat again when the tab asked for is not there", async () => {
    await desktop();
    expect(await refused({ action: "chat_tab", target: "7" })).toMatchObject({ code: "not_found" });
    expect((await look()).chat).toMatchObject({ open: false });
  });
});

describe("icons, the bar and the menu, from the assistant", () => {
  it("moves an icon, takes it off, puts it back, and pins and unpins an app", async () => {
    await desktop();
    const order = async () => (await look()).icons.sort((a, b) => a.column - b.column || a.row - b.row).map((icon) => icon.app);
    const before = await order();
    const last = before.at(-1)!;

    expect(await did({ action: "icon_move", target: last, place: "top left" })).toContain("column 1, row 1");
    expect(await order()).toEqual([last, ...before.slice(0, -1)]);
    await did({ action: "icon_move", target: last, place: "1,3" });
    expect((await order()).indexOf(last)).toBe(2);
    await did({ action: "icon_move", target: last, place: "1,2" });
    expect((await order()).indexOf(last)).toBe(1);
    // A cell past the last icon is the end: there are no gaps to stand in.
    await did({ action: "icon_move", target: last, place: "9,9" });
    expect((await order()).indexOf(last)).toBe(before.length - 1);
    expect(await did({ action: "icon_move", target: last, place: "9,9" })).toContain("stays in");

    expect(await did({ action: "icon_remove", target: last })).toContain("off the desktop");
    expect(await order()).not.toContain(last);
    expect(await refused({ action: "icon_move", target: last, place: "left" })).toMatchObject({ code: "not_found" });
    expect(await did({ action: "icon_add", target: last })).toContain("now has an icon");
    expect(await order()).toContain(last);
    expect(await did({ action: "icon_add", target: last })).toContain("already had an icon");

    // At once: the order the page settles for an icon put back must not undo
    // the move. Whether the two meet is a matter of a few ms, so more than once.
    for (let round = 0; round < 12; round++) {
      await did({ action: "icon_remove", target: last });
      await did({ action: "icon_add", target: last });
      expect(await did({ action: "icon_move", target: last, place: "top left" })).toContain("column 1, row 1");
      expect((await order())[0]).toBe(last);
    }
    expect(await did({ action: "icons_arrange" })).toBe("The icons stand in their original order.");
    expect(await order()).toEqual(before);

    const wasPinned = (await look()).bar.includes(last);
    if (wasPinned) await did({ action: "bar_unpin", target: last });
    expect(await did({ action: "bar_pin", target: last })).toContain("is pinned to the bar");
    expect((await look()).bar).toContain(last);
    expect(await did({ action: "bar_unpin", target: last })).toContain("is unpinned from the bar");
    expect((await look()).bar).not.toContain(last);
    expect(await refused({ action: "bar_pin", target: "no-such-app" })).toMatchObject({ code: "not_found" });

    await did({ action: "menu_open" });
    expect((await look()).menu_open).toBe(true);
    await did({ action: "menu_close" });
    expect((await look()).menu_open).toBe(false);
    expect(await refused({ action: "page", target: "2" })).toMatchObject({ code: "not_possible" });
  });
});

describe("a phone, asked by the assistant", () => {
  it("opens and closes apps and the chat, and says plainly what it cannot do", async () => {
    saved = snapshotDesktop([{ id: "settings-1", appId: "settings", zIndex: 100, minimized: true }], { savedAt: 1 });
    screenSize(360, 800);
    await desktop();
    expect(lines[0]).toMatchObject({ phone: true });
    expect((await look()).layout).toBe("phone");

    for (const command of [
      { action: "chat_place", place: "left" },
      { action: "window_place", target: "settings", place: "left" },
      { action: "side_by_side", target: "files,settings" },
      { action: "icon_move", target: "files", place: "top left" },
      { action: "bar_pin", target: "files" },
    ] as DesktopCommand[]) {
      expect(await refused(command)).toMatchObject({ code: "phone", message: expect.stringMatching(/^This is a phone/) });
    }

    await did({ action: "chat_open" });
    expect(await did({ action: "open", target: "files", place: "left" })).toMatch(/fills the phone's screen\. A phone shows one app at a time/);
    expect(screen.getByTestId("mobile-app-window")).toHaveAttribute("data-phone-window", expect.stringMatching(/^files-/));
    // The words in it are the owner's there too.
    fireEvent.input(screen.getByTestId("files-text"), { target: { value: "half a letter" } });
    expect(await refused({ action: "window_close", target: "files" })).toMatchObject({ code: "unsaved" });
    // Another home page puts every open app away, this one's words with it.
    expect(await refused({ action: "page", target: "1" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("not minimized") });
    expect(screen.getByTestId("files-text")).toHaveValue("half a letter");
    fireEvent.input(screen.getByTestId("files-text"), { target: { value: "" } });
    expect(await did({ action: "page", target: "1" })).toMatch(/^The home screen shows page 1/);
    await waitFor(async () => expect((await look()).windows.map((one) => one.state)).toEqual(["minimized", "minimized"]));
    await did({ action: "window_front", target: "settings" });
    expect(await did({ action: "window_close", target: "settings" })).toMatch(/ is closed\.$/);
    expect(await did({ action: "chat_open" })).toBe("The chat is open and fills the phone's screen.");
    expect(await did({ action: "chat_close" })).toMatch(/^The chat is closed/);
  });

  it("closes no Files window it keeps behind the home screen with words in it", async () => {
    screenSize(360, 800);
    await desktop();
    await did({ action: "open", target: "files" });
    fireEvent.input(screen.getByTestId("files-text"), { target: { value: "half a letter" } });
    // Files stays on the page behind another app, so that one may come up.
    await did({ action: "open", target: "settings" });
    fireEvent.click(screen.getByTestId("shelf-home-handle"));
    await waitFor(() => expect(screen.queryByTestId("mobile-app-window")).toBeNull());
    expect((await look()).windows.find((one) => one.app === "files")).toMatchObject({ state: "minimized", holds: "unsaved text" });
    expect(await refused({ action: "window_close", target: "files" })).toMatchObject({ code: "unsaved", message: expect.stringContaining("not closed") });
    expect(screen.getByTestId("files-text")).toHaveValue("half a letter");
  });

  it("brings up no other app over one with words in it", async () => {
    saved = snapshotDesktop([{ id: "files-1", appId: "files", zIndex: 100, minimized: true }], { savedAt: 1 });
    screenSize(360, 800);
    await desktop();
    await did({ action: "open", target: "settings" });
    fireEvent.input(screen.getByTestId("settings-name"), { target: { value: "half a name" } });
    for (const command of [{ action: "open", target: "files" }, { action: "window_front", target: "files" }] as DesktopCommand[]) {
      expect(await refused(command)).toMatchObject({ code: "unsaved", message: expect.stringMatching(/stays on the screen/) });
    }
    expect((await look()).windows.map((one) => one.app)).toEqual(["files", "settings"]);
    // The same app again takes nothing away.
    await did({ action: "open", target: "settings" });
    expect(screen.getByTestId("settings-name")).toHaveValue("half a name");
    fireEvent.input(screen.getByTestId("settings-name"), { target: { value: "" } });
    await did({ action: "window_front", target: "files" });
    expect(screen.getByTestId("mobile-app-window")).toHaveAttribute("data-phone-window", "files-1");
  });

  it("opens no app's first window over its second one with words in it", async () => {
    saved = snapshotDesktop([
      { id: "settings-1", appId: "settings", zIndex: 100, minimized: false },
      { id: "settings-2", appId: "settings", zIndex: 101, minimized: false },
    ], { savedAt: 1 });
    screenSize(360, 800);
    await desktop();
    const shown = () => screen.getByTestId("mobile-app-window").getAttribute("data-phone-window");
    await waitFor(() => expect(shown()).toBe("settings-2"));
    fireEvent.input(screen.getByTestId("settings-name"), { target: { value: "half a name" } });
    expect(await refused({ action: "open", target: "settings" })).toMatchObject({ code: "unsaved", message: expect.stringMatching(/stays on the screen/) });
    expect(shown()).toBe("settings-2");
    expect(screen.getByTestId("settings-name")).toHaveValue("half a name");
    fireEvent.input(screen.getByTestId("settings-name"), { target: { value: "" } });
    await did({ action: "open", target: "settings" });
    expect(shown()).toBe("settings-1");
  });
});
