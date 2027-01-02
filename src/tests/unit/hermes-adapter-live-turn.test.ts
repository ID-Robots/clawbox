import { describe, expect, it, vi } from "vitest";

import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { capabilitiesFor, UNKNOWN_FACTS } from "@/lib/harness/capabilities";
import { HarnessError, type TurnEvent } from "@/lib/harness/transport";

/**
 * The Hermes adapter's half of "a reload does not stop the answer" (TASK-2117).
 *
 * A Hermes turn now belongs to the box rather than to the request that sent
 * it, which moves three things onto this adapter:
 *
 *  - FOLLOWING a turn it did not send: the reloaded page asks the route for the
 *    turn still running (`attachLiveTurn`) and must end up with exactly what the
 *    page that sent it would have had;
 *  - STOPPING on the box: aborting its own fetch no longer stops anything
 *    there, so Stop — and closing a tab with a turn running — must say so;
 *  - NOT stopping on the box when the page merely goes away (`disconnect`).
 */

const CAPS = capabilitiesFor("hermes", { ...UNKNOWN_FACTS, hasClawaiToken: true, hermesStreamsTurns: true });
const SESSION = "20260823_193014_6f5942";

function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function sse(pieces: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/event-stream" : null) },
    body: {
      getReader() {
        return {
          async read() {
            if (i >= pieces.length) return { done: true, value: undefined };
            return { done: false, value: encoder.encode(pieces[i++]) };
          },
        };
      },
    },
  } as unknown as Response;
}

function json(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    body: null,
    json: async () => payload,
  } as unknown as Response;
}

/** A response that never comes, until the caller's signal gives up on it. */
function held(init?: RequestInit): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    });
  });
}

type Call = { url: string; method: string; body?: Record<string, unknown>; accept?: string };

/** A box whose turn runs until it is told to stop, and is answered then, with `end`. */
function runsUntilStopped(end: () => Response = () => json({ sessionId: SESSION }, 499)) {
  let stop = () => {};
  const stopped = new Promise<Response>((resolve) => { stop = () => resolve(end()); });
  return (call: Call) => {
    if (!isStop(call)) return stopped;
    stop();
    return json({ stopped: 1 });
  };
}

function makeAdapter(route: (call: Call, init?: RequestInit) => Response | Promise<Response>, role: { agent?: string; install?: number; readInstall?: () => Promise<number | undefined> } = {}) {
  const calls: Call[] = [];
  const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as Record<string, unknown> } : {}),
      ...((init?.headers as Record<string, string> | undefined)?.Accept
        ? { accept: (init?.headers as Record<string, string>).Accept }
        : {}),
    };
    calls.push(call);
    return route(call, init);
  });
  let sessionKey = "desktop";
  const adapter = new HermesAdapter(
    CAPS,
    () => ({ devicePairing: { provider: "clawai", model: "deepseek-v4-flash" }, modelsReady: true, sessionKey, ...role }),
    fetchImpl as unknown as typeof fetch,
  );
  return { adapter, calls, setKey: (key: string) => { sessionKey = key; } };
}

const isAttach = (c: Call) => c.method === "GET" && c.url.startsWith("/setup-api/hermes/chat?");
const isStop = (c: Call) => c.method === "DELETE" && c.url.startsWith("/setup-api/hermes/chat?");

describe("following a turn the box is still running", () => {
  it("replays what was said, streams the rest, and resolves with the settled turn", async () => {
    const { adapter, calls } = makeAdapter((call) => {
      if (isAttach(call)) {
        return sse([
          frame("delta", { text: "The first half, " }),
          frame("tool", { name: "web_search", phase: "start", id: "t1" }),
          frame("delta", { text: "and the rest." }),
          frame("done", { text: "The first half, and the rest.", harness: "hermes", sessionId: SESSION, model: "deepseek-v4-flash" }),
        ]);
      }
      return json({ text: "next answer", sessionId: SESSION });
    });
    const events: TurnEvent[] = [];
    const result = await adapter.attachLiveTurn((event) => events.push(event));

    const attach = calls.find(isAttach)!;
    expect(attach.url).toBe("/setup-api/hermes/chat?sessionKey=desktop");
    expect(attach.accept).toBe("text/event-stream");
    expect(events.filter((e) => e.kind === "delta").map((e) => (e as { text: string }).text)).toEqual([
      "The first half, ",
      "The first half, and the rest.",
    ]);
    expect(events.some((e) => e.kind === "tool")).toBe(true);
    expect(result).toMatchObject({ text: "The first half, and the rest.", model: "deepseek-v4-flash" });

    // The followed turn's session is the conversation's: the next message
    // resumes it rather than starting a stranger.
    await adapter.sendTurn({ text: "and then?", attachments: [], idempotencyKey: "next-1" });
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ sessionId: SESSION });
  });

  it("resolves null when nothing is running", async () => {
    const { adapter } = makeAdapter(() => ({ ok: true, status: 204, headers: { get: () => null }, body: null } as unknown as Response));
    await expect(adapter.attachLiveTurn()).resolves.toBeNull();
  });

  it("resolves null rather than failing when the route will not say", async () => {
    const { adapter } = makeAdapter(() => json({ error: "nope" }, 500));
    await expect(adapter.attachLiveTurn()).resolves.toBeNull();
  });

  it("ends as a Stop, not as a cut-off reply, when the box says the turn was stopped", async () => {
    const { adapter } = makeAdapter(() => sse([frame("delta", { text: "Once upon " }), frame("stopped", {})]));
    const err = await adapter.attachLiveTurn().catch((e) => e);
    expect(err).toBeInstanceOf(HarnessError);
    expect((err as HarnessError).code).toBe("aborted");
  });

  it("is what Stop reaches while it is followed: the read ends, and the box is told", async () => {
    const { adapter, calls } = makeAdapter(runsUntilStopped(() => sse([frame("stopped", { sessionId: SESSION })])));
    const following = adapter.attachLiveTurn().catch((e) => e);
    await vi.waitFor(() => expect(calls.some(isAttach)).toBe(true));
    await adapter.abortTurn();
    expect(((await following) as HarnessError).code).toBe("aborted");
    expect(calls.filter(isStop).map((c) => c.url)).toEqual(["/setup-api/hermes/chat?sessionKey=desktop"]);
  });
});

describe("loading the history", () => {
  it("says when the box is still answering the conversation", async () => {
    const { adapter } = makeAdapter(() => json({ messages: [{ role: "user", text: "Write me a story", timestamp: 1 }], liveTurn: true }));
    expect((await adapter.loadHistory()).liveTurn).toBe(true);
  });

  it("says nothing of the kind when it is not", async () => {
    const { adapter } = makeAdapter(() => json({ messages: [] }));
    expect((await adapter.loadHistory()).liveTurn).toBeUndefined();
  });
});

describe("a turn whose answer the page speaks itself", () => {
  it("says so to the box, and no other turn does", async () => {
    const { adapter, calls } = makeAdapter(() => json({ text: "ok", sessionId: SESSION }));
    await adapter.sendTurn({ text: "typed", attachments: [], idempotencyKey: "turn-1" });
    await adapter.sendTurn({ text: "said in a call", attachments: [], idempotencyKey: "turn-2", callerSpeaks: true, rangAbout: "The backup has failed.", sharesScreen: true });
    const [typed, said] = calls.filter((c) => c.method === "POST").map((c) => c.body);
    for (const key of ["callerSpeaks", "sharesScreen"]) expect(typed).not.toHaveProperty(key);
    expect(said).toMatchObject({ callerSpeaks: true, rangAbout: "The backup has failed.", sharesScreen: true });
  });
});

describe("stopping a turn", () => {
  it("sends the turn's id with it, and names it in the Stop", async () => {
    const { adapter, calls } = makeAdapter(runsUntilStopped());
    const turn = adapter.sendTurn({ text: "Write me a story", attachments: [], idempotencyKey: "turn-abc_1" }).catch((e) => e);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ turnId: "turn-abc_1" });

    await adapter.abortTurn();
    expect(((await turn) as HarnessError).code).toBe("aborted");
    expect(calls.filter(isStop).map((c) => c.url)).toEqual([
      "/setup-api/hermes/chat?sessionKey=desktop&turnId=turn-abc_1",
    ]);
  });

  it("says that the box could not confirm a Stop, also one delivered late for a turn it names (TASK-4293)", async () => {
    const { adapter } = makeAdapter(() => json({ stopped: 1, unconfirmed: 1 }));
    await expect(adapter.abortTurn({ sessionKey: "desktop", turnId: "turn-abc_1" })).resolves.toBe("unconfirmed");
  });

  it("never sends an id the route would refuse", async () => {
    const { adapter, calls } = makeAdapter(() => json({ text: "ok", sessionId: SESSION }));
    await adapter.sendTurn({ text: "hi", attachments: [], idempotencyKey: "../../etc/passwd" });
    expect(calls.find((c) => c.method === "POST")?.body).not.toHaveProperty("turnId");
  });

  it("an agent role's tab names its agent and the install it was opened on, in its turns and in its Stop (TASK-3711)", async () => {
    const { adapter, calls, setKey } = makeAdapter(runsUntilStopped(), { agent: "clawbox-role-research", install: 1700000000000 });
    setKey("desktop-abc123def456");
    const turn = adapter.sendTurn({ text: "Write me a story", attachments: [], idempotencyKey: "turn-r1" }).catch((e) => e);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    expect(calls.find((c) => c.method === "POST")?.body).toMatchObject({ agent: "clawbox-role-research", install: 1700000000000 });
    await adapter.abortTurn();
    await turn;
    expect(calls.filter(isStop).map((c) => c.url)).toEqual([
      "/setup-api/hermes/chat?sessionKey=desktop-abc123def456&turnId=turn-r1&agent=clawbox-role-research&install=1700000000000",
    ]);
  });

  it("a role tab that was never told its install names none, and the box refuses the Stop rather than guessing", async () => {
    const { adapter, calls, setKey } = makeAdapter(() => json({ stopped: 0 }), { agent: "clawbox-role-research" });
    setKey("desktop-abc123def456");
    await adapter.abortTurn();
    await vi.waitFor(() => expect(calls.some(isStop)).toBe(true));
    expect(calls.filter(isStop).map((c) => c.url)).toEqual(["/setup-api/hermes/chat?sessionKey=desktop-abc123def456&agent=clawbox-role-research"]);
  });

  it("a Stop pressed before the roles listing came back reads it first, and names the install it finds", async () => {
    let read = 0;
    const { adapter, calls, setKey } = makeAdapter(() => json({ stopped: 0 }), {
      agent: "clawbox-role-research",
      readInstall: async () => { read += 1; return 1766; },
    });
    setKey("desktop-abc123def456");
    await adapter.abortTurn();
    await vi.waitFor(() => expect(calls.some(isStop)).toBe(true));
    expect(read).toBe(1);
    expect(calls.filter(isStop).map((c) => c.url)).toEqual(["/setup-api/hermes/chat?sessionKey=desktop-abc123def456&agent=clawbox-role-research&install=1766"]);
  });

  it("a Stop whose install is read late names its own turn alone, so a newer one of the tab goes on", async () => {
    let answer = (_install: number) => {};
    const { adapter, calls, setKey } = makeAdapter(runsUntilStopped(), {
      agent: "clawbox-role-research",
      readInstall: () => new Promise<number>((resolve) => { answer = resolve; }),
    });
    setKey("desktop-abc123def456");
    const turn = adapter.sendTurn({ text: "Write me a story", attachments: [], idempotencyKey: "turn-r1" }).catch((e) => e);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    const stopping = adapter.abortTurn();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.some(isStop)).toBe(false);
    answer(1766);
    await stopping;
    await turn;
    expect(calls.filter(isStop).map((c) => c.url)).toEqual(["/setup-api/hermes/chat?sessionKey=desktop-abc123def456&turnId=turn-r1&agent=clawbox-role-research&install=1766&only=1"]);
  });

  it("a typed reset sent before the roles listing came back reads it first; a known install is kept, and an ordinary turn reads nothing", async () => {
    const readInstall = vi.fn(async () => 1766);
    const posted = async (text: string, install?: number) => {
      const { adapter, calls } = makeAdapter(() => json({ text: "ok", sessionId: SESSION }), { agent: "clawbox-role-research", readInstall, ...(install === undefined ? {} : { install }) });
      await adapter.sendTurn({ text, attachments: [], idempotencyKey: "turn-r2" });
      return calls.find((c) => c.method === "POST")!.body;
    };
    expect(await posted("/new")).toMatchObject({ message: "/new", install: 1766 });
    expect(readInstall).toHaveBeenCalledTimes(1);
    expect(await posted("/reset", 5)).toMatchObject({ install: 5 });
    expect(await posted("hello")).not.toHaveProperty("install");
    expect(readInstall).toHaveBeenCalledTimes(1);
  });

  it("closing another tab's session names no agent: the key is not the one this page's role tab holds", async () => {
    const { adapter, calls, setKey } = makeAdapter(() => json({ ok: true, stopped: 0 }), { agent: "clawbox-role-research", install: 5 });
    setKey("desktop-abc123def456");
    await adapter.deleteSession("desktop-other0000000", { running: false });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)[0]).toBe("/setup-api/hermes/chat?sessionKey=desktop-other0000000");
  });

  // The tab is closed AFTER another one is on screen: the context names that one.
  const ROLE_TAB = { running: false, agent: "clawbox-role-research", install: 1700000000000 };
  const CLOSE_STOP = "/setup-api/hermes/chat?sessionKey=desktop-abc123def456&agent=clawbox-role-research&install=1700000000000";
  const CLOSE_CLEAR = "/setup-api/chat/history?sessionKey=desktop-abc123def456&agent=clawbox-role-research&install=1700000000000";

  it.each([
    ["the role's current install", () => json({ stopped: 1 })],
    ["a role that was uninstalled", () => json({ code: "role_not_installed" }, 404)],
    ["a role that was installed again", () => json({ error: "installed again", code: "role_changed" }, 409)],
    ["a role that was installed again, its own turn stopped", () => json({ stopped: 1, roleChanged: true })],
    ["a role that was installed again, an answer that cannot be read", () => ({ ok: false, status: 409, json: async () => { throw new Error("no body"); } }) as unknown as Response],
  ])("closing the tab of %s names the tab's own agent and install in the Stop and in the transcript DELETE: the box decides each", async (_of, stopAnswer) => {
    const { adapter, calls } = makeAdapter((call) => (isStop(call) ? stopAnswer() : json({ ok: true })), { agent: "clawbox-role-other", install: 9 });
    await adapter.deleteSession("desktop-abc123def456", ROLE_TAB);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`DELETE ${CLOSE_STOP}`, `DELETE ${CLOSE_CLEAR}`]);
  });

  it("a reset of a role tab names them in both too, the install read once", async () => {
    const readInstall = vi.fn(async () => 1766);
    const { adapter, calls, setKey } = makeAdapter(() => json({ ok: true, stopped: 0 }), { agent: "clawbox-role-research", readInstall });
    setKey("desktop-abc123def456");
    await adapter.resetSession();
    expect(calls.map((c) => c.url)).toEqual([
      "/setup-api/hermes/chat?sessionKey=desktop-abc123def456&agent=clawbox-role-research&install=1766",
      "/setup-api/chat/history?sessionKey=desktop-abc123def456&agent=clawbox-role-research&install=1766",
    ]);
    expect(readInstall).toHaveBeenCalledTimes(1);
  });

  it("a reset the box refuses because the role was installed again rejects and keeps the session; any other failure, and a close, do not", async () => {
    let answer = { status: 409, body: { code: "role_changed", error: "This agent role was installed again." } as object };
    const reply = () => ({ ok: false, status: answer.status, headers: { get: () => "application/json" }, body: null, json: async () => answer.body }) as unknown as Response;
    const { adapter, setKey } = makeAdapter((call) => {
      if (call.method === "DELETE") return call.url.startsWith("/setup-api/chat/history") ? reply() : json({ ok: true, stopped: 0 });
      return json({ reply: "hi", sessionId: "s1", model: "m" });
    }, { agent: "clawbox-role-research", install: 1766 });
    setKey("desktop-abc123def456");
    await adapter.sendTurn({ text: "Hello", attachments: [], idempotencyKey: "turn-9" });
    const before = adapter.conversationModel("desktop-abc123def456");
    expect(before).toMatchObject({ model: "m" });
    await expect(adapter.resetSession()).rejects.toThrow("installed again");
    expect(adapter.conversationModel("desktop-abc123def456")).toEqual(before);
    await expect(adapter.deleteSession("desktop-abc123def456", { running: false, agent: "clawbox-role-research", install: 1766 })).resolves.toBeUndefined();
    await adapter.sendTurn({ text: "Hello", attachments: [], idempotencyKey: "turn-10" });
    answer = { status: 500, body: { error: "no" } };
    await expect(adapter.resetSession()).resolves.toBeUndefined();
    expect(adapter.conversationModel("desktop-abc123def456")).toBeNull();
  });

  it("stops on the box before the transcript of a closed tab is deleted", async () => {
    const { adapter, calls, setKey } = makeAdapter((call, init) => {
      if (isStop(call) || call.method === "DELETE") return json({ ok: true, stopped: 1 });
      return held(init);
    });
    setKey("desktop-abc123def456");
    const turn = adapter.sendTurn({ text: "Write me a story", attachments: [], idempotencyKey: "turn-2" }).catch((e) => e);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    await adapter.deleteSession("desktop-abc123def456", { running: true });
    await turn;
    const deletes = calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    expect(deletes).toEqual([
      "/setup-api/hermes/chat?sessionKey=desktop-abc123def456&turnId=turn-2",
      "/setup-api/chat/history?sessionKey=desktop-abc123def456",
    ]);
  });

  it("stops on the box before closing a tab even when this page was not following its turn", async () => {
    // A turn left running across a reload in a tab nobody re-opened: this page
    // has no request for it, and its answer must not land on a deleted transcript.
    const { adapter, calls } = makeAdapter(() => json({ ok: true, stopped: 1 }));
    await adapter.deleteSession("desktop-abc123def456", { running: false });
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "/setup-api/hermes/chat?sessionKey=desktop-abc123def456",
      "/setup-api/chat/history?sessionKey=desktop-abc123def456",
    ]);
  });

  it("stops on the box before a new chat clears the transcript", async () => {
    const { adapter, calls } = makeAdapter(() => json({ ok: true, stopped: 0 }));
    await adapter.resetSession();
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([
      "/setup-api/hermes/chat?sessionKey=desktop",
      "/setup-api/chat/history?sessionKey=desktop",
    ]);
  });

  it("ends as a Stop when another window stopped the turn this page is waiting on", async () => {
    // A JSON-answered turn (a picture rides the CLI) the box stopped on
    // another window's word answers 499 — a Stop, not "Hermes chat failed".
    const { adapter } = makeAdapter(() => ({ ok: false, status: 499, headers: { get: () => null }, body: null, json: async () => { throw new Error("no body"); } } as unknown as Response));
    const err = await adapter.sendTurn({ text: "what is this?", attachments: [], idempotencyKey: "turn-4" }).catch((e) => e);
    expect((err as HarnessError).code).toBe("aborted");
  });

  it("does not stop anything on the box when the page merely goes away", async () => {
    // A reload unmounts the page. That must not be what ends an answer.
    const { adapter, calls } = makeAdapter((_call, init) => held(init));
    const turn = adapter.sendTurn({ text: "Write me a story", attachments: [], idempotencyKey: "turn-3" }).catch((e) => e);
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST")).toBe(true));
    adapter.disconnect();
    await turn;
    expect(calls.some(isStop)).toBe(false);
  });
});
