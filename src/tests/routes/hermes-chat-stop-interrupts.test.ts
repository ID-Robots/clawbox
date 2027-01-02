import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Stop, and closing a chat, stop the turn inside Hermes (TASK-4293).
 *
 * On a real box the chat said "Stopped." while the assistant went on with every
 * command it still had to run: the turn's socket was closed, and Hermes keeps
 * the turn of a client that went away. The first answer of a new chat, stopped,
 * also lost the conversation: the next message opened a new session.
 *
 * Everything of ours is real here: the page's adapter, the two routes, the live
 * turns, the transcript on disk, the dashboard transport. Hermes is the fake.
 */
const hermes = vi.hoisted(() => {
  process.env.CLAWBOX_ROOT = `${process.env.TMPDIR || "/tmp"}/clawbox-stop-${process.pid}`;
  type Rpc = { id: number; method: string; params: Record<string, string> };
  type Listener = (...args: unknown[]) => void;
  /**
   * Hermes' chat socket, as its source has it (v1.1.2, tui_gateway):
   *  - `prompt.submit` stores the session before the turn starts
   *    (methods_prompt.py `_persist_session_row_for_submit`);
   *  - `session.interrupt` is answered at once, for the one session it names
   *    (methods_session_interrupt.py). The turn ends later, with a
   *    `message.complete` of status "interrupted" (prompt_turn.py);
   *  - `session.resume` knows stored sessions alone (methods_session.py);
   *  - a client that goes away ends nothing (session_lifecycle.py
   *    `_schedule_ws_orphan_reap`).
   */
  const box = {
    /** False: it takes the interrupt and the turn does not end. */
    endsOnInterrupt: true,
    sockets: [] as Socket[],
    stored: new Set<string>(),
    /** The turns still running, by live session id. */
    running: new Map<string, { socket: Socket; stored: string; text: string }>(),
    calls: [] as Rpc[],
    /** The live session a prompt is running in. */
    sidOf: (text: string) => [...box.running].find(([, turn]) => turn.text === text)?.[0],
    interrupted: () => box.calls.filter((rpc) => rpc.method === "session.interrupt").map((rpc) => rpc.params.session_id),
    opened: () => box.calls.filter((rpc) => /^session\.(create|resume)$/.test(rpc.method)).map((rpc) => [rpc.method, rpc.params.session_id]),
    event(sid: string, type: string, payload: unknown) {
      box.running.get(sid)?.socket.say({ method: "event", params: { type, session_id: sid, payload } });
    },
    complete(sid: string, status: string, text: string) {
      box.event(sid, "message.complete", { text, status });
      box.running.delete(sid);
    },
  };
  let made = 0;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    private readonly listeners = new Map<string, Listener[]>();
    constructor() {
      box.sockets.push(this);
      setTimeout(() => {
        this.emit("open");
        this.say({ method: "event", params: { type: "gateway.ready", payload: {} } });
      }, 0);
    }
    on(event: string, cb: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), cb]);
      return this;
    }
    once(event: string, cb: Listener) {
      const once: Listener = (...args) => { this.off(event, once); cb(...args); };
      return this.on(event, once);
    }
    off(event: string, cb: Listener) {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((known) => known !== cb));
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const cb of this.listeners.get(event) ?? []) cb(...args);
    }
    say(frame: object) {
      if (this.readyState === 1) this.emit("message", JSON.stringify({ jsonrpc: "2.0", ...frame }));
    }
    close() { this.readyState = 3; }
    send(raw: string) {
      const rpc = JSON.parse(raw) as Rpc;
      box.calls.push(rpc);
      setTimeout(() => this.answer(rpc), 0);
    }
    private answer({ id, method, params }: Rpc) {
      const ok = (result: object) => this.say({ id, result });
      if (method === "session.create" || method === "session.resume") {
        if (method === "session.resume" && !box.stored.has(params.session_id)) {
          return this.say({ id, error: { code: 4007, message: "session not found" } });
        }
        made += 1;
        this.stored = params.session_id ?? `20270102_10000${made}_abcdef`;
        return ok({ session_id: `live${made}`, stored_session_id: this.stored, info: {} });
      }
      if (method === "prompt.submit") {
        const sid = params.session_id;
        box.stored.add(this.stored);
        box.running.set(sid, { socket: this, stored: this.stored, text: params.text });
        ok({ status: "streaming" });
        return box.event(sid, "message.delta", { text: `Working on ${params.text}. ` });
      }
      ok(method === "session.interrupt" ? { status: "interrupted" } : {});
      if (method === "session.interrupt" && box.endsOnInterrupt) {
        setTimeout(() => box.complete(params.session_id, "interrupted", "Operation interrupted."), 0);
      }
    }
    private stored = "";
  }
  return { box, Socket };
});

vi.mock("ws", () => ({ WebSocket: hermes.Socket }));
vi.mock("@/lib/hermes-dashboard-auth", () => ({
  dashboardWsTicket: async () => "a-ticket",
  DASHBOARD_WS_ORIGIN: "ws://127.0.0.2:9119",
}));
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  spawn: () => { throw new Error("no Hermes CLI in this test"); },
}));
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: async () => "hermes",
}));
vi.mock("@/lib/harness/hermes-turn-record", () => ({
  withHermesStateHome: (_home: unknown, fn: () => unknown) => fn(),
  readHermesTurn: async () => null,
  readHermesUsageMarks: async () => null,
  readHermesBillingProvider: async () => "",
}));
vi.mock("@/lib/hermes-model-options", () => ({
  getModelOptions: async () => null,
  readCurrentFromCli: async () => ({ provider: "", model: "", reasoning: "" }),
  isAllowedProvider: () => true,
  isPairAllowed: () => true,
  shouldEnforcePairing: () => false,
}));

import fs from "fs";
import { NextRequest } from "next/server";
import * as chat from "@/app/setup-api/hermes/chat/route";
import * as history from "@/app/setup-api/chat/history/route";
import { capabilitiesFor, UNKNOWN_FACTS } from "@/lib/harness/capabilities";
import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { resetLiveTurns } from "@/lib/harness/hermes-live-turn";
import { readTranscript } from "@/lib/harness/transcript-store";

const { box } = hermes;
const CAPS = capabilitiesFor("hermes", { ...UNKNOWN_FACTS, hasClawaiToken: true, hermesStreamsTurns: true });
const ONE = "desktop";
const OTHER = "desktop-abc123def456";

/** A page of the chat, talking to the real routes. */
function page() {
  const shown = { key: ONE };
  const adapter = new HermesAdapter(
    CAPS,
    () => ({ devicePairing: { provider: "clawai", model: "deepseek-v4-flash" }, modelsReady: true, sessionKey: shown.key }),
    (async (input: string, init?: RequestInit) => {
      const request = new NextRequest(`http://localhost${input}`, init as ConstructorParameters<typeof NextRequest>[1]);
      const route = input.startsWith("/setup-api/chat/history") ? history : chat;
      return route[(init?.method ?? "GET") as "GET" | "DELETE"](request);
    }) as unknown as typeof fetch,
  );
  let sent = 0;
  return {
    adapter,
    /** Send `text` in the chat `key`; gives how the turn ended, and waits until Hermes runs it. */
    async send(text: string, key = ONE) {
      shown.key = key;
      const turn = { ended: "" };
      adapter.sendTurn({ text, attachments: [], idempotencyKey: `${text.replace(/\W/g, "-")}-${sent += 1}` })
        .then((reply) => { turn.ended = `said: ${reply.text}`; }, (err: { code?: string }) => { turn.ended = err.code ?? "failed"; });
      await vi.waitFor(() => expect(box.sidOf(text)).toBeDefined());
      return { turn, sid: box.sidOf(text)!, stored: box.running.get(box.sidOf(text)!)!.stored };
    },
  };
}

const notes = async (key = ONE) => (await readTranscript(50, key)).filter((row) => row.role === "system").map((row) => row.variant);

beforeEach(() => {
  box.endsOnInterrupt = true;
  box.calls.length = 0;
  box.running.clear();
  resetLiveTurns();
  fs.rmSync(process.env.CLAWBOX_ROOT!, { recursive: true, force: true });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(process.env.CLAWBOX_ROOT!, { recursive: true, force: true });
});

describe("Stop on a Hermes box", () => {
  it("interrupts the turn inside Hermes, in that chat's session and in no other", async () => {
    const { adapter, send } = page();
    const other = await send("the weekly report", OTHER);
    const stopped = await send("four commands");

    await adapter.abortTurn();

    expect(box.interrupted()).toEqual([stopped.sid]);
    await vi.waitFor(() => expect(stopped.turn.ended).toBe("aborted"));
    // The other chat works on, and is answered.
    expect(other.turn.ended).toBe("");
    box.complete(other.sid, "complete", "The report.");
    await vi.waitFor(() => expect(other.turn.ended).toBe("said: The report."));
    expect(await notes(OTHER)).toEqual([]);
  });

  it("is reported as stopped only once Hermes ended the turn", async () => {
    box.endsOnInterrupt = false;
    const { adapter, send } = page();
    const { turn, sid } = await send("four commands");

    const stopping = adapter.abortTurn();
    await vi.waitFor(() => expect(box.interrupted()).toEqual([sid]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Taken, as `session.interrupt` answers at once, and not stopped yet.
    expect(turn.ended).toBe("");
    expect(await notes()).toEqual([]);

    box.complete(sid, "interrupted", "Operation interrupted.");
    await expect(stopping).resolves.toBeUndefined();
    await vi.waitFor(() => expect(turn.ended).toBe("aborted"));
    expect(await notes()).toEqual(["stopped"]);
  });

  it("is unconfirmed when Hermes does not end the turn in time; the turn goes on and can be stopped again", async () => {
    box.endsOnInterrupt = false;
    const { adapter, send } = page();
    const { turn, sid } = await send("four commands");

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stopping = adapter.abortTurn();
    await vi.waitFor(() => expect(box.interrupted()).toEqual([sid]));
    await vi.advanceTimersByTimeAsync(7_000);
    await expect(stopping).resolves.toBe("unconfirmed");
    vi.useRealTimers();
    expect(turn.ended).toBe("");
    expect(await notes()).toEqual([]);

    box.endsOnInterrupt = true;
    await expect(adapter.abortTurn()).resolves.toBeUndefined();
    expect(box.interrupted()).toEqual([sid, sid]);
    await vi.waitFor(() => expect(turn.ended).toBe("aborted"));
    expect(await notes()).toEqual(["stopped"]);
  });

  it("is unconfirmed when the connection to Hermes is lost before the turn ended", async () => {
    box.endsOnInterrupt = false;
    const { adapter, send } = page();
    const { sid } = await send("four commands");

    const stopping = adapter.abortTurn();
    await vi.waitFor(() => expect(box.interrupted()).toEqual([sid]));
    box.running.get(sid)!.socket.emit("close", 1006);
    await expect(stopping).resolves.toBe("unconfirmed");
    expect(await notes()).toEqual(["error"]);
  });

  it("keeps the session of a new chat whose first answer was stopped, also after a reload", async () => {
    const { adapter, send } = page();
    const first = await send("four commands");
    await adapter.abortTurn();
    await vi.waitFor(() => expect(first.turn.ended).toBe("aborted"));

    const second = await send("what did I ask you to do");
    expect(second.stored).toBe(first.stored);
    await adapter.abortTurn();
    await vi.waitFor(() => expect(second.turn.ended).toBe("aborted"));

    const reloaded = page();
    await reloaded.adapter.loadHistory();
    const third = await reloaded.send("and now");
    expect(third.stored).toBe(first.stored);
    expect(box.opened()).toEqual([
      ["session.create", undefined],
      ["session.resume", first.stored],
      ["session.resume", first.stored],
    ]);
    box.complete(third.sid, "complete", "Done.");
    await vi.waitFor(() => expect(third.turn.ended).toBe("said: Done."));
  });
});

describe("clearing a chat on a Hermes box", () => {
  it("interrupts the answer another window is reading, which then starts afresh there too", async () => {
    const { adapter, send } = page();
    const { turn, sid } = await send("four commands");

    await page().adapter.sendTurn({ text: "/new", attachments: [], idempotencyKey: "reset-1" });
    expect(box.interrupted()).toEqual([sid]);
    await vi.waitFor(() => expect(turn.ended).toBe("aborted"));

    const next = await send("something else");
    expect(box.opened()).toEqual([["session.create", undefined], ["session.create", undefined]]);
    await adapter.abortTurn();
    await vi.waitFor(() => expect(next.turn.ended).toBe("aborted"));
  });
});

describe("closing a chat on a Hermes box", () => {
  it("interrupts its running answer inside Hermes, and no other chat's", async () => {
    const { adapter, send } = page();
    const other = await send("the weekly report");
    const closed = await send("four commands", OTHER);

    await adapter.deleteSession(OTHER, { running: true });

    expect(box.interrupted()).toEqual([closed.sid]);
    expect(box.running.has(closed.sid)).toBe(false);
    expect(await readTranscript(50, OTHER)).toEqual([]);
    expect(other.turn.ended).toBe("");
    box.complete(other.sid, "complete", "The report.");
    await vi.waitFor(() => expect(other.turn.ended).toBe("said: The report."));
  });

  it("does not bring the closed chat back when Hermes ends its turn late", async () => {
    box.endsOnInterrupt = false;
    const { adapter, send } = page();
    const { sid } = await send("four commands", OTHER);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const closing = adapter.deleteSession(OTHER, { running: true });
    await vi.waitFor(() => expect(box.interrupted()).toEqual([sid]));
    await vi.advanceTimersByTimeAsync(7_000);
    // Asked again when its words are deleted.
    await vi.waitFor(() => expect(box.interrupted()).toEqual([sid, sid]));
    await vi.advanceTimersByTimeAsync(7_000);
    await closing;
    vi.useRealTimers();

    box.complete(sid, "complete", "All four files are written.");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await readTranscript(50, OTHER)).toEqual([]);
  });
});
