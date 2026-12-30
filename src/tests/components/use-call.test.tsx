import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCall, type CallHost, type EngineNow, type UseCallOptions } from "@/hooks/useCall";
import { HarnessError } from "@/lib/harness/transport";
import { createOpenclawLiveEngine, LIVE_GOODBYE_LEAD_MS } from "@/lib/call/engine-openclaw-live";
import { CallError } from "@/lib/call/engine";
import { CALL_CONNECT_TIMEOUT_MS, CALL_GOODBYE_MS, CALL_LIVE_AGAIN_MS, CALL_LIVE_GIVE_UP_MS, CALL_MAX_MS, CALL_SETTLE_MS } from "@/lib/call/call-state";
import { CALL_TONES } from "@/lib/call/tones";
import type { EndedCall } from "@/lib/call/ended-call";
import { FakeGatewaySocket, FakeMic, FakePeer, fakeTalkGateway } from "@/tests/helpers/fake-call";

/**
 * The shell of a call over the REAL live engine, with the network, the peer and
 * the microphone faked underneath. What is pinned: only a press starts a call,
 * and there is no way out of one that leaves a microphone track live.
 */

const mics: FakeMic[] = [];
const peers: FakePeer[] = [];
let autoConnect = true;
let answerOffer: () => Response;
const getUserMedia = vi.fn();

const liveTracks = () => mics.flatMap((mic) => mic.tracks).filter((track) => track.readyState === "live");
/** Lets every promise in flight settle without moving the clock. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

function setup(overrides: Partial<UseCallOptions> = {}) {
  const socket = new FakeGatewaySocket();
  let current = socket;
  const gateway = fakeTalkGateway();
  const ended: EndedCall[] = [];
  let sessionKey = "agent:main:main";
  const host: CallHost = {
    sessionKey: () => sessionKey,
    socket: () => current as unknown as WebSocket,
    request: gateway.request,
    sendTurn: vi.fn(),
    onEnded: (call) => ended.push(call),
  };
  const options: UseCallOptions = { allowed: true, engine: "openclaw-live", voice: "cove", host, ...overrides };
  const hook = renderHook((props: UseCallOptions) => useCall(props), { initialProps: options });
  return {
    ...hook, socket, gateway, ended, options, host,
    openTab: (key: string) => { sessionKey = key; },
    /** The chat has connected again, on a socket of its own. */
    reconnect: () => (current = new FakeGatewaySocket()),
    press: async (about?: string) => { act(() => hook.result.current.start(about)); await settle(); },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mics.length = 0;
  peers.length = 0;
  autoConnect = true;
  answerOffer = () => new Response("v=0 answer", { status: 201 });
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  vi.stubGlobal("MediaRecorder", class {});
  getUserMedia.mockReset().mockImplementation(async () => {
    const mic = new FakeMic();
    mics.push(mic);
    return mic;
  });
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  vi.stubGlobal("RTCPeerConnection", class extends FakePeer {
    constructor() { super(autoConnect); peers.push(this); }
  });
  vi.stubGlobal("fetch", vi.fn(async () => answerOffer()));
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the microphone", () => {
  type Rig = ReturnType<typeof setup>;
  const exits: [name: string, leave: (rig: Rig) => void, phase: "ended" | "error", code?: string][] = [
    ["hang up", (rig) => rig.result.current.hangUp(), "ended"],
    ["an error: the peer fails", () => peers.at(-1)!.become("failed"), "error", "network"],
    ["page hide", () => window.dispatchEvent(new Event("pagehide")), "ended"],
    ["a lost gateway", (rig) => rig.socket.lose(), "error", "network"],
    ["the provider closing the session", (rig) => rig.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type: "session.closed" } }), "ended"],
    ["the microphone unplugged", () => mics[0].tracks[0].unplug(), "error", "mic_lost"],
    ["signing out", (rig) => rig.rerender({ ...rig.options, allowed: false }), "ended"],
  ];

  it.each(exits)("has no live track after %s", async (_name, leave, phase, code) => {
    const rig = setup();
    await rig.press();
    expect(rig.result.current.state.phase).toBe("listening");
    expect(liveTracks()).toHaveLength(1);

    act(() => leave(rig));
    // At once: not after a goodbye the network may never answer.
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.state.phase).toBe(phase);
    if (code) expect(rig.result.current.failure?.code).toBe(code);
    expect(peers.every((peer) => peer.closed)).toBe(true);
    await settle();
    expect(rig.gateway.of("talk.client.close")).toEqual([{ sessionKey: "agent:main:main", voiceSessionId: "vs-1" }]);
  });

  it("is released on every exit: hang up, error, refused offer, page hide, lost gateway", async () => {
    const leaveBy: Record<string, (rig: Rig) => void> = {
      "hang up": (rig) => rig.result.current.hangUp(),
      error: () => peers.at(-1)!.become("failed"),
      "page hide": () => window.dispatchEvent(new Event("pagehide")),
      "lost gateway": (rig) => rig.socket.lose(),
    };
    for (const [exit, leave] of Object.entries(leaveBy)) {
      const rig = setup();
      await rig.press();
      expect(liveTracks(), `${exit}: the call holds the microphone`).toHaveLength(1);
      act(() => leave(rig));
      expect(liveTracks(), exit).toHaveLength(0);
      rig.unmount();
    }
    answerOffer = () => new Response("", { status: 502 });
    const refused = setup();
    await refused.press();
    expect(refused.result.current.state.phase).toBe("error");
    expect(mics).toHaveLength(5);
    expect(liveTracks(), "refused offer").toHaveLength(0);
  });

  it("has no live track after a refused offer", async () => {
    answerOffer = () => new Response("ChatGPT authentication failed", { status: 403 });
    const rig = setup();
    await rig.press();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.state.phase).toBe("error");
    expect(rig.result.current.failure?.code).toBe("auth_failed");
    expect(rig.gateway.of("talk.client.close")).toHaveLength(1);
    expect(rig.ended).toHaveLength(0);
  });

  it("has no live track when nobody picks up within 20 seconds", async () => {
    autoConnect = false;
    const rig = setup();
    await rig.press();
    await pass(CALL_CONNECT_TIMEOUT_MS - 1);
    expect(rig.result.current.state.phase).toBe("connecting");
    await pass(1);
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.failure).toMatchObject({ code: "network" });
  });

  it("has no live track after the 30 minutes a call may last", async () => {
    const rig = setup();
    await rig.press();
    await pass(CALL_MAX_MS);
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.state).toMatchObject({ phase: "ended", endReason: "time_limit" });
  });

  it("has no live track once the chat that placed the call is gone", async () => {
    const rig = setup();
    await rig.press();
    rig.unmount();
    expect(liveTracks()).toHaveLength(0);
  });

  it("is let go when it is granted only after the owner hung up", async () => {
    let grant!: (mic: FakeMic) => void;
    getUserMedia.mockImplementation(() => new Promise((resolve) => { grant = (mic) => { mics.push(mic); resolve(mic); }; }));
    const rig = setup();
    await rig.press();
    act(() => rig.result.current.hangUp());
    grant(new FakeMic());
    await settle();
    expect(mics).toHaveLength(1);
    expect(liveTracks()).toHaveLength(0);
    expect(rig.gateway.of("talk.client.create")).toHaveLength(0);
  });

  it("is let go, and the session given back, when the owner hangs up while the gateway is still answering", async () => {
    const rig = setup();
    let answer!: (value: unknown) => void;
    rig.gateway.request.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await rig.press();
    act(() => rig.result.current.hangUp());
    expect(liveTracks()).toHaveLength(0);
    answer({ voiceSessionId: "vs-late", clientSecret: "ek_late" });
    await settle();
    expect(rig.gateway.of("talk.client.close")).toEqual([{ sessionKey: "agent:main:main", voiceSessionId: "vs-late" }]);
    expect(peers).toHaveLength(0);
  });

  it("is let go, once and with the reason, the moment the session is closed under an unanswered offer", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const rig = setup();
    await rig.press();
    expect(rig.result.current.state.phase).toBe("connecting");
    expect(liveTracks()).toHaveLength(1);
    const say = (type: string, message?: string) => rig.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type, payload: { message } } });
    act(() => { say("session.error", "ChatGPT authentication failed"); say("session.closed"); say("session.closed"); });
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.state.phase).toBe("error");
    expect(rig.result.current.failure?.code).toBe("auth_failed");
    await settle();
    expect(rig.gateway.of("talk.client.close")).toHaveLength(1);
  });

  it("refused by the browser: the owner reads why, and nothing was asked of the gateway", async () => {
    getUserMedia.mockRejectedValue(new DOMException("no", "NotAllowedError"));
    const rig = setup();
    await rig.press();
    expect(rig.result.current.failure?.code).toBe("mic_denied");
    expect(rig.gateway.request).not.toHaveBeenCalled();
  });

  it("is asked for before the gateway, so a slow answer never burns the one-minute secret", async () => {
    getUserMedia.mockImplementation(() => new Promise(() => {}));
    const rig = setup();
    await rig.press();
    await pass(10_000);
    expect(rig.gateway.request).not.toHaveBeenCalled();
    await pass(10_000);
    expect(rig.result.current.failure?.code).toBe("mic_denied");
  });
});

describe("starting a call", () => {
  it("takes the owner's press: mounting, readiness and re-rendering open nothing", async () => {
    const rig = setup({ engine: null });
    rig.rerender({ ...rig.options, engine: "openclaw-live" });
    await pass(60_000);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(rig.result.current.state.phase).toBe("idle");
  });

  it("does nothing for anyone but the owner", async () => {
    const rig = setup({ allowed: false });
    await rig.press();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(rig.result.current.state.phase).toBe("idle");
  });

  it("says why on an insecure page and on a box with no engine", async () => {
    const none = setup({ engine: null });
    await none.press();
    expect(none.result.current.failure?.code).toBe("no_engine");
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    const http = setup();
    await http.press();
    expect(http.result.current.failure?.code).toBe("insecure");
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("allows one call in the page, whichever chat asks second", async () => {
    const first = setup();
    const second = setup();
    await first.press();
    await second.press();
    expect(second.result.current.failure?.code).toBe("busy");
    expect(first.result.current.state.phase).toBe("listening");
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    act(() => first.result.current.hangUp());
    await pass(CALL_SETTLE_MS);
    await second.press();
    expect(second.result.current.state.phase).toBe("listening");
  });

  it("does not begin a second call on a second press", async () => {
    const rig = setup();
    await rig.press();
    await rig.press();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
});

describe("a call that is up", () => {
  it("mutes by switching the track off, and back on", async () => {
    const rig = setup();
    await rig.press();
    act(() => rig.result.current.toggleMute());
    expect(rig.result.current.state).toMatchObject({ phase: "listening", muted: true });
    expect(mics[0].tracks[0]).toMatchObject({ enabled: false, readyState: "live" });
    act(() => rig.result.current.toggleMute());
    expect(mics[0].tracks[0].enabled).toBe(true);
  });

  it("stays in the conversation it was placed from when the owner opens another tab", async () => {
    const rig = setup();
    await rig.press();
    rig.openTab("agent:main:other");
    act(() => rig.socket.frame("agent", { sessionKey: "agent:main:other", stream: "lifecycle", data: { phase: "start" } }));
    expect(rig.result.current.state.phase).toBe("listening");
    act(() => rig.socket.frame("agent", { sessionKey: "agent:main:main", stream: "lifecycle", data: { phase: "start" } }));
    expect(rig.result.current.state.phase).toBe("working");
    act(() => rig.result.current.hangUp());
    expect(rig.ended[0].sessionKey).toBe("agent:main:main");
  });

  it("says that its conversation is spoken in here as it begins, and at each thing its caller says", async () => {
    const rig = setup();
    const spokenHere = rig.host.spokenHere = vi.fn();
    await rig.press();
    expect(spokenHere.mock.calls).toEqual([["agent:main:main"]]);
    const heard = (role: string) => act(() => peers[0].event({ type: "turn.done", turn: { role, transcript: "Open the Map." } }));
    heard("user");
    heard("assistant");
    rig.openTab("agent:main:tab-2");
    heard("user");
    expect(spokenHere.mock.calls).toEqual([["agent:main:main"], ["agent:main:main"], ["agent:main:main"]]);
  });

  it("ends when its own conversation is deleted, and not for another's", async () => {
    const rig = setup();
    await rig.press();
    act(() => rig.result.current.hangUpIn("agent:main:other"));
    expect(rig.result.current.state.phase).toBe("listening");
    act(() => rig.result.current.hangUpIn("agent:main:main"));
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.state).toMatchObject({ phase: "ended", endReason: "hangup" });
  });

  it.each([["hangUp", "hangup"], ["hangUpIn", "cleared"]] as const)("%s tells the engine %s: only a conversation that is going takes its open requests along", async (how, reason) => {
    const stop = vi.fn(async () => {});
    const rig = setup({ engine: "simple", createEngine: () => ({ id: "simple", fullDuplex: false, start: async () => {}, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop }) });
    await rig.press();
    act(() => rig.result.current[how]("agent:main:main"));
    expect(stop.mock.calls).toEqual([[reason]]);
  });

  it("leaves a card with how long it was and what was said, and is idle again after 1.5 s", async () => {
    const rig = setup();
    await rig.press();
    act(() => peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "What time is it?" } }));
    act(() => peers[0].event({ type: "turn.done", turn: { role: "assistant", transcript: "Ten past six." } }));
    await pass(83_000);
    act(() => rig.result.current.hangUp());
    expect(rig.ended).toHaveLength(1);
    expect(rig.ended[0]).toMatchObject({ engine: "openclaw-live", voiceSessionId: "vs-1", durationMs: 83_000 });
    expect(rig.ended[0].lines.map(({ role, text }) => [role, text])).toEqual([["user", "What time is it?"], ["assistant", "Ten past six."]]);
    await pass(CALL_SETTLE_MS - 1);
    expect(rig.result.current.state.phase).toBe("ended");
    await pass(1);
    expect(rig.result.current.state.phase).toBe("idle");
  });

  it("keeps a failure readable after the call has settled, until it is closed", async () => {
    const rig = setup();
    await rig.press();
    act(() => rig.socket.lose());
    await pass(CALL_SETTLE_MS * 4);
    expect(rig.result.current.state.phase).toBe("idle");
    expect(rig.result.current.failure?.code).toBe("network");
    act(() => rig.result.current.dismissFailure());
    expect(rig.result.current.failure).toBeNull();
  });
});

// TASK-4079.
describe("on Automatic, a live call that does not connect", () => {
  /** The real live engine, and a simple one that listens at once. */
  function rig(now: Partial<EngineNow> = {}) {
    const simpleInstead = vi.fn();
    const createEngine: UseCallOptions["createEngine"] = (id, { gateway, voice }) => (id === "openclaw-live"
      ? createOpenclawLiveEngine({ gateway: gateway!, voice })
      : { id: "simple", fullDuplex: false, start: async () => {}, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {} });
    const base = setup({ createEngine });
    const answer: EngineNow = { engine: "openclaw-live", voice: "cove", automatic: { simple: true }, ...now };
    base.rerender({ ...base.options, host: { ...base.host, engineNow: async () => answer, simpleInstead } });
    const opened = () => base.gateway.of("talk.client.create").length;
    const leftOpen = () => opened() - base.gateway.of("talk.client.close").length;
    return { ...base, simpleInstead, opened, leftOpen };
  }
  const refused = (status: number, said = "") => () => new Response(said, { status });

  it("is tried again every second, and used once it connects: one microphone, one session left open", async () => {
    answerOffer = refused(502);
    const call = rig();
    await call.press();
    expect(call.result.current.state.phase).toBe("connecting");
    await pass(1_000);
    expect([call.opened(), call.leftOpen()]).toEqual([2, 0]);
    answerOffer = () => new Response("v=0 answer", { status: 201 });
    await pass(1_000);
    expect(call.result.current.state.phase).toBe("listening");
    expect(call.result.current.engine).toBe("openclaw-live");
    expect([call.opened(), call.leftOpen()]).toEqual([3, 1]);
    expect(peers.map((peer) => peer.closed)).toEqual([true, true, false]);
    expect(mics).toHaveLength(1);
    expect(liveTracks()).toHaveLength(1);
    // Up, it is a call like any other: nothing of the tries before may end it or outlive it.
    await pass(CALL_CONNECT_TIMEOUT_MS);
    expect(call.result.current.state.phase).toBe("listening");
    expect(call.simpleInstead).not.toHaveBeenCalled();
    act(() => call.result.current.hangUp());
    await settle();
    expect(liveTracks()).toHaveLength(0);
    expect(call.leftOpen()).toBe(0);
  });

  it("answered on the assistant's ring: what it rang about goes along with every try, and with the simple call after them", async () => {
    const start = vi.fn(async ({ opening }: { opening?: string }) => { void opening; });
    const rung = setup({ createEngine: (id) => ({
      id, fullDuplex: false, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {},
      start: async (options) => { await start(options); if (id === "openclaw-live") throw new CallError("network", "offer 502"); },
    }) });
    rung.host.engineNow = async () => ({ engine: "openclaw-live", voice: "cove", automatic: { simple: true } });
    act(() => rung.result.current.start("the backup failed"));
    await pass(CALL_LIVE_AGAIN_MS);
    expect(rung.result.current.state.phase).toBe("listening");
    expect(rung.result.current.engine).toBe("simple");
    expect(rung.result.current.about).toBe("the backup failed");
    expect(start.mock.calls.length).toBeGreaterThan(2);
    expect(start.mock.calls.every(([options]) => options.opening === "the backup failed")).toBe(true);
  });

  it("becomes a simple call ten seconds after the press, with the reason told and no live session left", async () => {
    answerOffer = refused(502);
    const call = rig();
    await call.press();
    await pass(CALL_LIVE_AGAIN_MS - 1);
    expect(call.result.current.state.phase).toBe("connecting");
    await pass(1);
    expect(call.result.current.state.phase).toBe("listening");
    expect(call.result.current.engine).toBe("simple");
    expect(call.leftOpen()).toBe(0);
    expect(liveTracks()).toHaveLength(1);
    expect(call.simpleInstead.mock.calls).toEqual([["connection", "offer 502"]]);
  });

  it("is given up at fifteen seconds when nothing answers, in time for the simple call", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const call = rig();
    await call.press();
    await pass(CALL_LIVE_GIVE_UP_MS - 1);
    expect(call.result.current.state.phase).toBe("connecting");
    await pass(1);
    expect(call.result.current.state.phase).toBe("listening");
    expect(call.result.current.engine).toBe("simple");
    expect(call.leftOpen()).toBe(0);
  });

  it("fails as before where there is no simple call to fall back to", async () => {
    answerOffer = refused(502);
    const call = rig({ automatic: { simple: false } });
    await call.press();
    await pass(CALL_LIVE_AGAIN_MS);
    expect(call.result.current.failure).toMatchObject({ code: "network", detail: "offer 502" });
    expect(liveTracks()).toHaveLength(0);
  });

  it("goes on when the gateway's line drops while it connects, on the chat's new one", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const call = rig();
    await call.press();
    act(() => call.socket.lose());
    expect(call.result.current.state.phase).toBe("connecting");
    await settle();
    const second = call.reconnect();
    vi.stubGlobal("fetch", vi.fn(async () => answerOffer()));
    await pass(1_000);
    expect(call.result.current.state.phase).toBe("listening");
    expect(call.result.current.engine).toBe("openclaw-live");
    act(() => second.lose());
    expect(call.result.current.failure?.code).toBe("network");
    expect(liveTracks()).toHaveLength(0);
  });

  it.each<[string, () => Response, Partial<EngineNow>, string]>([
    ["an engine chosen by name", refused(502), { automatic: undefined }, "network"],
    ["a refused sign-in", refused(403, "ChatGPT authentication failed"), {}, "auth_failed"],
    ["a used-up limit", refused(429), {}, "busy"],
    ["whatever the provider refused: the gateway has one answer for it all", refused(502, "OpenAI GPT-Live transport failed"), {}, "network"],
    ["live calls switched off on another page", refused(409, '{"code":"engine_off"}'), {}, "no_engine"],
  ])("ends at once for %s", async (_why, answer, now, code) => {
    answerOffer = answer;
    const call = rig(now);
    await call.press();
    expect(call.result.current.failure?.code).toBe(code);
    expect(liveTracks()).toHaveLength(0);
    await pass(CALL_CONNECT_TIMEOUT_MS);
    expect(call.opened()).toBe(1);
  });

  it.each<[string, string, string, boolean?]>([
    ["not now", "Gateway request entry is closed: code=UNAVAILABLE", "connecting", true],
    ["a limit, whatever it says of trying again", "rate limit exceeded for talk.client.create; retry after 40s", "error", true],
    ["a sign-in the gateway cannot use", "The selected ChatGPT OAuth profile is missing its account id", "error"],
    ["a gateway that is still starting", "talk.client.create unavailable during gateway startup", "connecting", true],
    ["a gateway that is stopping", "Error: Realtime voice session closed", "connecting"],
    ["a gateway that has not read the sign-in yet", 'Error: Realtime voice provider "openai" is not configured', "connecting"],
    ["a line that is not back yet", "Not connected", "connecting"],
  ])("goes by what the gateway says to the call itself: %s", async (_why, said, phase, retryable) => {
    const call = rig();
    call.gateway.request.mockRejectedValueOnce(Object.assign(new Error(said), { retryable }));
    await call.press();
    expect(call.result.current.state.phase).toBe(phase);
    expect(liveTracks()).toHaveLength(phase === "error" ? 0 : 1);
    await pass(1_000);
    expect(call.opened()).toBe(phase === "error" ? 0 : 1);
  });

  it("ends at once when the gateway says so before the offer is answered", async () => {
    vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
    const call = rig();
    await call.press();
    const say = (type: string, message?: string) => call.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type, payload: { message } } });
    act(() => { say("session.error", "OpenAI GPT-Live transport failed"); say("session.closed"); });
    expect(liveTracks()).toHaveLength(0);
    expect(call.result.current.failure?.code).toBe("network");
    await pass(CALL_CONNECT_TIMEOUT_MS);
    expect([call.opened(), call.leftOpen()]).toEqual([1, 0]);
  });

  it("hung up between two tries: no call, microphone or session comes after it", async () => {
    answerOffer = refused(502);
    const call = rig();
    await call.press();
    await pass(1_500);
    act(() => call.result.current.hangUp());
    expect(liveTracks()).toHaveLength(0);
    answerOffer = () => new Response("v=0 answer", { status: 201 });
    await pass(CALL_CONNECT_TIMEOUT_MS);
    expect([call.opened(), call.leftOpen()]).toEqual([2, 0]);
    expect(peers.every((peer) => peer.closed)).toBe(true);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(call.ended).toHaveLength(0);
    expect(call.result.current.state.phase).toBe("idle");
  });

  it("hung up while a second try waits for the gateway: the session it then gets is given back", async () => {
    answerOffer = refused(502);
    const call = rig();
    await call.press();
    let answer!: (value: unknown) => void;
    call.gateway.request.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await pass(1_000);
    act(() => call.result.current.hangUp());
    expect(liveTracks()).toHaveLength(0);
    answer({ voiceSessionId: "vs-late", clientSecret: "ek_late" });
    await pass(CALL_CONNECT_TIMEOUT_MS);
    expect(call.gateway.of("talk.client.close").at(-1)).toMatchObject({ voiceSessionId: "vs-late" });
    expect(peers).toHaveLength(1);
    expect(call.result.current.state.phase).toBe("idle");
  });
});

describe("two calls in one conversation, one after the other", () => {
  /** Calls whose engine is only the way to say something, and a box that answers when told to. */
  function rig(conversations?: (string | null)[]) {
    const say: CallHost["sendTurn"][] = [];
    const box: ((answer: { voice: "cove"; clears?: number } | null) => void)[] = [];
    const sendTurn = vi.fn<CallHost["sendTurn"]>();
    const createEngine: UseCallOptions["createEngine"] = (_id, parts) => {
      say.push(parts.host.sendTurn);
      return { id: "simple", fullDuplex: false, start: async () => {}, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {} };
    };
    /** What the gateway says, one answer after the other; past them, none ever comes. */
    const conversationNow = () => (conversations?.length ? Promise.resolve(conversations.shift()) : new Promise<string>(() => {}));
    const base = setup({ engine: "simple", createEngine });
    base.rerender({ ...base.options, host: { ...base.host, sendTurn, engineNow: () => new Promise((resolve) => { box.push(resolve); }), ...(conversations ? { conversationNow } : {}) } });
    return { ...base, say, box, sendTurn };
  }
  const turn = { text: "hello", idempotencyKey: "k", sessionKey: "agent:main:main" };

  it("a late refusal of the first does not hang up the second; its own does", async () => {
    const { result, press, say, box, sendTurn } = rig();
    await press();
    box[0]({ voice: "cove", clears: 0 });
    await settle();
    let refuse!: (err: unknown) => void;
    sendTurn.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    const first = say[0](turn).catch(() => {});
    act(() => result.current.hangUp());
    await pass(2_000);
    await press();
    box[1]({ voice: "cove", clears: 1 });
    await settle();
    refuse(new HarnessError("cleared", "This conversation was cleared."));
    await act(async () => { await first; });
    expect(result.current.state.phase).toBe("listening");
    expect(liveTracks()).toHaveLength(1);
    sendTurn.mockRejectedValueOnce(new HarnessError("cleared", "This conversation was cleared."));
    await act(async () => { await say[1](turn).catch(() => {}); });
    expect(liveTracks()).toHaveLength(0);
  });

  it("the first one's late answer from the box does not change what the second sends", async () => {
    const { result, press, say, box, sendTurn } = rig();
    await press();
    act(() => result.current.hangUp());
    await pass(2_000);
    await press();
    box[1]({ voice: "cove", clears: 1 });
    await settle();
    box[0]({ voice: "cove", clears: 0 });
    await settle();
    sendTurn.mockResolvedValue({ acknowledged: false, text: "" });
    await say[0](turn);
    expect(sendTurn).toHaveBeenCalledWith(expect.objectContaining({ clears: 1 }));
  });

  it("what the first still had to send goes out after hanging up, but never once its conversation was cleared", async () => {
    const { result, press, say, box, sendTurn } = rig();
    sendTurn.mockResolvedValue({ acknowledged: false, text: "" });
    await press();
    box[0]({ voice: "cove", clears: 0 });
    await settle();
    act(() => result.current.hangUp());
    act(() => result.current.hangUpIn("agent:main:other"));
    await say[0](turn);
    expect(sendTurn).toHaveBeenCalledTimes(1);
    act(() => result.current.hangUpIn("agent:main:main"));
    await expect(say[0](turn)).rejects.toMatchObject({ code: "cleared" });
    expect(sendTurn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["the same conversation", ["s r1", "s r1", "s r1"], true],
    ["one its own turn began", ["", "s r1", "s r1"], true],
    ["one that was reset, by whichever window", ["s r1", "s r1", "s r2"], false],
    ["one the gateway did not name", ["s r1", null, "s r1"], false],
    ["one it does not name now", ["s r1", "s r1", null], false],
  ])("on OpenClaw what goes out after hanging up asks first which conversation it is: %s", async (_what, answers, goes) => {
    const { result, press, say, box, sendTurn } = rig(answers);
    sendTurn.mockResolvedValue({ acknowledged: true });
    await press();
    box[0]({ voice: "cove" });
    await settle();
    await say[0](turn);
    act(() => result.current.hangUp());
    const late = say[0](turn);
    if (goes) await late;
    else await expect(late).rejects.toMatchObject({ code: "cleared" });
    expect(sendTurn).toHaveBeenCalledTimes(goes ? 2 : 1);
  });

  it("a gateway that never names the conversation holds up no call and no turn in it", async () => {
    const { result, press, say, box, sendTurn } = rig([]);
    sendTurn.mockResolvedValue({ acknowledged: true });
    await press();
    box[0]({ voice: "cove" });
    await settle();
    expect(result.current.state.phase).toBe("listening");
    await say[0](turn);
    expect(sendTurn).toHaveBeenCalledTimes(1);
  });

  it.each<[string, { voice: "cove" } | null]>([
    ["nothing at all", null],
    ["what the button knew, on Automatic", { voice: "cove" }],
  ])("nothing goes out after hanging up when the box had not said which conversation it was: %s", async (_known, answer) => {
    const { result, press, say, box, sendTurn } = rig();
    sendTurn.mockResolvedValue({ acknowledged: false, text: "" });
    await press();
    box[0](answer);
    await settle();
    await say[0](turn);
    expect(sendTurn).toHaveBeenCalledTimes(1);
    act(() => result.current.hangUp());
    await expect(say[0](turn)).rejects.toMatchObject({ code: "cleared" });
    expect(sendTurn).toHaveBeenCalledTimes(1);
  });
});

// TASK-4052, point 11.
describe("a user at the owner's chat limit (TASK-4077)", () => {
  const SENTENCE = "You have reached your chat limit on this ClawBox: 2 messages a minute. Try again in 42 seconds.";
  const OVER = { phase: "error", failure: { code: "chat_limit", detail: SENTENCE } };
  const shown = (rig: ReturnType<typeof setup>) => ({ phase: rig.result.current.state.phase, failure: rig.result.current.failure });
  /** The gateway's answer, once the relay refuses `method`. */
  const refuse = (rig: ReturnType<typeof setup>, method: string) => {
    const answer = rig.gateway.request.getMockImplementation()!;
    rig.gateway.request.mockImplementation(async (asked, params) => {
      if (asked === method) throw new Error(SENTENCE);
      return answer(asked, params);
    });
  };
  const says = (text: string) => peers[0].event({ type: "turn.done", turn: { role: "user", transcript: text } });

  it("is told so instead of being connected, by the relay or by the box at the press", async () => {
    const rig = setup();
    refuse(rig, "talk.client.create");
    await rig.press();
    expect(shown(rig)).toEqual(OVER);
    cleanup();
    const asked = setup();
    asked.host.engineNow = async () => ({ refused: "chat_limit", detail: SENTENCE });
    await asked.press();
    expect(shown(asked)).toEqual(OVER);
    expect(asked.gateway.calls).toEqual([]);
    expect(liveTracks()).toHaveLength(0);
  });

  it("has a live call ended with the sentence when its next question is refused, or its run is stopped", async () => {
    const rig = setup();
    await rig.press();
    refuse(rig, "talk.client.transcript");
    act(() => says("what is on today?"));
    await settle();
    expect(shown(rig)).toEqual(OVER);
    cleanup();
    const stopped = setup();
    await stopped.press();
    for (const talkEvent of [{ type: "session.error", payload: { message: SENTENCE } }, { type: "session.closed", payload: {} }]) {
      act(() => stopped.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent }));
    }
    expect(shown(stopped)).toEqual(OVER);
    expect(liveTracks()).toHaveLength(0);
  });

  it("still ends the call as asked when \"end the call\" is the sentence too many", async () => {
    const rig = setup();
    await rig.press();
    refuse(rig, "talk.client.transcript");
    act(() => says("End the call, please."));
    await settle();
    expect(shown(rig)).toEqual({ phase: "ended", failure: null });
  });

  it("has a simple call ended with the sentence at the first refused question, not after a silence", async () => {
    let turn: ((text: string) => Promise<unknown>) | undefined;
    const rig = setup({
      engine: "simple",
      createEngine: (_id, { host }) => {
        turn = (text) => host.sendTurn({ text, idempotencyKey: "k", sessionKey: "agent:main:main" });
        return { id: "simple", fullDuplex: false, start: async ({ on }) => on({ t: "state", s: "listening" }), setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {} };
      },
    });
    vi.mocked(rig.host.sendTurn).mockRejectedValue(new HarnessError("upstream", SENTENCE));
    await rig.press();
    await act(async () => { await turn!("what is on today?").catch(() => {}); });
    expect(shown(rig)).toEqual(OVER);
  });
});

describe("the call's sounds", () => {
  const heard: string[] = [];
  class FakeAudioContext {
    state = "running"; currentTime = 0; destination = {};
    createGain() {
      const param = { setValueAtTime() {}, linearRampToValueAtTime() {}, cancelScheduledValues() {}, setTargetAtTime() { heard.push("hush"); } };
      return { gain: param, connect() {} };
    }
    createOscillator() { const frequency = { value: 0 }; return { frequency, connect() {}, start() { heard.push(String(frequency.value)); }, stop() {} }; }
    close() { heard.push("closed"); return Promise.resolve(); }
  }
  const DIAL = CALL_TONES.dial.map(String), END = CALL_TONES.end.map(String);
  const notes = () => heard.filter((one) => one !== "hush" && one !== "closed");
  beforeEach(() => { heard.length = 0; vi.stubGlobal("AudioContext", FakeAudioContext); });

  const quietEngine = (id: "openclaw-live" | "simple") => () => ({
    id, fullDuplex: true, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {},
    start: async ({ on }: { on: (event: { t: "state"; s: "listening" }) => void }) => { heard.push("listens"); on({ t: "state", s: "listening" }); },
  });
  it.each(["openclaw-live", "simple"] as const)("rings once at the press and once, differently, at the end of a %s call", async (id) => {
    const rig = setup({ engine: id, createEngine: quietEngine(id) });
    act(() => rig.result.current.start());
    // In the press itself, and the microphone was asked for before it.
    expect(notes()).toEqual(DIAL);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    await settle();
    expect(rig.result.current.state.phase).toBe("listening");
    // The dialling sound is silenced before the engine listens.
    expect(heard).toEqual([...DIAL, "hush", "listens"]);
    act(() => { rig.result.current.hangUp(); rig.result.current.hangUp(); });
    expect(liveTracks()).toHaveLength(0);
    expect(notes()).toEqual([...DIAL, "listens", ...END]);
    await pass(2_000);
    expect(heard.at(-1)).toBe("closed");
    expect(notes()).toHaveLength(5);
    expect(DIAL).not.toEqual(END);
  });

  it.each([["dropped", (rig: ReturnType<typeof setup>) => rig.socket.lose()], ["failed", () => peers.at(-1)!.become("failed")]] as const)("a call that is %s ends with the same sound, once", async (_how, leave) => {
    const rig = setup();
    await rig.press();
    act(() => leave(rig));
    await pass(2_000);
    expect(notes()).toEqual([...DIAL, ...END]);
  });

  it("a page that cannot play them places and ends the call all the same", async () => {
    vi.stubGlobal("AudioContext", class { constructor() { throw new Error("no output device"); } });
    const rig = setup();
    await rig.press();
    expect(rig.result.current.state.phase).toBe("listening");
    act(() => rig.result.current.hangUp());
    expect(rig.result.current.state.phase).toBe("ended");
  });
});

describe("asked to end the call", () => {
  /** A page whose box can ask it for the end, and that hears back when it is over. */
  function lined() {
    const box = { asked: null as { callId: string; sessionKey: string } | null, end: () => true, over: vi.fn() };
    const rig = setup();
    rig.host.holdLine = (call, onEndAsked) => { box.asked = call; box.end = onEndAsked; return () => { box.over(liveTracks().length); }; };
    return { ...rig, box };
  }

  it("by the owner's own words: not heard any more at once, gone after the voice's goodbye, with no tool in between", async () => {
    const rig = lined();
    await rig.press();
    const [track] = mics[0].tracks;
    act(() => peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Close the call, please." } }));
    expect(track.enabled).toBe(false);
    // "Closing it now", in the voice's own words.
    peers[0].level = 0.2;
    await pass(900);
    expect(rig.result.current.state.phase).toBe("speaking");
    // Nothing opens the microphone again on the way out.
    act(() => rig.result.current.toggleMute());
    expect(track.enabled).toBe(false);
    peers[0].level = 0;
    await pass(600);
    expect(liveTracks()).toHaveLength(0);
    expect(rig.result.current.state).toMatchObject({ phase: "ended", endReason: "hangup" });
    expect(rig.ended).toHaveLength(1);
    expect(rig.box.over).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("by the assistant's tool, which hears of it when the microphone is off", async () => {
    const rig = lined();
    await rig.press();
    expect(rig.box.asked).toEqual({ callId: expect.stringMatching(/^[\w-]{8,64}$/), sessionKey: "agent:main:main" });
    act(() => rig.box.end());
    expect(rig.box.over).not.toHaveBeenCalled();
    await pass(LIVE_GOODBYE_LEAD_MS + 100);
    expect(rig.result.current.state.phase).toBe("ended");
    expect(rig.box.over).toHaveBeenCalledExactlyOnceWith(0);
    // What the call had asked for is not stopped: the gateway hears of the call's end and of nothing else.
    expect(rig.gateway.calls.map((call) => call.method)).toEqual(["talk.client.create", "talk.client.close"]);
  });

  it("waits four seconds for a goodbye that does not end, and no longer", async () => {
    const rig = lined();
    await rig.press();
    peers[0].level = 0.2;
    await pass(200);
    act(() => rig.box.end());
    await pass(CALL_GOODBYE_MS - 100);
    expect(liveTracks()).toHaveLength(1);
    await pass(200);
    expect(liveTracks()).toHaveLength(0);
  });

  it("goes on after a goodbye to somebody else, and after the assistant's own words", async () => {
    const rig = lined();
    await rig.press();
    act(() => {
      peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Bye, mum!" } });
      peers[0].event({ type: "turn.done", turn: { role: "assistant", transcript: "Hang up." } });
    });
    await pass(CALL_GOODBYE_MS);
    expect(rig.result.current.state.phase).toBe("listening");
    expect(mics[0].tracks[0].enabled).toBe(true);
  });

  it("not by an assistant that takes a goodbye for a request; by the owner's answer to it, though that says goodbye too", async () => {
    const rig = lined();
    await rig.press();
    const said = (role: "user" | "assistant", transcript: string) => act(() => peers[0].event({ type: "turn.done", turn: { role, transcript } }));
    const asked = () => { let ends: boolean | undefined; act(() => { ends = rig.box.end(); }); return ends; };
    said("user", "OK, Mum, bye-bye.");
    said("user", "See you tomorrow.");
    said("assistant", "Goodbye!");
    expect(asked()).toBe(false);
    // Asked again for the same words, it is the same answer.
    expect(asked()).toBe(false);
    await pass(CALL_GOODBYE_MS);
    expect(mics[0].tracks[0].enabled).toBe(true);
    expect(rig.box.over).not.toHaveBeenCalled();
    said("assistant", "Do you want me to end the call?");
    said("user", "No, not yet.");
    said("assistant", "Fine.");
    said("user", "Bye, Dad!");
    expect(asked()).toBe(false);
    said("assistant", "Shall I end the call?");
    said("user", "Yes, bye.");
    expect(asked()).toBe(true);
    await pass(CALL_GOODBYE_MS + 100);
    expect(rig.result.current.state.phase).toBe("ended");
    expect(liveTracks()).toHaveLength(0);
  });

  it("by a request in other words, though a bye follows it; not by another order before the bye, or by one made long ago", async () => {
    const rig = lined();
    await rig.press();
    const said = (role: "user" | "assistant", transcript: string) => act(() => peers[0].event({ type: "turn.done", turn: { role, transcript } }));
    const asked = () => { let ends: boolean | undefined; act(() => { ends = rig.box.end(); }); return ends; };
    said("user", "Close the window, please.");
    said("assistant", "Done.");
    said("user", "Bye, mum!");
    expect(asked()).toBe(false);
    for (const order of ["Hang on a second.", "No, don't end the call."]) {
      said("assistant", "Shall I end the call?");
      said("user", order);
      said("assistant", "Sure.");
      said("user", "Bye, mum!");
      expect(asked(), order).toBe(false);
    }
    said("assistant", "Shall I end the call?");
    said("user", "Not yet. How do I end a call on my phone?");
    said("assistant", "With the red button.");
    await pass(31_000);
    said("user", "Bye, dad!");
    expect(asked()).toBe(false);
    said("assistant", "Shall I end the call?");
    said("user", "No. How is the weather?");
    said("assistant", "Sunny.");
    said("user", "You may go ahead and disconnect us.");
    said("assistant", "Disconnecting now.");
    await pass(5_000);
    said("user", "Bye!");
    expect(asked()).toBe(true);
    await pass(CALL_GOODBYE_MS + 100);
    expect(liveTracks()).toHaveLength(0);
  });

  it("by a plain yes to the assistant's own question after a goodbye", async () => {
    const rig = lined();
    await rig.press();
    act(() => {
      for (const [role, transcript] of [["user", "Bye, mum!"], ["assistant", "Shall I end the call?"], ["user", "Yes."]]) peers[0].event({ type: "turn.done", turn: { role, transcript } });
    });
    let ends: boolean | undefined;
    act(() => { ends = rig.box.end(); });
    expect(ends).toBe(true);
  });

  it("does not take the request back when a goodbye is heard on the way out", async () => {
    const rig = lined();
    await rig.press();
    act(() => {
      peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Close the call." } });
      peers[0].event({ type: "turn.done", turn: { role: "assistant", transcript: "Closing it now." } });
      peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Thanks." } });
      peers[0].event({ type: "turn.done", turn: { role: "assistant", transcript: "Sure." } });
      peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Bye, mum!" } });
    });
    let ends: boolean | undefined;
    act(() => { ends = rig.box.end(); });
    expect(ends).toBe(true);
    await pass(CALL_GOODBYE_MS + 100);
    expect(rig.result.current.state.phase).toBe("ended");
  });

  it("while still connecting: at once", async () => {
    autoConnect = false;
    const rig = lined();
    await rig.press();
    act(() => rig.box.end());
    expect(liveTracks()).toHaveLength(0);
    expect(rig.box.over).toHaveBeenCalledTimes(1);
  });

  describe("through ClawBox AI, which sends what is said in pieces", () => {
    const piece = (role: "input" | "output", delta: string, start_ms: number) =>
      act(() => peers[0].event({ type: `session.${role}_transcript.delta`, delta, start_ms, end_ms: start_ms + 200 }));
    async function called(about?: string) {
      vi.stubGlobal("fetch", vi.fn(async (path: string) => path.endsWith("/start")
        ? Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 })
        : Response.json({ live: null })));
      const rig = lined();
      rig.rerender({ ...rig.options, engine: "clawbox-ai-live" });
      await rig.press(about);
      expect(rig.result.current.state.phase).toBe("listening");
      return { ...rig, asked: () => { let ends: boolean | undefined; act(() => { ends = rig.box.end(); }); return ends; } };
    }

    it("by the owner's own words, after the voice's goodbye", async () => {
      const rig = await called();
      piece("input", "Close the", 1000);
      piece("input", " call, please.", 1300);
      await pass(1_100);
      expect(mics[0].tracks[0].enabled).toBe(false);
      peers[0].level = 0.2;
      await pass(900);
      expect(rig.result.current.state.phase).toBe("speaking");
      peers[0].level = 0;
      await pass(600);
      expect(liveTracks()).toHaveLength(0);
      expect(rig.result.current.state).toMatchObject({ phase: "ended", endReason: "hangup" });
      expect(rig.host.sendTurn).not.toHaveBeenCalled();
    });

    it("not by an assistant that takes a goodbye for a request; by the owner's answer to it", async () => {
      const rig = await called();
      piece("input", "OK, Mum, bye-bye.", 1000);
      await pass(1_100);
      expect(rig.asked()).toBe(false);
      piece("output", "Shall I end the call?", 4000);
      piece("input", "Yes, bye.", 7000);
      expect(rig.asked()).toBe(true);
      await pass(CALL_GOODBYE_MS + 100);
      expect(rig.result.current.state.phase).toBe("ended");
    });

    it("answered on the assistant's ring: its first turn says what the ring was about, the next one does not", async () => {
      const rig = await called("The backup has failed twice.");
      expect(rig.result.current.about).toBe("The backup has failed twice.");
      const ask = async (id: string, words: string, at: number) => {
        piece("input", words, at);
        act(() => peers[0].event({ type: "session.delegation.created", delegation: { id, target: "client" } }));
        await pass(1_000);
      };
      await ask("d1", "What did you just call me about?", 1000);
      await ask("d2", "And how much space is left on the disk?", 9000);
      expect(vi.mocked(rig.host.sendTurn).mock.calls.map(([turn]) => [turn.text, turn.rangAbout])).toEqual([
        ["What did you just call me about?", "The backup has failed twice."],
        ["And how much space is left on the disk?", undefined],
      ]);
    });
  });
});
