import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@/tests/helpers/test-utils";
import TerminalTabs from "@/components/TerminalTabs";
import { PASTE_MODE_WAIT_MS } from "@/components/TerminalApp";
import { DESKTOP_STATE_VERSION, sanitizeDesktopState, snapshotDesktop } from "@/lib/desktop-state";

/**
 * A chat command card's Open in Terminal (TASK-3218): the window's
 * `pasteCommand` is put at the first shell's prompt ONCE and unsent — no line
 * ending; several lines only as one bracketed paste, and only once the shell
 * has turned that mode on — and never again: not on a reconnect, a new shell
 * after an ended one, or a window restored after a refresh.
 */

interface Frame { type: string; data?: string }

const SESSION_NEW = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

const sockets: FakeWs[] = [];
const sent: Frame[] = [];

class FakeWs {
  static readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { sockets.push(this); }
  send(raw: string) { sent.push(JSON.parse(raw) as Frame); }
  close() { this.readyState = 3; }
  open() { this.readyState = FakeWs.OPEN; this.onopen?.(); }
  message(msg: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(msg) } as MessageEvent); }
  drop(code = 1006) { this.readyState = 3; this.onclose?.({ code }); }
  get query() { return new URL(this.url).searchParams; }
}

/** Whether the shell has turned bracketed paste on, as xterm would have parsed it. */
let bracketed = false;

interface FakeTerm {
  cols: number; rows: number;
  lines: string[];
  modes: { bracketedPasteMode: boolean };
  press: (ev: Partial<KeyboardEvent>) => boolean | undefined;
  /** What the owner types, as xterm hands it on. */
  type: (data: string) => void;
}
const terms: FakeTerm[] = [];
function makeTerm(): FakeTerm {
  let keyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
  let dataHandler: ((data: string) => void) | null = null;
  const term = {
    cols: 80, rows: 24,
    lines: [] as string[],
    get modes() { return { bracketedPasteMode: bracketed }; },
    loadAddon: () => {}, open: () => {}, focus: () => {}, dispose: () => {},
    // xterm calls back once the data has been parsed.
    write: (d: string, done?: () => void) => { term.lines.push(d); done?.(); },
    writeln: (d: string) => { term.lines.push(d); },
    clear: () => {}, reset: () => { term.lines.length = 0; },
    getSelection: () => "",
    onData: (fn: (data: string) => void) => { dataHandler = fn; return { dispose: () => {} }; },
    type: (data: string) => dataHandler?.(data),
    attachCustomKeyEventHandler: (fn: (ev: KeyboardEvent) => boolean) => { keyHandler = fn; },
    press: (ev: Partial<KeyboardEvent>) => keyHandler?.({ type: "keydown", preventDefault: () => {}, ...ev } as KeyboardEvent),
  };
  terms.push(term);
  return term;
}

vi.mock("@xterm/xterm", () => ({
  Terminal: class { constructor() { return makeTerm() as unknown as object; } },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

beforeEach(() => {
  sockets.length = 0;
  sent.length = 0;
  terms.length = 0;
  bracketed = false;
  const WebSocketStub = function (url: string) { return new FakeWs(url); } as unknown as typeof WebSocket;
  (WebSocketStub as unknown as { OPEN: number }).OPEN = FakeWs.OPEN;
  vi.stubGlobal("WebSocket", WebSocketStub);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const shellSockets = () => sockets.filter((ws) => !ws.query.has("end"));
const typed = () => sent.filter((f) => f.type === "input").map((f) => f.data);

/** A new shell on socket `n`: open, started, then what it prints. */
async function newShell(n: number, ...output: string[]) {
  await act(async () => {
    sockets[n].open();
    sockets[n].message({ type: "started", session: SESSION_NEW, shell: "/bin/bash", cwd: "/" });
    for (const data of output) sockets[n].message({ type: "output", data });
  });
}

describe("a Terminal opened from a chat command card", () => {
  it("puts a one-line command at the new shell's prompt with no line ending, once, and never saves it with the tab", async () => {
    const onStateChange = vi.fn();
    render(<TerminalTabs pasteCommand="sudo apt update" onStateChange={onStateChange} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "owner@box:~$ ", "\r\n", "owner@box:~$ ");
    expect(typed()).toEqual(["sudo apt update"]);
    // Saved as a plain shell: nothing to type or run after a refresh.
    await waitFor(() => expect(onStateChange).toHaveBeenLastCalledWith({ tabs: [{ id: 1, session: SESSION_NEW }], activeId: 1, nextId: 2 }));
  });

  it("sends several lines as ONE bracketed paste, and only once the shell has turned that mode on", async () => {
    render(<TerminalTabs pasteCommand={"sudo apt update\nsudo apt install -y htop\n"} onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome to the box\r\n");
    expect(typed()).toEqual([]);
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "\x1b[?2004howner@box:~$ " }); });
    expect(typed()).toEqual(["\x1b[200~sudo apt update\nsudo apt install -y htop\x1b[201~"]);
    await act(async () => { sockets[0].message({ type: "output", data: "more" }); });
    expect(typed()).toHaveLength(1);
  });

  it("sends no multi-line command to a shell that never turns bracketed paste on, and says so", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TerminalTabs pasteCommand={"cd /srv\nmake install"} onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "$ ");
    await act(async () => { await vi.advanceTimersByTimeAsync(PASTE_MODE_WAIT_MS + 50); });
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "$ " }); });
    expect(typed()).toEqual([]);
  });

  it("puts nothing at the prompt for a command holding a control character", async () => {
    bracketed = true;
    render(<TerminalTabs pasteCommand={"echo hi\x1b[201~\nrm -rf ~/scratch\n"} onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "$ ");
    expect(typed()).toEqual([]);
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
  });

  it("never pastes again into the new shell a dropped connection brings", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    // The standalone page's kind: no session, so a reconnect is a NEW shell.
    render(<TerminalTabs pasteCommand="uptime" />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "$ ");
    expect(typed()).toEqual(["uptime"]);
    await act(async () => { sockets[0].drop(1006); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(shellSockets()).toHaveLength(2));
    await newShell(1, "$ ");
    expect(typed()).toEqual(["uptime"]);
  });

  it("never pastes again into the new shell Enter starts after the first one ended", async () => {
    render(<TerminalTabs pasteCommand="df -h" onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "$ ");
    expect(typed()).toEqual(["df -h"]);
    await act(async () => {
      sockets[0].message({ type: "exit", code: 0 });
      sockets[0].drop(1000);
    });
    act(() => { terms[0].press({ key: "Enter" }); });
    await waitFor(() => expect(shellSockets()).toHaveLength(2));
    await newShell(1, "$ ");
    expect(typed()).toEqual(["df -h"]);
  });

  it("drops a pending paste when the owner types first, and says so: it would land in their line", async () => {
    render(<TerminalTabs pasteCommand={"cd /srv\nmake install"} onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome\r\n");
    // Waiting for bracketed paste mode, the owner starts typing.
    act(() => { terms[0].type("l"); });
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "\x1b[?2004h$ " }); });
    expect(typed()).toEqual(["l"]);
  });

  it("keeps a pending paste through xterm's own answers to the shell's queries: they are not the owner typing", async () => {
    render(<TerminalTabs pasteCommand={"cd /srv\nmake install"} onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome\r\n");
    act(() => {
      terms[0].type("\x1b[?1;2c");
      terms[0].type("\x1b[24;1R");
      terms[0].type("\x1b]11;rgb:0000/0000/0000\x1b\\");
      terms[0].type("\x1b[I");
    });
    expect(screen.queryByTestId("terminal-notice")).toBeNull();
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "\x1b[?2004h$ " }); });
    expect(typed().at(-1)).toBe("\x1b[200~cd /srv\nmake install\x1b[201~");
  });

  it("says so when the connection dropped before a pending paste went, and the new shell gets nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TerminalTabs pasteCommand={"cd /srv\nmake install"} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome\r\n");
    await act(async () => { sockets[0].drop(1006); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(shellSockets()).toHaveLength(2));
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
    bracketed = true;
    await newShell(1, "\x1b[?2004h$ ");
    expect(typed()).toEqual([]);
  });

  it("drops a one-line paste too when a key reaches the shell before the shell's first output", async () => {
    render(<TerminalTabs pasteCommand="uptime" onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await act(async () => {
      sockets[0].open();
      sockets[0].message({ type: "started", session: SESSION_NEW, shell: "/bin/bash", cwd: "/" });
    });
    act(() => { terms[0].type("x"); });
    await act(async () => { sockets[0].message({ type: "output", data: "$ " }); });
    expect(typed()).toEqual(["x"]);
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
  });

  it("is a one-shot of the window's record: a restored window carries no paste", () => {
    const state = sanitizeDesktopState({
      v: DESKTOP_STATE_VERSION,
      savedAt: 1,
      windows: [{ id: "terminal-1", appId: "terminal", minimized: false, meta: { paste: "sudo reboot", command: "htop" } }],
      focusedId: null,
    });
    expect(state?.windows[0].meta).toEqual({ command: "htop" });
  });
});

describe("a Terminal opened by a chat command card's Run", () => {
  it("pastes the command as ONE bracketed paste (a tab is text), then a separate Enter, once the shell asks for that mode", async () => {
    render(<TerminalTabs runCommand={"printf 'a\tb\\n'"} onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome\r\n");
    expect(typed()).toEqual([]);
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "\x1b[?2004h$ " }); });
    expect(typed()).toEqual(["\x1b[200~printf 'a\tb\\n'\x1b[201~", "\r"]);
    await act(async () => { sockets[0].message({ type: "output", data: "a\tb\r\n$ " }); });
    expect(typed()).toHaveLength(2);
  });

  it("never runs it again: Enter after the shell ended starts a plain shell, and the tab is saved without it", async () => {
    bracketed = true;
    const onStateChange = vi.fn();
    render(<TerminalTabs runCommand="uptime" onStateChange={onStateChange} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "$ ");
    expect(typed()).toEqual(["\x1b[200~uptime\x1b[201~", "\r"]);
    await waitFor(() => expect(onStateChange).toHaveBeenLastCalledWith({ tabs: [{ id: 1, session: SESSION_NEW }], activeId: 1, nextId: 2 }));
    await act(async () => {
      sockets[0].message({ type: "exit", code: 0 });
      sockets[0].drop(1000);
    });
    act(() => { terms[0].press({ key: "Enter" }); });
    await waitFor(() => expect(shellSockets()).toHaveLength(2));
    await newShell(1, "$ ");
    expect(typed()).toEqual(["\x1b[200~uptime\x1b[201~", "\r"]);
  });

  it("never runs it in the new shell a dropped connection brings", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    bracketed = true;
    render(<TerminalTabs runCommand="df -h" />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "$ ");
    expect(typed()).toEqual(["\x1b[200~df -h\x1b[201~", "\r"]);
    await act(async () => { sockets[0].drop(1006); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    await waitFor(() => expect(shellSockets()).toHaveLength(2));
    await newShell(1, "$ ");
    expect(typed()).toHaveLength(2);
  });

  it("is dropped, with no Enter, when the owner types before it went", async () => {
    render(<TerminalTabs runCommand="make test" onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome\r\n");
    act(() => { terms[0].type("q"); });
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "\x1b[?2004h$ " }); });
    expect(typed()).toEqual(["q"]);
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
  });

  it("is dropped, with no Enter, the moment the owner presses Ctrl+V: not when the press's ^V goes 120 ms later", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TerminalTabs runCommand="make test" onStateChange={() => {}} />);
    await waitFor(() => expect(shellSockets()).toHaveLength(1));
    await newShell(0, "Welcome\r\n");
    act(() => { terms[0].press({ key: "v", code: "KeyV", ctrlKey: true }); });
    // The shell turns bracketed paste on before the press's ^V went.
    bracketed = true;
    await act(async () => { sockets[0].message({ type: "output", data: "\x1b[?2004h$ " }); });
    expect(typed()).toEqual([]);
    expect(screen.getByTestId("terminal-notice")).toHaveTextContent(/not put at the prompt/);
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(typed()).toEqual(["\x16"]);
  });

  it("strips the window's `run` and `paste` from a saved desktop: a restored window runs nothing", () => {
    const snap = snapshotDesktop([{ id: "terminal-1", appId: "terminal", minimized: false, zIndex: 1, meta: { run: "make deploy", paste: "sudo reboot", command: "htop" } }], { savedAt: 1 });
    expect(snap.windows[0].meta).toEqual({ command: "htop" });
    const state = sanitizeDesktopState({ ...snap, windows: [{ ...snap.windows[0], meta: { run: "make deploy" } }] });
    expect(state?.windows[0].meta).toBeUndefined();
  });
});
