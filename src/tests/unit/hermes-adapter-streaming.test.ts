import { describe, expect, it, vi } from "vitest";

import { HermesAdapter } from "@/lib/harness/hermes-adapter";
import { capabilitiesFor, UNKNOWN_FACTS } from "@/lib/harness/capabilities";
import { HarnessError, type TurnEvent } from "@/lib/harness/transport";
import { isConnectionDrop } from "@/lib/chat-reconnect";

/**
 * The Hermes adapter reading a STREAMED turn.
 *
 * What is actually at stake here is not "does text arrive early" — it is the
 * two ways a streaming client silently corrupts a conversation:
 *
 *  - getting the delta contract backwards, which either doubles the reply or
 *    shows only its last few characters;
 *  - painting the model's monologue into the bubble, which is the exact bug the
 *    non-streaming path already had to be fixed for and which a new transport
 *    is free to reintroduce.
 *
 * Both are pinned below, along with the third thing a stream can do that a
 * request/response cannot: end in the middle.
 */

const FACTS = {
  ...UNKNOWN_FACTS,
  hasClawaiToken: true,
  hermesStreamsTurns: true,
};
const STREAMING_CAPS = capabilitiesFor("hermes", FACTS);
const BLOCKING_CAPS = capabilitiesFor("hermes", { ...FACTS, hermesStreamsTurns: false });

/** One SSE frame, framed the way the route frames it. */
function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/**
 * A Response whose body yields the given pieces in order.
 *
 * The pieces are handed over as written, so a test can deliberately split a
 * frame across two reads — which is what a real socket does constantly and the
 * single most likely thing for a hand-rolled parser to get wrong.
 */
function sseResponse(pieces: string[], init?: { ok?: boolean; status?: number }): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = {
    getReader() {
      return {
        async read() {
          if (i >= pieces.length) return { done: true, value: undefined };
          return { done: false, value: encoder.encode(pieces[i++]) };
        },
      };
    },
  };
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "text/event-stream" : null) },
    body,
    json: async () => {
      throw new Error("a streamed response must not be read as JSON");
    },
  } as unknown as Response;
}

/** A Response that is the ordinary one-shot JSON body. */
function jsonResponse(payload: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    headers: { get: (name: string) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
    body: null,
    json: async () => payload,
  } as unknown as Response;
}

function makeAdapter(response: Response, caps = STREAMING_CAPS) {
  const requests: Array<{ headers: Record<string, string>; body: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn(async (_url: unknown, init?: RequestInit) => {
    requests.push({
      headers: (init?.headers || {}) as Record<string, string>,
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return response;
  });
  const adapter = new HermesAdapter(
    caps,
    () => ({ devicePairing: { provider: "clawai", model: "deepseek-v4-flash" }, modelsReady: true, sessionKey: "desktop" }),
    fetchImpl as unknown as typeof fetch,
  );
  return { adapter, requests };
}

const turn = { text: "Hey", attachments: [], idempotencyKey: "k1" };

describe("a Hermes turn that streams", () => {
  it("reports the answer SO FAR, never the fragment that just arrived", async () => {
    // The contract in transport.ts is cumulative. The wire is not — the
    // dashboard socket emits fragments — so the accumulation has to happen
    // here, and this is the assertion that says so. Passing fragments through
    // raw would leave the bubble showing "there" instead of the whole reply.
    const { adapter } = makeAdapter(
      sseResponse([
        frame("delta", { text: "Hello" }),
        frame("delta", { text: " there" }),
        frame("delta", { text: "!" }),
        frame("done", { text: "Hello there!", harness: "hermes", sessionId: "20260823_190319_3e9e35" }),
      ]),
    );
    const seen: string[] = [];
    const result = await adapter.sendTurn(turn, (e: TurnEvent) => {
      if (e.kind === "delta") seen.push(e.text);
    });
    expect(seen).toEqual(["Hello", "Hello there", "Hello there!"]);
    expect(result.text).toBe("Hello there!");
  });

  it("survives a frame split across two reads", async () => {
    // A socket boundary lands mid-frame constantly. A parser that assumed one
    // read is one frame would drop this delta entirely and still resolve with a
    // plausible-looking final, which is the worst shape of wrong.
    const whole = frame("delta", { text: "streamed" }) + frame("done", { text: "streamed", harness: "hermes" });
    const cut = Math.floor(whole.length / 3);
    const { adapter } = makeAdapter(sseResponse([whole.slice(0, cut), whole.slice(cut)]));
    const seen: string[] = [];
    const result = await adapter.sendTurn(turn, (e) => {
      if (e.kind === "delta") seen.push(e.text);
    });
    expect(seen).toEqual(["streamed"]);
    expect(result.text).toBe("streamed");
  });

  it("never lets the monologue reach the bubble, mid-stream or at the end", async () => {
    // The route sends thinking on no channel at all — the transport separates
    // it upstream — so the only place it can appear is the finished turn's own
    // `reasoning` field, beside the answer and never inside it.
    const { adapter } = makeAdapter(
      sseResponse([
        frame("delta", { text: "The answer is 4." }),
        frame("done", {
          text: "The answer is 4.",
          harness: "hermes",
          reasoning: "Let me add two and two. That is four.",
        }),
      ]),
    );
    const seen: string[] = [];
    const result = await adapter.sendTurn(turn, (e) => {
      if (e.kind === "delta") seen.push(e.text);
    });
    for (const painted of seen) expect(painted).not.toContain("Let me add two and two");
    expect(result.text).toBe("The answer is 4.");
    expect(result.reasoning).toBe("Let me add two and two. That is four.");
  });

  it("keeps the tool steps the stream itself could not carry", async () => {
    // Only the agent's own record has these, and only after the turn ends. A
    // streamed turn that dropped them would quietly lose the steps sidebar that
    // the blocking path shows.
    const { adapter } = makeAdapter(
      sseResponse([
        frame("delta", { text: "done" }),
        frame("done", {
          text: "done",
          harness: "hermes",
          toolCalls: [{ name: "terminal", detail: "uname -r", status: "ok" }],
          sessionId: "20260823_190334_956175",
        }),
      ]),
    );
    const result = await adapter.sendTurn(turn, () => {});
    expect(result.toolCalls).toEqual([{ name: "terminal", detail: "uname -r", status: "ok" }]);
    // And the session id threads exactly as it does on the blocking path.
    expect(adapter.threadedSessionId).toBe("20260823_190334_956175");
  });

  it("treats a stream that stops before it finished as a failure", async () => {
    // Resolving with the partial text would record a truncated reply as though
    // the agent had finished speaking — an answer the customer cannot tell from
    // a complete one.
    const { adapter } = makeAdapter(sseResponse([frame("delta", { text: "half a sen" })]));
    await expect(adapter.sendTurn(turn, () => {})).rejects.toBeInstanceOf(HarnessError);
    // Nothing was threaded: no turn completed.
    expect(adapter.threadedSessionId).toBe("");
  });

  it("raises what the stream reported rather than a generic failure", async () => {
    const { adapter } = makeAdapter(
      sseResponse([frame("delta", { text: "…" }), frame("error", { error: "the provider is rate limiting" })]),
    );
    await expect(adapter.sendTurn(turn, () => {})).rejects.toThrow("the provider is rate limiting");
  });

  it("asks to be streamed to whenever the caller is listening", async () => {
    // Asking with no listener would hold the whole turn open for events nobody
    // reads, so that half stays.
    const streamable = makeAdapter(sseResponse([frame("done", { text: "ok", harness: "hermes" })]));
    await streamable.adapter.sendTurn(turn, () => {});
    expect(streamable.requests[0].headers.Accept).toBe("text/event-stream");

    const noListener = makeAdapter(jsonResponse({ text: "ok", harness: "hermes" }));
    await noListener.adapter.sendTurn(turn);
    expect(noListener.requests[0].headers.Accept).toBeUndefined();
  });

  it("still asks when the page's probe said the box cannot stream (TASK-2152)", async () => {
    // The probe is read on page load and kept. One that landed while the
    // dashboard was restarting after an update said "no" for the rest of the
    // page's life, and every text turn of an ongoing chat then went to the
    // CLI fallback, which cannot continue it. Asking costs nothing: a box that
    // really cannot stream answers JSON, and that is read below.
    const staleNo = makeAdapter(jsonResponse({ text: "ok", harness: "hermes" }), BLOCKING_CAPS);
    const result = await staleNo.adapter.sendTurn(turn, () => {});
    expect(staleNo.requests[0].headers.Accept).toBe("text/event-stream");
    expect(result.text).toBe("ok");
  });

  it("reads a STREAMED answer even when the caller passed no listener", async () => {
    // The mirror of the case above, and the one nothing covered: the adapter
    // only ASKS for a stream when someone is listening, but the route is free
    // to answer with one anyway — a proxy that upgrades the response, or a
    // version skew between the two halves of an upgrade. With no `onEvent` to
    // call, the body still has to be drained into a reply; the alternative is a
    // turn that ran, cost the box a full agent invocation, and rendered blank.
    const { adapter } = makeAdapter(
      sseResponse([frame("done", { text: "streamed anyway", harness: "hermes" })]),
    );
    const result = await adapter.sendTurn(turn);
    expect(result.text).toBe("streamed anyway");
  });

  it("reads a JSON answer to a streaming request, because the route may fall back", async () => {
    // The route tries the dashboard and spawns the CLI when it cannot reach it,
    // so a turn that ASKED for a stream can still be answered with one body.
    // The content type decides, not the request — anything else would make a
    // perfectly good answer unreadable exactly when the fast path is down.
    const { adapter } = makeAdapter(
      jsonResponse({ text: "spawned instead", harness: "hermes", sessionId: "20260823_190508_ce85d3" }),
    );
    const seen: TurnEvent[] = [];
    const result = await adapter.sendTurn(turn, (e) => seen.push(e));
    expect(result.text).toBe("spawned instead");
    expect(seen).toEqual([]);
    expect(adapter.threadedSessionId).toBe("20260823_190508_ce85d3");
  });
});

describe("a Hermes turn that reports what it is doing", () => {
  it("surfaces the tool steps as they arrive, in order, and still settles on done", async () => {
    // The four minutes of nothing this exists to end: a `terminal` call on the
    // live box ran 240.3s with `tool.start` at t+3.7s and `tool.complete` at
    // t+244.0s. These are the only frames in that window, so a client that
    // dropped them would show the same blank bubble as before while the box
    // was plainly working.
    const { adapter } = makeAdapter(
      sseResponse([
        frame("status", { text: "(⌐■_■) computing..." }),
        frame("tool", { kind: "tool", phase: "start", id: "call_7", name: "terminal", detail: "uname -r" }),
        frame("tool", {
          kind: "tool",
          phase: "result",
          id: "call_7",
          name: "terminal",
          detail: "5.15.185-tegra",
          status: "ok",
        }),
        frame("delta", { text: "The kernel is 5.15.185-tegra." }),
        frame("done", {
          text: "The kernel is 5.15.185-tegra.",
          harness: "hermes",
          sessionId: "20260823_190319_3e9e35",
        }),
      ]),
    );
    const seen: TurnEvent[] = [];
    const result = await adapter.sendTurn(turn, (e) => seen.push(e));
    expect(seen).toEqual([
      { kind: "status", text: "(⌐■_■) computing..." },
      { kind: "tool", phase: "start", id: "call_7", name: "terminal", detail: "uname -r" },
      { kind: "tool", phase: "result", id: "call_7", name: "terminal", detail: "5.15.185-tegra", status: "ok" },
      { kind: "delta", text: "The kernel is 5.15.185-tegra." },
    ]);
    // Progress is not record: the answer, and the thread, still come from the
    // settled turn.
    expect(result.text).toBe("The kernel is 5.15.185-tegra.");
    expect(adapter.threadedSessionId).toBe("20260823_190319_3e9e35");
  });

  it("draws nothing for a tool frame that names no tool", async () => {
    // A pill with no name tells the customer less than no pill at all, and it
    // would sit there unclosable — nothing can match a `result` to it. The
    // authoritative list still arrives on `done`, so dropping the frame costs
    // the turn nothing.
    const { adapter } = makeAdapter(
      sseResponse([
        frame("tool", { kind: "tool", phase: "start", id: "call_7", detail: "no name here" }),
        frame("done", { text: "ok", harness: "hermes" }),
      ]),
    );
    const seen: TurnEvent[] = [];
    const result = await adapter.sendTurn(turn, (e) => seen.push(e));
    expect(seen).toEqual([]);
    expect(result.text).toBe("ok");
  });

  it("ignores an event name it does not know rather than failing the turn", async () => {
    // The two halves of an upgrade do not land at the same instant, and a
    // newer route may name a frame this client has never heard of. A turn the
    // box has already paid for must not be lost to that.
    const { adapter } = makeAdapter(
      sseResponse([
        frame("heartbeat", { at: 1_756_000_000 }),
        frame("delta", { text: "still here" }),
        frame("done", { text: "still here", harness: "hermes" }),
      ]),
    );
    const seen: TurnEvent[] = [];
    const result = await adapter.sendTurn(turn, (e) => seen.push(e));
    expect(seen).toEqual([{ kind: "delta", text: "still here" }]);
    expect(result.text).toBe("still here");
  });
});

describe("a Hermes stream the box ends because the session did (TASK-2131)", () => {
  /** The box's own 401 for a session it no longer accepts. */
  const gate401 = () => new Response(JSON.stringify({ error: "Authentication required" }), {
    status: 401,
    headers: { "x-clawbox-session": "expired", "cache-control": "no-store" },
  });

  function adapterWith(probe: () => Response) {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: unknown) => {
      urls.push(String(url));
      if (String(url) === "/setup-api/users/me") return probe();
      // What the route sends a listener whose session ran out mid-answer: the
      // first half, then the end of the stream, with no `done`.
      return sseResponse([frame("delta", { text: "The first half" })]);
    });
    const adapter = new HermesAdapter(
      STREAMING_CAPS,
      () => ({ devicePairing: { provider: "clawai", model: "deepseek-v4-flash" }, modelsReady: true, sessionKey: "desktop" }),
      fetchImpl as unknown as typeof fetch,
    );
    return { adapter, urls };
  }

  it("asks the box whether the session still holds before calling the reply cut off", async () => {
    const { adapter, urls } = adapterWith(gate401);
    const err = await adapter.sendTurn({ text: "Hey", attachments: [], idempotencyKey: "k-expired" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HarnessError);
    expect((err as HarnessError).message).toBe("The reply was cut off before it finished.");
    expect(urls).toEqual(["/setup-api/hermes/chat", "/setup-api/users/me"]);
  });

  it("asks the same for a re-attached page's stream, and waits for the box while the session holds", async () => {
    const { adapter, urls } = adapterWith(() => new Response(null, { status: 204 }));
    const seen: string[] = [];
    adapter.onStatus((status) => seen.push(status));
    // Cut off from it again: not a failed reply, and nothing to say about one —
    // the read after the reconnect finds it, or its answer (TASK-3965).
    expect(await adapter.attachLiveTurn()).toBeNull();
    expect(urls.at(-1)).toBe("/setup-api/users/me");
    expect(seen).toEqual(["connecting"]);
    adapter.disconnect();
  });

  it("never asks about a stream that ended with its answer", async () => {
    const urls: string[] = [];
    const fetchImpl = vi.fn(async (url: unknown) => {
      urls.push(String(url));
      return sseResponse([frame("done", { text: "ok", harness: "hermes" })]);
    });
    const adapter = new HermesAdapter(
      STREAMING_CAPS,
      () => ({ devicePairing: { provider: "clawai", model: "deepseek-v4-flash" }, modelsReady: true, sessionKey: "desktop" }),
      fetchImpl as unknown as typeof fetch,
    );
    await adapter.sendTurn({ text: "Hey", attachments: [], idempotencyKey: "k-done" });
    expect(urls).not.toContain("/setup-api/users/me");
  });
});

describe("a box that stops answering (TASK-3965)", () => {
  const message = { text: "Hey", attachments: [], idempotencyKey: "k-1", sessionKey: "desktop-aaaaaaaaaaaa" };

  /** `post` answers the message; the probe answers while `up`. */
  function awayBox(post: () => Response) {
    const box = { up: false, bodies: [] as Array<Record<string, unknown>> };
    const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
      if (String(url) === "/setup-api/users/me") {
        if (!box.up) throw new TypeError("Failed to fetch");
        return new Response("{}");
      }
      box.bodies.push(JSON.parse(String(init?.body)));
      return post();
    });
    const adapter = new HermesAdapter(
      STREAMING_CAPS,
      (sessionKey) => ({ devicePairing: { provider: "clawai", model: "deepseek-v4-flash" }, modelsReady: true, sessionKey: sessionKey ?? "desktop" }),
      fetchImpl as unknown as typeof fetch,
    );
    const statuses: string[] = [];
    adapter.onStatus((status) => statuses.push(status));
    return { box, adapter, statuses };
  }

  it.each([
    ["no answer at all", () => { throw new TypeError("Failed to fetch"); }],
    ["the tunnel's own error page", () => new Response("<html>502</html>", { status: 502, headers: { "content-type": "text/html" } })],
    ["a JSON answer cut in the middle", () => new Response(new ReadableStream({ start: (c) => c.error(new TypeError("network error")) }), { headers: { "content-type": "application/json" } })],
    ["an answer cut in the middle", () => sseResponse([frame("delta", { text: "The first half" })])],
  ])("holds the message for %s, and says so until the box answers again", async (_what, post) => {
    vi.useFakeTimers();
    try {
      const { box, adapter, statuses } = awayBox(post as () => Response);
      const err = await adapter.sendTurn(message).catch((e: unknown) => e);
      expect(isConnectionDrop(err)).toBe(true);
      expect(statuses).toEqual(["connecting"]);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(statuses).toEqual(["connecting"]);
      box.up = true;
      await vi.advanceTimersByTimeAsync(20_000);
      expect(statuses).toEqual(["connecting", "connected"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks at once when the network returns while a question is still open, and keeps one wait after it", async () => {
    vi.useFakeTimers();
    const page = new EventTarget();
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", new EventTarget());
    try {
      const { adapter, statuses } = awayBox(() => { throw new TypeError("Failed to fetch"); });
      await adapter.sendTurn(message).catch(() => {});
      const probes: Array<(up: boolean) => void> = [];
      vi.spyOn(adapter as unknown as { boxAnswers: () => Promise<boolean> }, "boxAnswers").mockImplementation(() => new Promise((resolve) => { probes.push(resolve); }));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(probes).toHaveLength(1);
      page.dispatchEvent(new Event("online"));
      expect(probes).toHaveLength(2);
      probes[0](false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(probes).toHaveLength(2);
      probes[1](true);
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses).toEqual(["connecting", "connected"]);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("owes a Stop the box refused, without calling the box away", async () => {
    const { adapter, statuses } = awayBox(() => new Response("{}"));
    const fetchImpl = vi.spyOn(adapter as unknown as { fetchImpl: () => Promise<Response> }, "fetchImpl").mockResolvedValue(new Response("{}", { status: 500 }));
    await expect(adapter.abortTurn({ sessionKey: "desktop", turnId: "k-1" })).rejects.toThrow("did not take the Stop");
    expect(statuses).toEqual([]);
    fetchImpl.mockResolvedValue(new Response("{}"));
    await expect(adapter.abortTurn({ sessionKey: "desktop", turnId: "k-1" })).resolves.toBeUndefined();
  });

  it("says nothing failed when the box is gone as the page asks after a running turn", async () => {
    const { adapter, statuses } = awayBox(() => new Response(null, { status: 204 }));
    const gone = vi.spyOn(adapter as unknown as { fetchImpl: () => Promise<Response> }, "fetchImpl").mockRejectedValue(new TypeError("Failed to fetch"));
    expect(await adapter.attachLiveTurn()).toBeNull();
    expect(statuses).toEqual(["connecting"]);
    gone.mockRestore();
    adapter.disconnect();
  });

  it("does not hold what the box itself refused", async () => {
    const { adapter, statuses } = awayBox(() => new Response(JSON.stringify({ error: "The model did not answer." }), { status: 502 }));
    const err = await adapter.sendTurn(message).catch((e: unknown) => e);
    expect(isConnectionDrop(err)).toBe(false);
    expect((err as HarnessError).message).toBe("The model did not answer.");
    expect(statuses).toEqual([]);
  });

  it("goes on in the session the conversation is on when a `/new words` was done already", async () => {
    const answers = [{ text: "New session started.", freshSession: true, sessionId: "s-now" }, { text: "", alreadyTaken: true }, { text: "Hi." }];
    const { box, adapter } = awayBox(() => new Response(JSON.stringify({ harness: "hermes", ...answers.shift() })));
    await adapter.sendTurn({ ...message, text: "/new hello" });
    await adapter.sendTurn({ ...message, text: "and more", idempotencyKey: "k-2" });
    expect(box.bodies.at(-1)).toMatchObject({ message: "and more", sessionId: "s-now" });
  });

  it("sends to the conversation the message was typed in, and takes `alreadyTaken` as done", async () => {
    const { box, adapter } = awayBox(() => new Response(JSON.stringify({ text: "", harness: "hermes", alreadyTaken: true })));
    expect(await adapter.sendTurn(message)).toMatchObject({ text: "", acknowledgedOnly: true, settled: true });
    expect(box.bodies[0]).toMatchObject({ sessionKey: "desktop-aaaaaaaaaaaa", turnId: "k-1" });
  });
});
