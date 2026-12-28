import { createRequire } from "module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * TASK-2446 — the user-chat relay (scripts/gateway-user-relay.js) holds every
 * ClawBox user who is not the owner to the owner's chat limits on OpenClaw:
 * each `chat.send` of theirs is counted (production-server.js hands the relay
 * `admitChat`), and one past the limit is answered by the relay itself with a
 * RATE_LIMITED refusal — it never reaches the gateway, so no model runs. A
 * bare /new or /reset is not a turn and is not counted; a conversation that
 * is not theirs is refused before anything is counted.
 */

const requireCjs = createRequire(import.meta.url);
const relay = requireCjs("../../../scripts/gateway-user-relay.js") as {
  createRelayState(username: string, options?: Record<string, unknown>): Record<string, unknown> & { connected: boolean; connectId: string | null };
  filterClientFrame(state: unknown, frame: unknown): {
    toGateway?: Record<string, unknown>;
    toClient?: Record<string, unknown> & { ok?: boolean; error?: { code: string; message: string; retryAfterMs?: number } };
    reset?: Record<string, unknown>;
  };
  filterGatewayFrame(state: unknown, frame: unknown): {
    toClient?: Record<string, unknown>;
    overLimit?: { toGateway: { method: string; params: Record<string, unknown> }[]; toClient: Record<string, unknown>[] };
  };
};
const limits = requireCjs("../../../scripts/user-limits.js") as typeof import("../../../scripts/user-limits.js");

const ALICE_MAIN = "agent:main:clawbox-user-alice";

function stateWith(admitChat: ((how?: { peek?: boolean }) => unknown) | null) {
  const state = relay.createRelayState("alice", admitChat ? { admitChat } : {});
  state.connected = true;
  state.connectId = "c1";
  return state;
}

const send = (id: string, message: string, sessionKey = ALICE_MAIN) => ({
  type: "req",
  id,
  method: "chat.send",
  params: { sessionKey, message, deliver: false, idempotencyKey: `k-${id}` },
});

afterEach(() => limits.forgetChatRequests());

describe("chat limits on the relay", () => {
  it("passes an admitted turn on to the gateway, counting it", () => {
    const admit = vi.fn(() => ({ ok: true }));
    const out = relay.filterClientFrame(stateWith(admit), send("s1", "hello"));
    expect(out.toGateway).toBeDefined();
    expect(out.toClient).toBeUndefined();
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it("answers a turn past the limit itself, with the wait, and sends nothing to the gateway", () => {
    const admit = vi.fn(() => ({ ok: false, window: "minute", limit: 2, retryAfterSeconds: 42 }));
    const out = relay.filterClientFrame(stateWith(admit), send("s2", "hello"));
    expect(out.toGateway).toBeUndefined();
    expect(out.toClient).toEqual({
      type: "res",
      id: "s2",
      ok: false,
      error: {
        code: "RATE_LIMITED",
        message: "You have reached your chat limit on this ClawBox: 2 messages a minute. Try again in 42 seconds.",
        retryAfterMs: 42_000,
      },
    });
  });

  it("counts a message sent again after a dropped connection once, on whichever socket it comes", () => {
    const admit = vi.fn(() => ({ ok: true }));
    for (let i = 0; i < 3; i++) expect(relay.filterClientFrame(stateWith(admit), send("again", "hello")).toGateway).toBeDefined();
    expect(admit).toHaveBeenCalledTimes(1);
    relay.filterClientFrame(stateWith(admit), send("another", "hello"));
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("counts a message sent again into a conversation deleted since", () => {
    const admit = vi.fn(() => ({ ok: true }));
    relay.filterClientFrame(stateWith(admit), send("gone", "hello"));
    relay.filterClientFrame(stateWith(admit), { type: "req", id: "del", method: "sessions.delete", params: { key: ALICE_MAIN } });
    relay.filterClientFrame(stateWith(admit), send("gone", "hello"));
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("does not count a bare /new or /reset, but does count one that carries a message", () => {
    const admit = vi.fn(() => ({ ok: true }));
    const state = stateWith(admit);
    expect(relay.filterClientFrame(state, send("n1", "/new")).reset).toBeDefined();
    expect(relay.filterClientFrame(state, send("n2", "/reset")).reset).toBeDefined();
    expect(admit).not.toHaveBeenCalled();
    relay.filterClientFrame(state, send("n3", "/new what is on today?"));
    expect(admit).toHaveBeenCalledTimes(1);
  });

  it("counts a /new that carries a message under the key of a message counted before it, itself once", () => {
    const admit = vi.fn(() => ({ ok: true }));
    relay.filterClientFrame(stateWith(admit), send("same", "hello"));
    for (let i = 0; i < 2; i++) expect(relay.filterClientFrame(stateWith(admit), send("same", "/new something else")).reset).toBeDefined();
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("counts a message whose key is spelled like the entry of a /new counted before it", () => {
    const admit = vi.fn(() => ({ ok: true }));
    relay.filterClientFrame(stateWith(admit), send("twin", "/new something else"));
    const frame = send("twin", "hello");
    relay.filterClientFrame(stateWith(admit), { ...frame, params: { ...frame.params, idempotencyKey: `reset:${frame.params.idempotencyKey}` } });
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("counts two messages whose long keys only begin alike", () => {
    const admit = vi.fn(() => ({ ok: true }));
    const state = stateWith(admit);
    for (const end of ["1", "2"]) {
      const frame = send(`k${end}`, `hi ${end}`);
      relay.filterClientFrame(state, { ...frame, params: { ...frame.params, idempotencyKey: "k".repeat(128) + end } });
    }
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("counts only turns: reading history or stopping a turn is never limited", () => {
    const admit = vi.fn(() => ({ ok: false, window: "hour", limit: 1, retryAfterSeconds: 60 }));
    const state = stateWith(admit);
    expect(relay.filterClientFrame(state, { type: "req", id: "h1", method: "chat.history", params: { sessionKey: ALICE_MAIN } }).toGateway).toBeDefined();
    expect(relay.filterClientFrame(state, { type: "req", id: "a1", method: "chat.abort", params: { sessionKey: ALICE_MAIN } }).toGateway).toBeDefined();
    expect(admit).not.toHaveBeenCalled();
  });

  it("refuses someone else's conversation before counting anything", () => {
    const admit = vi.fn(() => ({ ok: true }));
    const out = relay.filterClientFrame(stateWith(admit), send("x1", "hi", "agent:main:clawbox-user-bob"));
    expect(out.toClient?.error?.code).toBe("FORBIDDEN");
    expect(admit).not.toHaveBeenCalled();
  });

  it("counts nothing on a relay given no limits", () => {
    for (let i = 0; i < 50; i++) expect(relay.filterClientFrame(stateWith(null), send(`f${i}`, "hi")).toGateway).toBeDefined();
  });

  it("holds a user to the owner's limit with the box's own counter, as production-server.js wires it", () => {
    const state = stateWith(() => limits.admitChatRequest("alice", { chatPerMinute: 2, chatPerHour: 0 }));
    expect(relay.filterClientFrame(state, send("r1", "one")).toGateway).toBeDefined();
    expect(relay.filterClientFrame(state, send("r2", "two")).toGateway).toBeDefined();
    const third = relay.filterClientFrame(state, send("r3", "three"));
    expect(third.toGateway).toBeUndefined();
    expect(third.toClient?.error?.code).toBe("RATE_LIMITED");
    expect(third.toClient?.error?.message).toMatch(/^You have reached your chat limit on this ClawBox: 2 messages a minute\. Try again in \d+ seconds?\.$/);
    // Another user's count is their own.
    const bob = relay.createRelayState("bob", { admitChat: () => limits.admitChatRequest("bob", { chatPerMinute: 2, chatPerHour: 0 }) });
    bob.connected = true;
    expect(relay.filterClientFrame(bob, send("b1", "hi", "agent:main:clawbox-user-bob")).toGateway).toBeDefined();
  });
});

describe("a live call on the relay (TASK-4077)", () => {
  // A conversation of its own per test: what was asked in one is remembered beside it.
  let n = 0;
  let key = "";
  beforeEach(() => { key = `agent:main:clawbox-utab-${(++n).toString(16).padStart(12, "0")}-alice`; });
  const SENTENCE = "You have reached your chat limit on this ClawBox: 2 messages a minute. Try again in 42 seconds.";
  const OVER = { ok: false, window: "minute", limit: 2, retryAfterSeconds: 42 };
  /** Admits `room` questions, as the box's counter does; a mere look (`peek`) uses none up. */
  function counter(room: number) {
    const asked = { count: 0 };
    return Object.assign((how: { peek?: boolean } = {}) => {
      if (asked.count >= room) return OVER;
      if (!how.peek) asked.count += 1;
      return { ok: true };
    }, { asked });
  }
  const create = (id: string) => ({ type: "req", id, method: "talk.client.create", params: { sessionKey: key } });
  /** `alice`'s socket with the call `voiceSessionId` up. */
  function inCall(admitChat: ((how?: { peek?: boolean }) => unknown) | null, voiceSessionId = "vs-1") {
    const state = stateWith(admitChat);
    expect(relay.filterClientFrame(state, create("c-1")).toGateway).toBeDefined();
    relay.filterGatewayFrame(state, { type: "res", id: "c-1", ok: true, payload: { voiceSessionId, clientSecret: `ek-${key}` } });
    return state;
  }
  let entry = 0;
  const line = (state: unknown, { role = "user", entryId = `e${++entry}`, voiceSessionId = "vs-1" } = {}) =>
    relay.filterClientFrame(state, { type: "req", id: `l-${entryId}`, method: "talk.client.transcript", params: { sessionKey: key, voiceSessionId, entryId, role, text: "what is on today?", timestamp: 1 } });
  const run = (state: unknown, runId: string, phase = "start") =>
    relay.filterGatewayFrame(state, { type: "event", event: "agent", payload: { runId, sessionKey: key, stream: "lifecycle", data: { phase } } });
  const consult = (id: number) => `talk-realtime-consult-${id}`;

  it("is refused at the limit with the answer a typed message gets, and the gateway hears nothing", () => {
    const out = relay.filterClientFrame(stateWith(counter(0)), create("c-9"));
    expect(out.toGateway).toBeUndefined();
    expect(out.toClient).toEqual({ type: "res", id: "c-9", ok: false, error: { code: "RATE_LIMITED", message: SENTENCE, retryAfterMs: 42_000 } });
  });

  it("is placed below it, and placing it counts nothing", () => {
    const admit = counter(1);
    inCall(admit);
    expect(admit.asked.count).toBe(0);
  });

  it("counts a question once, whichever of its line and its run is seen first", () => {
    const admit = counter(100);
    const state = inCall(admit);
    line(state); run(state, consult(1)); run(state, consult(1), "end");
    expect(admit.asked.count).toBe(1);
    run(state, consult(2)); line(state);
    expect(admit.asked.count).toBe(2);
    // Answered by the voice itself, or added to a run that is going: no run of its own.
    line(state);
    run(state, consult(3)); line(state);
    expect(admit.asked.count).toBe(4);
  });

  it.each([["both lines first", "llrr"], ["both runs first", "rrll"]])("counts two questions asked close together twice, %s", (_order, seen) => {
    const admit = counter(2);
    const state = inCall(admit);
    [...seen].forEach((kind, i) => expect(kind === "l" ? line(state).toGateway : run(state, consult(i)).toClient).toBeDefined());
    expect(admit.asked.count).toBe(2);
  });

  it("lets a line no run followed pay for no question a minute later", () => {
    vi.useFakeTimers();
    try {
      const admit = counter(100);
      const state = inCall(admit);
      line(state);
      vi.advanceTimersByTime(60_000);
      run(state, consult(1));
      expect(admit.asked.count).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts neither the assistant's words nor a line or a run seen twice, on whichever of the user's sockets", () => {
    const admit = counter(100);
    const state = inCall(admit);
    const otherTab = stateWith(admit);
    line(state, { role: "assistant" });
    expect(admit.asked.count).toBe(0);
    line(state, { entryId: "same" }); line(state, { entryId: "same" });
    for (const socket of [state, otherTab, state]) run(socket, consult(1));
    expect(admit.asked.count).toBe(1);
  });

  it("shares the count with typed messages", () => {
    const state = inCall(({ peek = false }: { peek?: boolean } = {}) => limits.admitChatRequest("alice", { chatPerMinute: 2, chatPerHour: 0 }, Date.now(), peek));
    expect(relay.filterClientFrame(state, send("typed", "hello", key)).toGateway).toBeDefined();
    expect(line(state).toGateway).toBeDefined();
    expect(relay.filterClientFrame(state, send("third", "hello", key)).toClient?.error?.code).toBe("RATE_LIMITED");
    expect(line(state).toClient?.error?.code).toBe("RATE_LIMITED");
  });

  it("that is up when the limit is reached has its next question refused, and the run of it stopped", () => {
    const state = inCall(counter(2));
    // One of the two was small talk: its line stands alone and pays for no later run.
    line(state); run(state, consult(1)); line(state);
    expect(line(state).toClient).toMatchObject({ ok: false, error: { code: "RATE_LIMITED", message: SENTENCE } });
    expect(run(state, consult(2)).overLimit).toBeDefined();
  });

  it("is held to the limit by its runs when its page files nothing: stopped, closed, and the page told why", () => {
    const state = inCall(counter(1));
    expect(run(state, consult(1)).toClient).toBeDefined();
    const { overLimit, toClient } = run(state, consult(2));
    expect(toClient).toBeUndefined();
    expect(overLimit!.toGateway).toEqual([
      { type: "req", id: expect.any(String), method: "chat.abort", params: { sessionKey: key, runId: consult(2) } },
      { type: "req", id: expect.any(String), method: "talk.client.close", params: { sessionKey: key, voiceSessionId: "vs-1" } },
    ]);
    expect(overLimit!.toClient.map((frame) => frame.payload)).toEqual([
      { voiceSessionId: "vs-1", talkEvent: { type: "session.error", payload: { message: SENTENCE } } },
      { voiceSessionId: "vs-1", talkEvent: { type: "session.closed", payload: {} } },
    ]);
    // The answers to the relay's own two requests are nobody's.
    expect(relay.filterGatewayFrame(state, { type: "res", id: (overLimit!.toGateway[0] as unknown as { id: string }).id, ok: true, payload: {} })).toEqual({});
  });

  it("leaves every other run alone, and counts nothing on a relay given no limits", () => {
    const admit = counter(0);
    const event = { type: "event", event: "agent", payload: { runId: "k-typed", sessionKey: key, stream: "lifecycle", data: { phase: "start" } } };
    expect(relay.filterGatewayFrame(stateWith(admit), event)).toEqual({ toClient: event });
    const theirs = { ...event, payload: { ...event.payload, runId: consult(1), sessionKey: "agent:main:main" } };
    expect(relay.filterGatewayFrame(stateWith(admit), theirs)).toEqual({});
    const state = inCall(null);
    for (let i = 0; i < 50; i++) expect([line(state).toGateway, run(state, consult(i)).toClient]).not.toContain(undefined);
  });
});
