import { createRequire } from "module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallEvent } from "@/lib/call/engine";
import { createOpenclawLiveEngine, inPieces, LIVE_GOODBYE_LEAD_MS, LIVE_LEVEL_POLL_MS, LIVE_SPEAKING_HOLD_MS, liveErrorCode } from "@/lib/call/engine-openclaw-live";
import { gatewayFromSocket } from "@/hooks/useCall";
import { FakeGatewaySocket, FakeMic, FakePeer, fakeTalkGateway } from "@/tests/helpers/fake-call";

/** GPT-Live through OpenClaw, on a fake gateway and a fake SDP answer. */

const KEY = "agent:main:main";

function rig(options: { answers?: (() => Response)[]; sessionKey?: string } = {}) {
  const socket = new FakeGatewaySocket();
  const gateway = fakeTalkGateway();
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
    createPeer: () => { const peer = new FakePeer(); peers.push(peer); return peer as unknown as RTCPeerConnection; },
    fetch: doFetch as unknown as typeof fetch,
  });
  const mic = new FakeMic();
  const start = (opening?: string, openingInChat?: boolean, greeting?: string) => engine.start({
    opening, openingInChat, greeting,
    sessionKey: options.sessionKey ?? KEY, mic: mic as unknown as MediaStream, output: output as unknown as HTMLAudioElement, signal: abort.signal, on: (event) => events.push(event),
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

it("hands the voice a result in pieces of 500 bytes, whole characters and all (TASK-4112)", () => {
  const text = "Готово: 進捗 90 %. 🎉 ".repeat(60);
  const pieces = inPieces(text);
  expect(pieces.join("")).toBe(text);
  expect(Math.max(...pieces.map((piece) => new TextEncoder().encode(piece).length))).toBeLessThanOrEqual(500);
  expect(pieces.length).toBeGreaterThan(3);
});

describe("opening the line", () => {
  it("asks for the owner's model, voice and session, holds the control channel itself, and posts the offer with the one-use secret", async () => {
    const call = rig();
    await call.start();
    expect(call.gateway.of("talk.client.create")).toEqual([{
      sessionKey: KEY, provider: "openai", model: "gpt-live-1.1-codex", voice: "maple", mode: "realtime", transport: "webrtc",
      brain: "agent-consult", capabilities: ["voice-transcript"],
    }]);
    expect(call.peers[0].channel).not.toBeNull();
    expect(call.peers[0].added).toEqual(call.mic.tracks);
    expect(call.offers).toHaveLength(1);
    expect(call.offers[0].url).toBe("https://box.example/plugins/openai/realtime/calls");
    expect(call.offers[0].init.headers).toEqual({ Authorization: "Bearer ek_secret_1", "Content-Type": "application/sdp" });
    expect(call.states()).toEqual(["listening"]);
  });

  it("asks for nothing that a user's relay would leave out or refuse (TASK-4077)", async () => {
    const relay = createRequire(import.meta.url)("../../../../scripts/gateway-user-relay.js") as {
      createRelayState(username: string): unknown;
      filterClientFrame(state: unknown, frame: unknown): { toGateway?: { params: unknown } };
      filterGatewayFrame(state: unknown, frame: unknown): unknown;
    };
    const state = relay.createRelayState("alice");
    const call = rig({ sessionKey: "agent:main:clawbox-user-alice" });
    const answer = call.gateway.request.getMockImplementation()!;
    let id = 0;
    call.gateway.request.mockImplementation(async (method, params) => {
      const frame = { type: "req", id: `r${++id}`, method, params };
      expect(relay.filterClientFrame(state, frame).toGateway, method).toEqual(frame);
      const payload = await answer(method, params);
      relay.filterGatewayFrame(state, { type: "res", id: frame.id, ok: true, payload });
      return payload;
    });
    await call.start();
    call.peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "hello" } });
    await call.engine.stop("hangup");
    expect(call.gateway.calls.map(({ method }) => method)).toEqual(["talk.client.create", "talk.client.transcript", "talk.client.close"]);
  });

  it("leaves the first word to the owner", async () => {
    const call = rig();
    await call.start();
    expect(call.events).toContainEqual({ t: "greeting", spoken: false });
    expect(call.gateway.of("talk.client.say")).toEqual([]);
    expect(call.gateway.of("talk.client.transcript")).toEqual([]);
  });

  it("files what the assistant rang about as the first line of this conversation, for the agent behind the voice", async () => {
    const call = rig();
    await call.start("The backup has failed twice.");
    await vi.advanceTimersByTimeAsync(0);
    expect(call.gateway.of("talk.client.transcript")).toMatchObject([{ sessionKey: KEY, voiceSessionId: "vs-1", role: "assistant", text: "The backup has failed twice." }]);
    // A write that fails is no reason to end the call.
    const refused = rig();
    refused.gateway.request.mockImplementation(async (method: string) => {
      if (method === "talk.client.transcript") throw new Error("refused");
      return { voiceSessionId: "vs-1", clientSecret: "ek" };
    });
    await refused.start("The backup has failed twice.");
    await vi.advanceTimersByTimeAsync(0);
    expect(refused.events.filter((event) => event.t === "error")).toEqual([]);
    // In the main one the box has put it.
    const main = rig();
    await main.start("The backup has failed twice.", true);
    await vi.advanceTimersByTimeAsync(0);
    expect(main.gateway.of("talk.client.transcript")).toEqual([]);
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
    ["You have reached your chat limit on this ClawBox: 2 messages a minute. Try again in 42 seconds.", undefined, "chat_limit"],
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

describe("a session closed while it is being set up", () => {
  const event = (type: string, message?: string) => ({ voiceSessionId: "vs-1", talkEvent: { type, payload: { message } } });

  it.each([
    ["the reason it gave", "ChatGPT authentication failed", { t: "error", code: "auth_failed", detail: "ChatGPT authentication failed" }],
    ["no reason", undefined, { t: "error", code: "network", detail: "session.closed" }],
  ])("is told at once, with %s, and once", async (_what, message, told) => {
    let answer!: (response: Response) => void;
    const call = rig({ answers: [() => new Promise((resolve) => { answer = resolve; }) as unknown as Response] });
    const started = call.start().then(() => "listening", (err) => err);
    await vi.advanceTimersByTimeAsync(0);
    expect(call.offers).toHaveLength(1);
    if (message) call.socket.frame("talk.event", event("session.error", message));
    call.socket.frame("talk.event", event("session.closed"));
    // The offer is still unanswered.
    expect(call.events).toEqual([told]);
    call.peers[0].channel!.onclose?.();
    call.socket.frame("talk.event", event("session.closed"));
    expect(call.events).toEqual([told]);
    answer(new Response("v=0 answer", { status: 201 }));
    expect(await started).toMatchObject({ code: told.code });
    expect(call.events).toEqual([told]);
  });
});

describe("events of the gateway", () => {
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

describe("events of the provider", () => {
  it("ends when its channel drops without a word, and our own goodbye is not one", async () => {
    const call = rig();
    await call.start();
    const { channel } = call.peers[0];
    channel!.onclose?.();
    expect(call.events.at(-1)).toEqual({ t: "closed" });

    const hungUp = rig();
    await hungUp.start();
    await hungUp.engine.stop("hangup");
    expect(hungUp.peers[0].channel!.onclose).toBeNull();
  });

  it("files every finished sentence under the call, in order", async () => {
    const call = rig();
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
    const call = rig();
    await call.start();
    const [peer] = call.peers;
    peer.event({ type: "delegation.created", item: { target: "client" } });
    peer.event({ type: "delegation.context.appended" });
    peer.event({ type: "session.usage.updated", usage: { audio_duration_ms: 15_200 } });
    expect(call.states()).toEqual(["listening", "working", "listening"]);
    expect(call.events).toContainEqual({ t: "usage", seconds: 15 });
  });

  it("ends the call when the transcript cannot be saved", async () => {
    const call = rig();
    await call.start();
    call.gateway.request.mockRejectedValueOnce(new Error("Request timeout"));
    call.peers[0].event({ type: "turn.done", turn: { role: "user", transcript: "Hello" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(call.events.at(-1)).toMatchObject({ t: "error", code: "network" });
  });

  it("says goodbye only after the sentences still on their way", async () => {
    const call = rig();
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

describe("the first line (TASK-4243)", () => {
  const HI = "Hi, Ivan! I'm listening.";
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** A call that is up, with what its page has told the voice. */
  async function placed({ slow = 0, opening }: { slow?: number; opening?: string } = {}) {
    const call = rig();
    const sent: { type: string; channel: string; content: { text: string }[] }[] = [];
    const starting = call.start(opening, undefined, opening ? undefined : HI);
    await pass(0);
    const peer = call.peers[0];
    Object.assign(peer.channel!, { send: (raw: string) => { sent.push(JSON.parse(raw)); } });
    if (slow) {
      const now = peer.getStats.bind(peer);
      peer.getStats = async () => { const taken = await now(); await new Promise((r) => { setTimeout(r, slow); }); return taken; };
    }
    await starting;
    const hears = (text: string) => peer.event({ type: "input_transcript.added", item: { text } });
    const greetings = () => sent.filter((event) => event.content[0].text.includes(JSON.stringify(HI)));
    return { ...call, peer, sent, hears, greetings, track: call.mic.tracks[0] };
  }

  it("is given to the voice once, to be said, however often the line says that it is open", async () => {
    const call = await placed();
    expect(call.events).toContainEqual({ t: "greeting", spoken: true });
    expect(call.sent).toEqual([]);
    await pass(1_000);
    expect(call.sent).toEqual([{ type: "session.context.append", channel: "speakable", content: [{ type: "input_text", text: expect.stringMatching(/^You speak first/) }] }]);
    expect(call.greetings()).toHaveLength(1);
    call.peer.connect();
    await pass(30_000);
    expect(call.sent).toHaveLength(1);
  });

  it.each([[0, 0], [0, 650], [30, 680], [820, 300]])("is not said to an owner who was first (a reading takes %i ms, they begin at %i ms)", async (slow, begins) => {
    const call = await placed({ slow });
    await pass(begins);
    call.peer.microphone = 0.2;
    await pass(3_000);
    call.peer.microphone = 0;
    await pass(1_000);
    call.hears(" What is on today?");
    await pass(30_000);
    expect(call.sent).toEqual([]);
    expect(call.track.enabled).toBe(true);
  });

  it.each(["input_transcript.added", "output_transcript.added"])("is not said once there are words (%s)", async (type) => {
    const call = await placed();
    call.peer.event({ type, item: { text: " " } });
    call.peer.event({ type, item: { text: " Hello" } });
    await pass(30_000);
    expect(call.sent).toEqual([]);
  });

  it("is not said beside what the assistant rang for, nor in a call that is over before it", async () => {
    const rang = await placed({ opening: "The backup has failed twice." });
    const over = await placed();
    void over.engine.stop("paused");
    await pass(30_000);
    expect([...rang.sent, ...over.sent]).toEqual([]);
  });

  it("does not reach the provider through the microphone, which is the owner's again right after it", async () => {
    const call = await placed();
    call.hears(" "); // nobody has said anything
    await pass(2_000);
    expect(call.track.enabled).toBe(true); // given to the voice, and not heard yet
    call.peer.level = 0.3;
    call.peer.microphone = 0.2; // the loudspeaker
    await pass(200);
    expect(call.track.enabled).toBe(false);
    call.peer.level = 0;
    call.peer.microphone = 0;
    await pass(600);
    expect(call.track.enabled).toBe(true);
    call.peer.level = 0.3; // any later answer
    await pass(1_000);
    expect(call.track.enabled).toBe(true);
  });

  it.each([1_000, 1_900])("leaves the microphone to an owner who begins %i ms after the line opened, before the voice does and without a word written down yet", async (begins) => {
    const call = await placed();
    await pass(begins);
    expect(call.greetings()).toHaveLength(1);
    call.peer.microphone = 0.2;
    await pass(2_000 - begins);
    call.peer.level = 0.3;
    for (let ms = 0; ms < 2_000; ms += 50) {
      await pass(50);
      expect(call.track.enabled).toBe(true);
    }
    await pass(30_000);
    expect(call.sent).toHaveLength(1);
  });

  it("leaves the microphone on where the readings are too slow to say who began first", async () => {
    const call = await placed({ slow: 2_000 });
    await pass(2_700); // the last reading is under way, and has not heard them
    call.peer.microphone = 0.2;
    await pass(100);
    expect(call.greetings()).toHaveLength(1);
    await pass(1_100);
    call.peer.level = 0.3;
    for (let ms = 0; ms < 5_000; ms += 50) {
      await pass(50);
      expect(call.track.enabled).toBe(true);
    }
  });

  it("leaves a muted microphone off", async () => {
    const call = await placed();
    await pass(1_000);
    call.peer.level = 0.3;
    await pass(200);
    call.track.enabled = false; // as the page does it
    call.engine.setMuted(true);
    call.peer.level = 0;
    await pass(1_000);
    expect(call.track.enabled).toBe(false);
  });

  it("comes before what the assistant finished during a pause", async () => {
    const call = await placed();
    call.engine.tell!("The report is ready.");
    await pass(2_500); // as long as the voice takes to begin
    expect(call.sent).toHaveLength(1);
    call.peer.level = 0.3;
    await pass(1_500);
    expect(call.sent).toHaveLength(1);
    call.peer.level = 0;
    await pass(1_000);
    expect(call.sent.slice(1).map((event) => [event.channel, event.content[0].text])).toEqual([["speakable", expect.stringContaining("The report is ready.")]]);
  });

  it.each([30, 120, 820, 3_000])("is said once to an owner who is silent when every reading takes %i ms", async (slow) => {
    const call = await placed({ slow });
    await pass(9_000);
    expect(call.greetings()).toHaveLength(1);
    await pass(30_000);
    expect(call.sent).toHaveLength(1);
    expect(call.track.enabled).toBe(true);
  });

  it("is the owner's when the browser never says whether they speak", async () => {
    const call = await placed({ slow: 1e9 });
    await pass(30_000);
    expect(call.sent).toEqual([]);
    expect(call.events.filter((event) => event.t === "greeting").at(-1)).toEqual({ t: "greeting", spoken: false });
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

describe("the goodbye", () => {
  it("lets the voice finish what it says to the request, and no longer", async () => {
    const call = rig();
    await call.start();
    let over = false;
    void call.engine.goodbye!("").then(() => { over = true; });
    await vi.advanceTimersByTimeAsync(600);
    call.peers[0].level = 0.2;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(over).toBe(false);
    call.peers[0].level = 0;
    await vi.advanceTimersByTimeAsync(LIVE_SPEAKING_HOLD_MS + 3 * LIVE_LEVEL_POLL_MS);
    expect(over).toBe(true);
  });

  it("does not wait for a voice that says nothing", async () => {
    const call = rig();
    await call.start();
    let over = false;
    void call.engine.goodbye!("").then(() => { over = true; });
    await vi.advanceTimersByTimeAsync(LIVE_GOODBYE_LEAD_MS + LIVE_LEVEL_POLL_MS);
    expect(over).toBe(true);
  });
});
