import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
/**
 * Terminal sessions that outlive the page (TASK-1306, scripts/terminal-sessions.mjs):
 * a shell keeps running when its socket goes, a later socket reattaches by id
 * and is shown the scrollback, a session nobody reattaches to is ended after
 * the idle time, one user never reaches another's, and closing by hand ends it.
 */
import { describe, expect, it, vi } from "vitest";
import {
  OWNER_KEY,
  Scrollback,
  createSessionRegistry,
  envInt,
  handleConnection,
  PROMPT_COMMAND,
} from "../../../scripts/terminal-sessions.mjs";

// Starts a real bash, see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

class FakePty {
  static next = 1000;
  pid = FakePty.next++;
  written: string[] = [];
  sizes: Array<[number, number]> = [];
  killed = false;
  private dataCbs: Array<(d: string) => void> = [];
  private exitCbs: Array<(e: { exitCode: number }) => void> = [];
  write(d: string) { this.written.push(d); }
  resize(c: number, r: number) { this.sizes.push([c, r]); }
  kill() {
    this.killed = true;
    this.exit(0);
  }
  onData(cb: (d: string) => void) { this.dataCbs.push(cb); }
  onExit(cb: (e: { exitCode: number }) => void) { this.exitCbs.push(cb); }
  emit(d: string) { for (const cb of this.dataCbs) cb(d); }
  exit(code: number) { for (const cb of this.exitCbs) cb({ exitCode: code }); }
}

class FakeSocket {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  private handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.fire("close");
  }
  on(event: string, fn: (...args: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), fn]);
  }
  fire(event: string, ...args: unknown[]) { for (const fn of this.handlers.get(event) ?? []) fn(...args); }
  message(msg: unknown) { this.fire("message", Buffer.from(JSON.stringify(msg))); }
  types() { return this.sent.map((m) => m.type); }
  output() { return this.sent.filter((m) => m.type === "output").map((m) => m.data).join(""); }
}

let idCounter = 0;
function setup(opts: Parameters<typeof createSessionRegistry>[0] = {}) {
  const ptys: FakePty[] = [];
  const registry = createSessionRegistry({
    idleMs: 60_000,
    newId: () => `session-${String(++idCounter).padStart(16, "0")}`,
    ...opts,
  });
  const connect = (query: string, owner = OWNER_KEY) => {
    const ws = new FakeSocket();
    handleConnection(registry, ws, {
      owner,
      params: new URLSearchParams(query),
      spawn: () => {
        const pty = new FakePty();
        ptys.push(pty);
        return { pty, info: { shell: "/bin/bash", cwd: "/home/owner" } }; // public-hygiene: allow synthetic test fixture, not a real host/account/credential
      },
    });
    return ws;
  };
  return { registry, ptys, connect };
}

function startedId(ws: FakeSocket): string {
  const started = ws.sent.find((m) => m.type === "started");
  expect(typeof started?.session).toBe("string");
  return started!.session as string;
}

describe("a device session (session=new)", () => {
  it("keeps the shell running when its socket closes, and a reattach gets the scrollback then live output", () => {
    const { ptys, connect } = setup();
    const first = connect("session=new");
    const id = startedId(first);
    first.message({ type: "resize", cols: 120, rows: 40 });
    ptys[0].emit("tick 1\r\n");
    first.close();
    expect(ptys[0].killed).toBe(false);

    // Output produced while nobody watched is kept.
    ptys[0].emit("tick 2\r\n");
    const second = connect(`session=${id}`);
    expect(second.types().slice(0, 2)).toEqual(["attached", "output"]);
    expect(second.sent[0]).toMatchObject({ type: "attached", session: id, shell: "/bin/bash" });
    expect(second.sent[1]).toMatchObject({ replay: true });
    expect(second.output()).toBe("tick 1\r\ntick 2\r\n");

    ptys[0].emit("tick 3\r\n");
    expect(second.sent.at(-1)).toEqual({ type: "output", data: "tick 3\r\n" });
    second.message({ type: "input", data: "ls\r" });
    expect(ptys[0].written).toEqual(["ls\r"]);
    expect(ptys).toHaveLength(1);
  });

  it("gives every attached page the output and takes input from any", () => {
    const { ptys, connect } = setup();
    const a = connect("session=new");
    const id = startedId(a);
    a.message({ type: "resize", cols: 80, rows: 24 });
    const b = connect(`session=${id}`);
    ptys[0].emit("both\r\n");
    expect(a.output()).toContain("both");
    expect(b.output()).toContain("both");
    b.message({ type: "input", data: "x" });
    a.message({ type: "input", data: "y" });
    expect(ptys[0].written).toEqual(["x", "y"]);
  });

  it("ends a session nobody reattaches to after the idle time, and then answers gone", () => {
    vi.useFakeTimers();
    try {
      const { ptys, connect } = setup({ idleMs: 5_000 });
      const ws = connect("session=new");
      const id = startedId(ws);
      ws.message({ type: "resize", cols: 80, rows: 24 });
      ws.close();
      vi.advanceTimersByTime(4_999);
      expect(ptys[0].killed).toBe(false);
      // A reattach inside the window stops the clock...
      const back = connect(`session=${id}`);
      vi.advanceTimersByTime(60_000);
      expect(ptys[0].killed).toBe(false);
      // ...and leaving again starts it over.
      back.close();
      vi.advanceTimersByTime(5_000);
      expect(ptys[0].killed).toBe(true);
      const late = connect(`session=${id}`);
      expect(late.sent).toEqual([{ type: "gone" }]);
      expect(late.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never lets one user reach another's session — it is answered as one that does not exist", () => {
    const { ptys, connect } = setup();
    const owners = connect("session=new");
    const id = startedId(owners);
    owners.message({ type: "resize", cols: 80, rows: 24 });
    const alice = connect(`session=${id}`, "alice");
    expect(alice.sent).toEqual([{ type: "gone" }]);
    const aliceEnd = connect(`end=${id}`, "alice");
    expect(aliceEnd.sent).toEqual([{ type: "gone" }]);
    expect(ptys[0].killed).toBe(false);
  });

  it("ends the session when it is closed by hand, telling any page still attached", () => {
    const { ptys, registry, connect } = setup();
    const ws = connect("session=new");
    const id = startedId(ws);
    ws.message({ type: "resize", cols: 80, rows: 24 });
    const end = connect(`end=${id}`);
    expect(end.sent).toEqual([{ type: "ended" }]);
    expect(ptys[0].killed).toBe(true);
    expect(ws.closed).toBe(true);
    expect(registry.list()).toHaveLength(0);
    expect(connect(`session=${id}`).sent).toEqual([{ type: "gone" }]);
  });

  it("answers gone for an unknown or malformed id, without starting a shell", () => {
    const { ptys, connect } = setup();
    expect(connect("session=AAAAAAAAAAAAAAAAAAAA").sent).toEqual([{ type: "gone" }]);
    expect(connect("session=../../etc/passwd").sent).toEqual([{ type: "gone" }]);
    expect(connect("end=nope").sent).toEqual([{ type: "gone" }]);
    expect(ptys).toHaveLength(0);
  });

  it("keeps a shell that ended while nobody watched, so a reattach shows how it ended", () => {
    const { ptys, connect } = setup();
    const ws = connect("session=new");
    const id = startedId(ws);
    ws.message({ type: "resize", cols: 80, rows: 24 });
    ws.close();
    ptys[0].emit("done\r\n");
    ptys[0].exit(3);
    const back = connect(`session=${id}`);
    expect(back.types()).toEqual(["attached", "output", "exit"]);
    expect(back.sent[2]).toEqual({ type: "exit", code: 3 });
    expect(back.closed).toBe(true);
  });

  it("ends a new session whose page never spoke on it — a reload during the handshake leaves nothing behind", () => {
    const { ptys, registry, connect } = setup();
    const ws = connect("session=new");
    ws.close();
    expect(ptys[0].killed).toBe(true);
    expect(registry.list()).toHaveLength(0);
  });

  it("holds each user to a number of unwatched sessions, ending the oldest first", () => {
    let clock = 0;
    const { ptys, registry, connect } = setup({ maxDetachedPerUser: 2, now: () => ++clock });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const ws = connect("session=new");
      ids.push(startedId(ws));
      ws.message({ type: "resize", cols: 80, rows: 24 });
      ws.close();
    }
    expect(ptys.map((p) => p.killed)).toEqual([true, false, false]);
    expect(registry.list().map((s) => s.id)).toEqual(ids.slice(1));
    // Another user's sessions are not counted against this one.
    const other = connect("session=new", "alice");
    other.message({ type: "resize", cols: 80, rows: 24 });
    expect(ptys.slice(0, 3).map((p) => p.killed)).toEqual([true, false, false]);
  });
});

describe("a plain connection (no session asked for)", () => {
  it("is the old behaviour: a fresh shell that ends with its socket, with no id handed out", () => {
    const { ptys, registry, connect } = setup();
    const ws = connect("");
    expect(ws.sent[0]).toEqual({ type: "started", shell: "/bin/bash", cwd: "/home/owner" }); // public-hygiene: allow synthetic test fixture, not a real host/account/credential
    ws.message({ type: "resize", cols: 80, rows: 24 });
    ws.close();
    expect(ptys[0].killed).toBe(true);
    expect(registry.list()).toHaveLength(0);
  });

  it("tells the client and closes when the shell cannot start, leaving the server up", () => {
    const registry = createSessionRegistry();
    const ws = new FakeSocket();
    handleConnection(registry, ws, {
      owner: OWNER_KEY,
      params: new URLSearchParams("session=new"),
      spawn: () => { throw new Error("EAGAIN"); },
    });
    expect(ws.types()).toEqual(["output", "exit"]);
    expect(ws.output()).toContain("Failed to start shell: EAGAIN");
    expect(ws.closed).toBe(true);
  });

  it("ignores a malformed message and an invalid resize", () => {
    const { ptys, connect } = setup();
    const ws = connect("session=new");
    ws.fire("message", Buffer.from("not json"));
    ws.message({ type: "resize", cols: -1, rows: "x" });
    ws.message({ type: "resize", cols: 100, rows: 30 });
    expect(ptys[0].sizes).toEqual([[100, 30]]);
  });
});

describe("Scrollback", () => {
  it("keeps the last characters up to its cap, cut at a line start", () => {
    const sb = new Scrollback(20);
    sb.append("line-one\r\nline-two\r\n");
    sb.append("line-three\r\n");
    const text = sb.text();
    expect(text.length).toBeLessThanOrEqual(20);
    expect(text).toBe("line-three\r\n");
  });

  it("stays bounded under a flood of output", () => {
    const sb = new Scrollback(1000);
    for (let i = 0; i < 10_000; i++) sb.append(`row ${i}\r\n`);
    expect(sb.text().length).toBeLessThanOrEqual(1000);
    expect(sb.text().endsWith("row 9999\r\n")).toBe(true);
    expect(sb.buf.length).toBeLessThanOrEqual(1250);
  });
});

describe("envInt", () => {
  it.each([
    [undefined, 7],
    ["", 7],
    ["30", 30],
    ["0", 7],
    ["abc", 7],
    ["1.5", 7],
    ["99999999", 7],
  ])("reads %s as %s", (value, expected) => {
    expect(envInt(value as string | undefined, 7, 1, 1000)).toBe(expected);
  });
});

describe("the `foreground` question", () => {
  // Asked by the Terminal before a plain Ctrl+V becomes a pasted picture. What
  // the answer IS is terminal-foreground.mjs's business (its own test); here:
  // who is answered, with what shape, and that the shell hears none of it.
  const connectWith = (answer: { taker: "claude" | "shell" | null; name: string | null }) => {
    const registry = createSessionRegistry({ idleMs: 60_000, newId: () => `session-${String(++idCounter).padStart(16, "0")}` });
    const ptys: FakePty[] = [];
    const asked: unknown[] = [];
    const connect = (query: string) => {
      const ws = new FakeSocket();
      handleConnection(registry, ws, {
        owner: OWNER_KEY,
        params: new URLSearchParams(query),
        spawn: () => {
          const pty = new FakePty();
          ptys.push(pty);
          return { pty, info: {} };
        },
        foreground: (pty: unknown) => { asked.push(pty); return answer; },
      });
      return ws;
    };
    return { connect, ptys, asked };
  };

  it("answers the asker with the box's verdict on its own PTY, and sends the shell nothing", () => {
    const { connect, ptys, asked } = connectWith({ taker: "claude", name: "claude" });
    const ws = connect("session=new");
    ws.message({ type: "foreground", id: 7 });
    expect(ws.sent.at(-1)).toEqual({ type: "foreground", id: 7, taker: "claude", name: "claude", unsent: false, inputs: 0 });
    expect(asked).toEqual([ptys[0]]);
    expect(ptys[0].written).toEqual([]);
  });

  it("says no in the same shape", () => {
    const { connect } = connectWith({ taker: null, name: "vi" });
    const ws = connect("session=new");
    ws.message({ type: "foreground", id: 1 });
    expect(ws.sent.at(-1)).toEqual({ type: "foreground", id: 1, taker: null, name: "vi", unsent: false, inputs: 0 });
  });

  it("answers only the socket that asked", () => {
    const { connect } = connectWith({ taker: "shell", name: "bash" });
    const first = connect("session=new");
    const second = connect(`session=${startedId(first)}`);
    second.message({ type: "foreground", id: 1 });
    expect(second.sent.at(-1)).toMatchObject({ type: "foreground", id: 1 });
    expect(first.types()).not.toContain("foreground");
  });

  // TASK-4062: the words outlive the page, so it is the box that knows of them.
  it("says whether words stand at the prompt, whoever typed them and whatever page asks", () => {
    const { connect, ptys } = connectWith({ taker: "shell", name: "bash" });
    const first = connect("session=new");
    const id = startedId(first);
    const unsent = (ws: FakeSocket) => { ws.message({ type: "foreground", id: 1 }); return ws.sent.at(-1)!.unsent; };
    const type = (ws: FakeSocket, data: string) => ws.message({ type: "input", data });
    expect(unsent(first)).toBe(false);
    type(first, "half a comm");
    // The page is loaded again, or another device shows the same shell.
    first.close();
    const second = connect(`session=${id}`);
    expect(unsent(second)).toBe(true);
    const third = connect(`session=${id}`);
    type(third, "\x03");
    // The terminal's own answer to a query, and a ^V alone, are no words.
    second.message({ type: "input", data: "\x1b[?1;2c", reply: true });
    type(second, "\x16");
    expect(unsent(second)).toBe(false);
    expect(ptys[0].written.slice(-2)).toEqual(["\x1b[?1;2c", "\x16"]);
    // …but the next key, even another page's, is text.
    type(third, "\r");
    expect(unsent(second)).toBe(true);
  });

  // Each key in a message of its own, as a keyboard sends them.
  it.each([
    ["Enter", ["\r"], false],
    ["Ctrl+C", ["\x03"], false],
    ["Ctrl+U: it takes only what stands before the cursor", ["\x15"], true],
    ["Ctrl+V, Ctrl+U", ["\x16", "\x15"], true],
    ["Ctrl+V, Enter", ["\x16", "\r"], true],
    ["Ctrl+V, Ctrl+C", ["\x16", "\x03"], true],
    ["Ctrl+Q, Enter", ["\x11", "\r"], true],
    ["Alt+Enter", ["\x1b\r"], true],
    ["Ctrl+V, Enter, Enter", ["\x16", "\r", "\r"], false],
    ["Ctrl+V, Ctrl+V, Ctrl+C", ["\x16", "\x16", "\x03"], false],
  ])("words at the prompt, then %s", (_keys, keys, left) => {
    const { connect } = connectWith({ taker: "shell", name: "bash" });
    const ws = connect("session=new");
    for (const data of ["echo unsent", ...keys]) ws.message({ type: "input", data });
    ws.message({ type: "foreground", id: 1 });
    expect(ws.sent.at(-1)!.unsent).toBe(left);
  });

  it("hands back no id it was not given as a number", () => {
    const { connect } = connectWith({ taker: "shell", name: "bash" });
    const ws = connect("session=new");
    ws.message({ type: "foreground", id: "7; rm -rf ~" });
    expect(ws.sent.at(-1)).toMatchObject({ type: "foreground", id: null });
    ws.message({ type: "foreground" });
    expect(ws.sent.at(-1)).toMatchObject({ type: "foreground", id: null });
  });

  it("says no, without throwing, for a PTY it cannot look at (the default reader, off a fake PTY)", () => {
    const { connect } = setup();
    const ws = connect("session=new");
    ws.message({ type: "foreground", id: 3 });
    expect(ws.sent.at(-1)).toEqual({ type: "foreground", id: 3, taker: null, name: null, unsent: false, inputs: 0 });
  });
});

/** What bash prints: before its own prompt, and as it takes a line. */
const MARK = "\x1b]133;A\x07";
const TAKEN = "\x1b[?2004l";

it("asks bash for that mark, the owner's and another user's alike", () => {
  const printed = (command: string) => execFileSync("bash", ["-c", command], { encoding: "utf8" });
  expect(printed(PROMPT_COMMAND)).toBe(MARK);
  const helper = readFileSync("config/clawbox-user-helper.sh", "utf8").match(/^ {4}(PROMPT_COMMAND=.*) \\$/m)![1];
  expect(printed(`${helper}; printf %s "$PROMPT_COMMAND"`)).toBe(PROMPT_COMMAND);
});

// TASK-4062: the assistant's close. Whatever its page was told before, the box
// has the last word, on all of the window's sessions at once.
describe("ending a window's sessions only while they are idle (end-idle=)", () => {
  let front: { taker: "claude" | "shell" | null; name: string | null; jobs?: true };
  function twoTabs() {
    const { registry, ptys, connect } = setup();
    front = { taker: "shell", name: "bash" };
    const ask = (query: string, owner = OWNER_KEY) => {
      const ws = new FakeSocket();
      handleConnection(registry, ws, {
        owner, params: new URLSearchParams(query), foreground: () => front,
        spawn: () => { throw new Error("no shell is started for this"); },
      });
      return ws;
    };
    const ids = [0, 1].map(() => {
      const tab = connect("session=new");
      tab.message({ type: "resize", cols: 80, rows: 24 });
      return startedId(tab);
    });
    /** What the page was told of each, as it hands it back. */
    const told = () => ids.map((id) => {
      const ws = ask(`session=${id}`);
      ws.message({ type: "foreground", id: 1 });
      const { inputs } = ws.sent.at(-1)!;
      ws.close();
      return `${id}:${inputs}`;
    }).join(",");
    const type = (i: number, data: string) => {
      const ws = ask(`session=${ids[i]}`);
      ws.message({ type: "input", data });
      ws.close();
    };
    return { registry, ptys, ask, ids, told, type };
  }

  it("ends all of them, one that has exited or is gone with the rest", () => {
    const { registry, ptys, ask, ids, told, type } = twoTabs();
    type(0, "ls\r");
    ptys[0].emit(`ls\r\n${TAKEN}\rnotes.txt\r\n${MARK}\x1b[?2004h$ `);
    const ws = ask(`end-idle=${told()}`);
    expect(ws.types()).toEqual(["ended"]);
    expect(ws.closed).toBe(true);
    expect(ptys.map((pty) => pty.killed)).toEqual([true, true]);
    expect(registry.list()).toEqual([]);

    const next = twoTabs();
    next.ptys[0].exit(0);
    expect(next.ask(`end-idle=${next.ids[0]}:,${ids[0]}:,${next.told().split(",")[1]}`).types()).toEqual(["ended"]);
    expect(next.registry.list()).toEqual([]);
  });

  // Enter empties the line, not the shell: it may wait for the rest of a command, or run a builtin nobody sees as a process.
  it.each([
    ["the shell has not been back at its prompt since a line was sent", ["echo 'draft\r"], [`${TAKEN}\r\x1b[?2004h> `], "busy"],
    ["a line typed ahead was taken after the prompt", ["sleep 1\recho 'x\r"], [`${TAKEN}\r${MARK}\x1b[?2004h$ echo 'x\r\n${TAKEN}\r> `], "busy"],
    ["the shell gives no mark at all", ["ls\r"], ["notes.txt\r\n% "], "busy"],
    ["the unfinished command was dropped with Ctrl+C", ["echo 'draft\r", "\x03"], [`${TAKEN}\r> `, `^C${TAKEN}\r\r\n${MARK}$ `], "ended"],
    ["the mark came in two pieces", ["ls\r"], [`${TAKEN}\r${MARK.slice(0, 5)}`, `${MARK.slice(5)}$ `], "ended"],
  ])("when %s", (_when, typed, shown, answer) => {
    const { ptys, ask, told, type } = twoTabs();
    typed.forEach((data, i) => { type(0, data); ptys[0].emit(shown[i] ?? ""); });
    shown.slice(typed.length).forEach((data) => ptys[0].emit(data));
    const ws = ask(`end-idle=${told()}`);
    expect(ws.types()).toEqual([answer]);
    expect(ptys.map((pty) => pty.killed)).toEqual([answer === "ended", answer === "ended"]);
  });

  it("tells the page too that something may still run after a line was sent", () => {
    const { ptys, ask, ids, type } = twoTabs();
    const jobs = () => { const ws = ask(`session=${ids[0]}`); ws.message({ type: "foreground", id: 1 }); ws.close(); return ws.sent.at(-1)!.jobs; };
    expect(jobs()).toBeUndefined();
    type(0, "read -r answer\r");
    expect(jobs()).toBe(true);
    ptys[0].emit(MARK);
    expect(jobs()).toBeUndefined();
  });

  it("ends nothing for a request that names no session, or something else beside one", () => {
    const { ptys, ask, told } = twoTabs();
    for (const asked of ["", "garbage", `${told()},garbage`, `${told()},`]) expect(ask(`end-idle=${asked}`).types()).toEqual(["busy"]);
    expect(ptys.map((pty) => pty.killed)).toEqual([false, false]);
  });

  it.each([
    ["a line was sent in one of them since", (box) => box.type(0, "vim notes\r")],
    ["a key was pressed in one of them since", (box) => box.type(1, "\x03")],
    ["words stand at a prompt", (box) => box.type(1, "half a comm"), "now"],
    ["a program is in front", () => { front = { taker: null, name: "vi" }; }],
    ["a job stands in the background or suspended", () => { front = { taker: "shell", name: "bash", jobs: true }; }],
    ["the page does not know how many inputs there were", () => {}, "unknown"],
  ] as [string, (box: ReturnType<typeof twoTabs>) => void, ("now" | "unknown")?][])("ends none of them when %s", (_why, meanwhile, count) => {
    const box = twoTabs();
    let told = box.told();
    meanwhile(box);
    if (count === "now") told = box.told();
    if (count === "unknown") told = box.ids.map((id) => `${id}:`).join(",");
    expect(box.ask(`end-idle=${told}`).types()).toEqual(["busy"]);
    expect(box.ptys.map((pty) => pty.killed)).toEqual([false, false]);
    expect(box.registry.list()).toHaveLength(2);
    // By hand it ends all the same.
    expect(box.ask(`end=${box.ids[0]}`).types()).toEqual(["ended"]);
    expect(box.ptys.map((pty) => pty.killed)).toEqual([true, false]);
  });

  it.each([
    ["was sent `exit` since and has ended", (box) => { box.type(0, "exit\r"); box.ptys[0].exit(0); }],
    ["is not there any more", (box) => { box.ask(`end=${box.ids[0]}`); }],
  ] as [string, (box: ReturnType<typeof twoTabs>) => void][])("leaves the other one alone when one that was idle %s", (_why, meanwhile) => {
    const box = twoTabs();
    const asked = box.told();
    meanwhile(box);
    expect(box.ask(`end-idle=${asked}`).types()).toEqual(["busy"]);
    expect(box.ptys[1].killed).toBe(false);
    expect(box.registry.get(box.ids[1], OWNER_KEY)).not.toBeNull();
  });

  it("does not reach another user's session", () => {
    const { ptys, ask, told } = twoTabs();
    expect(ask(`end-idle=${told()}`, "maria").types()).toEqual(["busy"]);
    expect(ptys.map((pty) => pty.killed)).toEqual([false, false]);
  });
});
