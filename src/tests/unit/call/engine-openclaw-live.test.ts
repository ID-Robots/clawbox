import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallEvent } from "@/lib/call/engine";
import { createOpenclawLiveEngine, LIVE_LEVEL_POLL_MS, LIVE_SPEAKING_HOLD_MS, liveErrorCode } from "@/lib/call/engine-openclaw-live";
import { gatewayFromSocket } from "@/hooks/useCall";
import { FakeGatewaySocket, FakeMic, FakePeer, fakeTalkGateway } from "@/tests/helpers/fake-call";

/** GPT-Live through OpenClaw, on a fake gateway and a fake SDP answer. */

const KEY = "agent:main:main";

function rig(options: { refuseControl?: boolean; answers?: (() => Response)[]; greeting?: string } = {}) {
  const socket = new FakeGatewaySocket();
  const gateway = fakeTalkGateway(options);
  const peers: FakePeer[] = [];
  const answers = options.answers ?? [];
  const offers: { url: string; init: RequestInit }[] = [];
  const doFetch = vi.fn(async (url: URL | string, init: RequestInit) => {
    offers.push({ url: String(url), init });
    return (answers.shift() ?? (() => new Response("v=0 answer", { status: 201 })))();
  });
  const events: CallEvent[] = [];
  const output = { srcObject: null as unknown, play: vi.fn(async () => {}) };
  const abort = new AbortController();
  const engine = createOpenclawLiveEngine({
    gateway: gatewayFromSocket(socket as unknown as WebSocket, gateway.request),
    voice: "maple",
    greeting: options.greeting ?? "Hallo! Was kann ich für dich tun?",
    createPeer: () => { const peer = new FakePeer(); peers.push(peer); return peer as unknown as RTCPeerConnection; },
    fetch: doFetch as unknown as typeof fetch,
  });
  const mic = new FakeMic();
  const start = () => engine.start({
    sessionKey: KEY, mic: mic as unknown as MediaStream, output: output as unknown as HTMLAudioElement, signal: abort.signal, on: (event) => events.push(event),
  });
  const states = () => events.flatMap((event) => (event.t === "state" ? [event.s] : []));
  const said = () => events.flatMap((event) => (event.t === "transcript" ? [`${event.role}: ${event.text}`] : []));
  return { socket, gateway, peers, offers, events, output, abort, engine, mic, start, states, said };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { location: { href: "https://box.example/", origin: "https://box.example" } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("opening the line", () => {
  it("asks for the owner's model, voice and session, with sound only, and posts the offer with the one-use secret", async () => {
    const call = rig();
    await call.start();
    expect(call.gateway.of("talk.client.create")).toEqual([{
      sessionKey: KEY, provider: "openai", model: "gpt-live-1.1-codex", voice: "maple", mode: "realtime", transport: "webrtc",
      brain: "agent-consult", capabilities: ["voice-transcript", "gateway-control-v1"],
    }]);
    // The gateway refuses an offer with a data channel while it holds the control channel itself.
    expect(call.peers[0].channel).toBeNull();
    expect(call.peers[0].added).toEqual(call.mic.tracks);
    expect(call.offers).toHaveLength(1);
    expect(call.offers[0].url).toBe("https://box.example/plugins/openai/realtime/calls");
    expect(call.offers[0].init.headers).toEqual({ Authorization: "Bearer ek_secret_1", "Content-Type": "application/sdp" });
    expect(call.states()).toEqual(["listening"]);
  });

  it("has the assistant speak first, in the owner's language", async () => {
    const call = rig();
    await call.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.gateway.of("talk.client.say")).toEqual([{ sessionKey: KEY, voiceSessionId: "vs-1", text: "Hallo! Was kann ich für dich tun?" }]);
    expect(call.events).toContainEqual({ t: "greeting", spoken: true });
    // The gateway files this kind of call's transcript itself.
    expect(call.gateway.of("talk.client.transcript")).toEqual([]);
  });

  it("leaves the first word to the owner when the greeting is refused", async () => {
    const call = rig();
    const answer = call.gateway.request.getMockImplementation()!;
    call.gateway.request.mockImplementation(async (method, params) => {
      if (method === "talk.client.say") throw new Error("Realtime voice speech control is not ready");
      return answer(method, params);
    });
    await call.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.events).toContainEqual({ t: "greeting", spoken: false });
    expect(call.states()).toEqual(["listening"]);
  });

  it.each([
    ["the gateway will not hold the control channel", { refuseControl: true }, 1],
    ["the provider refuses an offer without one", { answers: [() => new Response("bad offer", { status: 400 })] }, 2],
  ])("holds the channel itself when %s", async (_why, options, offers) => {
    const call = rig(options);
    await call.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(call.gateway.of("talk.client.create").map((params) => params.capabilities)).toEqual([
      ["voice-transcript", "gateway-control-v1"], ["voice-transcript"],
    ]);
    expect(call.offers).toHaveLength(offers);
    expect(call.peers.at(-1)!.channel).not.toBeNull();
    expect(call.events).toContainEqual({ t: "greeting", spoken: false });
    expect(call.gateway.of("talk.client.say")).toEqual([]);
    // A session that was opened and refused is given back: two is all a connection may have.
    expect(call.gateway.of("talk.client.close")).toHaveLength(offers - 1);
    expect(call.peers.slice(0, -1).every((peer) => peer.closed)).toBe(true);
  });

  it("sends the secret to this ClawBox and nowhere else", async () => {
    const call = rig();
    call.gateway.request.mockResolvedValueOnce({ voiceSessionId: "vs-9", clientSecret: "ek", offerUrl: "https://elsewhere.example/calls" });
    await expect(call.start()).rejects.toMatchObject({ code: "network" });
    expect(call.offers).toEqual([]);
  });

  it.each([
    ['OpenAI "gpt-live-1.1-codex" requires ChatGPT sign-in', undefined, "chatgpt_required"],
    ["Too many active or closing realtime Talk voice sessions", undefined, "busy"],
    ["ChatGPT authentication failed", undefined, "auth_failed"],
    ["", 401, "auth_failed"],
    ["", 429, "busy"],
    ["something else", 502, "network"],
  ])("puts %j (%s) into the owner's words as %s", (message, status, code) => {
    expect(liveErrorCode(message, status)).toBe(code);
  });

  it("rejects with those words when the gateway refuses the call", async () => {
    const call = rig();
    call.gateway.request.mockRejectedValueOnce(new Error('OpenAI "gpt-live-1.1-codex" requires ChatGPT sign-in'));
    await expect(call.start()).rejects.toMatchObject({ code: "chatgpt_required" });
  });
});

describe("while the gateway holds the control channel", () => {
  it("reads what was said off its own session's talk events", async () => {
    const call = rig();
    await call.start();
    const talk = (voiceSessionId: string, type: string, payload: object) => call.socket.frame("talk.event", { voiceSessionId, talkEvent: { type, payload } });
    talk("vs-1", "transcript.done", { role: "user", text: "Колко е часът?" });
    talk("vs-1", "output.text.done", { text: "Шест и десет." });
    talk("vs-other", "output.text.done", { text: "Somebody else's call." });
    talk("vs-1", "transcript.done", { role: "user", text: "   " });
    expect(call.said()).toEqual(["user: Колко е часът?", "assistant: Шест и десет."]);
  });

  it("works while its own conversation's agent does, and not for another's", async () => {
    const call = rig();
    await call.start();
    const agent = (sessionKey: string, stream: string, data: object) => call.socket.frame("agent", { sessionKey, stream, data });
    agent("agent:main:other", "lifecycle", { phase: "start" });
    agent("agent:main:other", "tool", { name: "bash" });
    expect(call.states()).toEqual(["listening"]);
    agent(KEY, "lifecycle", { phase: "start" });
    call.socket.frame("chat", { sessionKey: "agent:main:other", state: "final" });
    expect(call.states()).toEqual(["listening", "working"]);
    call.socket.frame("chat", { sessionKey: KEY, state: "final" });
    expect(call.states()).toEqual(["listening", "working", "listening"]);
  });

  it("ends when the provider does, and with the reason when it gave one a moment before", async () => {
    const quiet = rig();
    await quiet.start();
    quiet.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type: "session.closed", payload: {} } });
    expect(quiet.events.at(-1)).toEqual({ t: "closed" });

    const loud = rig();
    await loud.start();
    // An error alone does not end a session.
    loud.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type: "session.error", payload: { message: "ChatGPT authentication failed" } } });
    expect(loud.events.some((event) => event.t === "error")).toBe(false);
    loud.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type: "session.closed", payload: {} } });
    expect(loud.events.at(-1)).toMatchObject({ t: "error", code: "auth_failed" });
  });
});

describe("while the page holds the control channel", () => {
  it("files every finished sentence under the call, in order", async () => {
    const call = rig({ refuseControl: true });
    await call.start();
    const [peer] = call.peers;
    peer.event({ type: "turn.done", turn: { role: "user", transcript: "Hello" } });
    peer.event({ type: "turn.delta", turn: { role: "assistant", transcript: "Hi" } });
    peer.event({ type: "turn.done", turn: { role: "assistant", transcript: "Hi there" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.gateway.of("talk.client.transcript").map(({ entryId, role, text, voiceSessionId }) => [entryId, role, text, voiceSessionId])).toEqual([
      ["e1", "user", "Hello", "vs-1"], ["e2", "assistant", "Hi there", "vs-1"],
    ]);
    expect(call.said()).toEqual(["user: Hello", "assistant: Hi there"]);
  });

  it("works from a delegation to its answer, and passes on how long the call has been", async () => {
    const call = rig({ refuseControl: true });
    await call.start();
    const [peer] = call.peers;
    peer.event({ type: "delegation.created", item: { target: "client" } });
    peer.event({ type: "delegation.context.appended" });
    peer.event({ type: "session.usage.updated", usage: { audio_duration_ms: 15_200 } });
    expect(call.states()).toEqual(["listening", "working", "listening"]);
    expect(call.events).toContainEqual({ t: "usage", seconds: 15 });
  });

  it("ends the call when the transcript cannot be saved", async () => {
    const call = rig({ refuseControl: true });
    await call.start();
    call.gateway.request.mockRejectedValueOnce(new Error("Request timeout"));
    call.peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Hello" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.events.at(-1)).toMatchObject({ t: "error", code: "network" });
  });

  it("says goodbye only after the sentences still on their way", async () => {
    const call = rig({ refuseControl: true });
    await call.start();
    let saved!: () => void;
    call.gateway.request.mockImplementationOnce(() => new Promise((resolve) => { saved = () => resolve({ ok: true }); }));
    call.peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Bye" } });
    const stopped = call.engine.stop("hangup");
    // What the engine opened is closed at once all the same.
    expect(call.peers[0].closed).toBe(true);
    expect(call.peers[0].channel!.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(call.gateway.of("talk.client.close")).toEqual([]);
    saved();
    await stopped;
    expect(call.gateway.of("talk.client.close")).toEqual([{ sessionKey: KEY, voiceSessionId: "vs-1" }]);
  });
});

describe("speaking", () => {
  it("follows the sound: at once above the level, back after 400 ms below it", async () => {
    const call = rig();
    await call.start();
    const [peer] = call.peers;
    peer.level = 0.2;
    await vi.advanceTimersByTimeAsync(LIVE_LEVEL_POLL_MS);
    expect(call.states()).toEqual(["listening", "speaking"]);
    expect(call.engine.outputLevel()).toBe(0.2);
    peer.level = 0;
    await vi.advanceTimersByTimeAsync(LIVE_SPEAKING_HOLD_MS - LIVE_LEVEL_POLL_MS);
    expect(call.states()).toEqual(["listening", "speaking"]);
    await vi.advanceTimersByTimeAsync(LIVE_LEVEL_POLL_MS * 2);
    expect(call.states()).toEqual(["listening", "speaking", "listening"]);
  });

  it("goes back to work, not to listening, when it said 'let me look'", async () => {
    const call = rig();
    await call.start();
    call.socket.frame("agent", { sessionKey: KEY, stream: "tool", data: { name: "bash" } });
    call.peers[0].level = 0.2;
    await vi.advanceTimersByTimeAsync(LIVE_LEVEL_POLL_MS);
    call.peers[0].level = 0;
    await vi.advanceTimersByTimeAsync(LIVE_SPEAKING_HOLD_MS + LIVE_LEVEL_POLL_MS * 2);
    expect(call.states()).toEqual(["listening", "working", "speaking", "working"]);
  });
});

describe("stopping", () => {
  it("is done once, however often it is asked, and nothing is heard of the call again", async () => {
    const call = rig();
    await call.start();
    await vi.advanceTimersByTimeAsync(0);
    const before = call.events.length;
    await Promise.all([call.engine.stop("hangup"), call.engine.stop("error")]);
    call.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type: "session.closed", payload: {} } });
    call.peers[0].level = 1;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.events).toHaveLength(before);
    expect(call.gateway.of("talk.client.close")).toHaveLength(1);
    // The microphone is the shell's.
    expect(call.mic.tracks[0].readyState).toBe("live");
  });
});
