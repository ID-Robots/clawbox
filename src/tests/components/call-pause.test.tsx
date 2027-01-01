import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gatewayFromSocket, useCall, type CallHost, type UseCallOptions } from "@/hooks/useCall";
import { CALL_CONNECT_TIMEOUT_MS, CALL_GOODBYE_MS, CALL_MAX_MS, CALL_PAUSE_MAX_MS } from "@/lib/call/call-state";
import type { CallEngineId, CallTurn, CallTurnAnswer } from "@/lib/call/engine";
import { createOpenclawLiveEngine } from "@/lib/call/engine-openclaw-live";
import { createClawboxAiLiveEngine } from "@/lib/call/engine-clawbox-ai-live";
import { createSimpleCallEngine, type SimpleCallMedia } from "@/lib/call/engine-simple";
import type { EndedCall } from "@/lib/call/ended-call";
import { HarnessError } from "@/lib/harness/transport";
import { FakeGatewaySocket, FakeMic, FakePeer, fakeTalkGateway } from "@/tests/helpers/fake-call";

/**
 * A pause (TASK-4112), over the shell and the REAL engines: a paused call sends
 * no sound and no word anywhere, whoever paused it, and goes on in the same
 * conversation with what the assistant did meanwhile.
 */

const KEY = "agent:main:main";
const ENGINES: readonly CallEngineId[] = ["openclaw-live", "clawbox-ai-live", "simple"];

const mics: FakeMic[] = [];
const tracks = () => mics.flatMap((mic) => mic.tracks);
const open = () => tracks().filter((track) => track.readyState === "live");
/** A track that is live and on is one whose sound goes out. */
const sending = () => open().filter((track) => track.enabled);
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const lastWord = () => pass(CALL_GOODBYE_MS + 100);

/** One call on one engine, with what its owner, its provider and its assistant can do. */
function call(id: CallEngineId, overrides: Partial<UseCallOptions> = {}) {
  let socket = new FakeGatewaySocket();
  const gateway = fakeTalkGateway();
  const peers: (FakePeer & { sent: Record<string, unknown>[] })[] = [];
  const requests: { url: string; body: string }[] = [];
  const heard: string[] = [];
  const turns: CallTurn[] = [];
  const answers: ((answer: CallTurnAnswer | Promise<never>) => void)[] = [];
  const ended: EndedCall[] = [];
  const silences: [string, number][] = [];
  let finishPlaying = () => {};
  let onLevel: ((rms: number, at: number) => void) | null = null;
  let recorded = 0;
  let clock = 0;
  let ids = 0;
  let runs = 0;
  let pauseAsked = () => false;
  const clips = new Map<Blob, string>();
  const spoken: string[] = [];
  let voice = Promise.resolve();
  let starting = Promise.resolve();
  let playing = Promise.resolve();

  const doFetch = (async (url: URL | string, init?: RequestInit) => {
    const path = String(url);
    requests.push({ url: path, body: typeof init?.body === "string" ? init.body : "" });
    if (path.endsWith("/clawbox-ai/start")) return Response.json({ id: `lc_${++ids}`, sdp: "v=0 answer" }, { status: 201 });
    if (path.includes("/clawbox-ai/state")) return Response.json({ live: null });
    if (path.endsWith("/chat/transcribe")) return Response.json({ text: heard.shift() ?? "" });
    if (path.endsWith("/tts/speak")) {
      await voice;
      const clip = new Blob(["voice"]);
      clips.set(clip, (JSON.parse(String(init?.body)) as { text: string }).text);
      return { ok: true, status: 200, blob: async () => clip };
    }
    return path.startsWith("/setup-api") ? Response.json({}) : new Response("v=0 answer", { status: 201 });
  }) as typeof fetch;
  const createPeer = () => {
    const peer = Object.assign(new FakePeer(), { sent: [] as Record<string, unknown>[], localDescription: { sdp: "v=0 offer" } });
    const channel = peer.createDataChannel.bind(peer);
    peer.createDataChannel = (label: string) => Object.assign(channel(label), { send: (raw: string) => { peer.sent.push(JSON.parse(raw)); } });
    peers.push(peer);
    return peer as unknown as RTCPeerConnection;
  };
  const media: SimpleCallMedia = {
    watchLevel: (_mic, listener) => { onLevel = listener; return () => { onLevel = null; }; },
    record: () => { recorded++; return { finish: async () => new Blob(["utterance"]), discard: () => {} }; },
    play: async (_output, clip, _signal, _onLevel, onBegin) => { await starting; onBegin?.(); spoken.push(clips.get(clip)!); await playing; },
  };
  let boxSays: ReturnType<NonNullable<CallHost["engineNow"]>> = Promise.resolve(null);
  const host: CallHost = {
    sessionKey: () => KEY,
    engineNow: () => boxSays,
    socket: () => (id === "openclaw-live" ? socket as unknown as WebSocket : null),
    request: gateway.request,
    sendTurn: (turn) => { turns.push(turn); return new Promise((resolve) => { answers.push(resolve); }); },
    holdLine: (_call, _onEndAsked, onPauseAsked) => { pauseAsked = onPauseAsked; return () => {}; },
    onEnded: (one) => ended.push(one),
    onSilence: (key, minutes) => silences.push([key, minutes]),
  };
  const options: UseCallOptions = {
    allowed: true, engine: id, voice: "cove", host, pausedWord: "Paused",
    createEngine: (_id, { gateway: line, voice, host: { sendTurn } }) => {
      const parts = { gateway: line, sendTurn, newId: () => `turn-${++ids}`, fetch: doFetch };
      if (id === "openclaw-live") return createOpenclawLiveEngine({ gateway: line!, voice, createPeer, fetch: doFetch });
      return id === "simple" ? createSimpleCallEngine({ ...parts, media }) : createClawboxAiLiveEngine({ ...parts, createPeer });
    },
    ...overrides,
  };
  const hook = renderHook((props: UseCallOptions) => useCall(props), { initialProps: options });
  const now = () => hook.result.current;
  const level = async (rms: number, ms: number) => {
    await act(async () => { for (let t = 0; t < ms; t += 20) onLevel?.(rms, clock += 20); });
    await pass(0);
  };
  const run = (data: object, stream = "lifecycle", nr: number | string = runs) => act(() => socket.frame("agent", { sessionKey: KEY, runId: typeof nr === "string" ? nr : `talk-realtime-consult-${nr}`, stream, data }));
  /** The microphone is this loud from now on, for a live engine; the simple one measures it itself. */
  const microphone = (rms: number) => { if (peers.length) peers.at(-1)!.microphone = rms; };

  return {
    host, turns, ended, silences, gateway, peers, now, spoken,
    change: (silenceMinutes: number) => hook.rerender({ ...options, silenceMinutes }),
    /** What the box answers a call that is being placed. */
    boxSays: (answer: typeof boxSays) => { boxSays = answer; },
    /** The assistant's own voice, from now until it is silent again. */
    speaks: async (on: boolean) => {
      if (id !== "simple") peers.at(-1)!.level = on ? 0.2 : 0;
      else if (on) playing = new Promise((resolve) => { finishPlaying = resolve; });
      else finishPlaying();
      await pass(0);
    },
    /** A loud room for this long, and what the transcription makes of it. */
    noise: async (written: string, ms = 2_000) => {
      microphone(0.0005); await pass(1_200);
      microphone(0.1);
      if (id === "simple") { heard.push(written); await level(0.0005, 1_200); await level(0.1, ms); }
      await pass(ms);
      microphone(0.0005);
      if (id === "simple") await level(0.0005, 800);
      if (id === "openclaw-live") act(() => peers.at(-1)!.event({ type: "turn.done", turn: { role: "user", transcript: written } }));
      if (id === "clawbox-ai-live") act(() => peers.at(-1)!.event({ type: "session.input_transcript.delta", delta: written, start_ms: clock += 5_000, end_ms: clock }));
      await pass(0);
    },
    /** Somebody begins to speak, and the words are not there yet. */
    begins: async () => {
      microphone(0.0005); await pass(1_200);
      microphone(0.1);
      if (id === "simple") { await level(0.0005, 1_200); await level(0.1, 1_000); }
      await pass(1_000);
    },
    finishes: async (text: string) => {
      microphone(0.0005);
      if (id === "simple") { heard.push(text); await level(0.0005, 800); await pass(0); }
      else if (id === "openclaw-live") act(() => peers.at(-1)!.event({ type: "turn.done", turn: { role: "user", transcript: text } }));
      else act(() => peers.at(-1)!.event({ type: "session.input_transcript.delta", delta: text, start_ms: clock += 5_000, end_ms: clock }));
      await pass(0);
    },
    /** Something else runs in the same conversation: a schedule, say. */
    elsewhere: () => run({ phase: "start" }, "lifecycle", "schedule-1"),
    /** A run of the call's that is over, and nobody says with what. */
    endsWordless: () => run({ phase: "end" }),
    /** The first words of its answer are there, and it works on. */
    answersPartly: () => act(() => socket.frame("chat", { sessionKey: KEY, runId: `talk-realtime-consult-${runs}`, state: "delta", message: { role: "assistant", content: [{ type: "text", text: "They" }] } })),
    delegates: () => act(() => peers.at(-1)!.event({ type: "delegation.created" })),
    /** The box's own voice is slow: to make a clip, to begin with it, or to come to its end. */
    slowVoice: (what: "making" | "starting" | "saying" | null) => {
      voice = what === "making" ? new Promise(() => {}) : Promise.resolve();
      starting = what === "starting" ? new Promise(() => {}) : Promise.resolve();
      playing = what === "saying" ? new Promise(() => {}) : Promise.resolve();
    },
    phase: () => now().state.phase,
    press: async (about?: string) => { act(() => now().start(about)); await pass(0); },
    pause: () => act(() => now().pause()),
    /** The assistant's own way, `call_pause`. */
    pauseByTool: () => { let taken = false; act(() => { taken = pauseAsked(); }); return taken; },
    goOn: async () => { act(() => now().resume()); await pass(300); },
    signOut: () => hook.rerender({ ...options, allowed: false }),
    /** The owner says a whole sentence, to whatever still hears it. */
    say: async (text: string) => {
      const peer = peers.at(-1);
      if (id === "openclaw-live") act(() => peer!.event({ type: "turn.done", turn: { role: "user", transcript: text } }));
      else if (id === "clawbox-ai-live") {
        const start_ms = clock += 5_000;
        act(() => peer!.event({ type: "session.input_transcript.delta", delta: text, start_ms, end_ms: start_ms + 200 }));
        await pass(1_100);
      } else {
        heard.push(text);
        await level(0.0005, 1_200);
        await level(0.1, 1_000);
        await level(0.0005, 800);
      }
      await pass(0);
    },
    /** Or stops in the middle of one. */
    hesitate: async (begun: string, gap: number, last: string, handedOver: boolean) => {
      const hear = (delta: string, start_ms: number) => act(() => peers.at(-1)!.event({ type: "session.input_transcript.delta", delta, start_ms, end_ms: clock = start_ms + 300 }));
      hear(begun, clock + 5_000);
      if (handedOver) act(() => peers.at(-1)!.event({ type: "session.delegation.created", delegation: { id: "begun", target: "client" } }));
      await pass(gap);
      hear(last, clock + gap);
    },
    /** What was just said is work for the assistant. */
    handOver: async () => {
      runs++;
      if (id === "openclaw-live") run({ phase: "start" });
      if (id === "clawbox-ai-live") act(() => peers.at(-1)!.event({ type: "session.delegation.created", delegation: { id: `d${runs}`, target: "client" } }));
      await pass(1_000);
    },
    /** And it says something on the way. */
    stillWorks: () => { if (id === "openclaw-live") run({ text: "Looking" }, "assistant"); },
    /** And its answer, to the last question unless it is said to which. */
    answer: async (text: string, nr = runs) => {
      if (id === "openclaw-live") run({ phase: "end", terminalReply: { text } }, "lifecycle", nr);
      else act(() => answers.shift()!({ acknowledged: false, text }));
      await pass(0);
    },
    /** Or it is not taken at all. */
    refuse: async (why: string | Error) => {
      if (id === "openclaw-live") act(() => socket.frame("chat", { sessionKey: KEY, runId: `talk-realtime-consult-${runs}`, state: "error", errorMessage: String(why) }));
      else act(() => answers.shift()!(Promise.reject(typeof why === "string" ? new Error(why) : why)));
      await pass(0);
    },
    /** What the page has put into the conversation. */
    inChat: () => (id === "openclaw-live" ? gateway.of("talk.client.transcript").map((row) => row.text as string) : turns.map((turn) => turn.text)),
    /** What the voice of the call that is up was given to say. */
    told: () => (id === "simple"
      ? requests.filter(({ url }) => url.endsWith("/tts/speak")).map(({ body }) => (JSON.parse(body) as { text: string }).text)
      : peers.at(-1)!.sent.flatMap((event) => (event.channel === "speakable" ? [(event.content as { text: string }[])[0].text] : event.type === "session.commentary.append" ? [String(event.content)] : []))),
    /** Every way sound or words could leave the page. */
    traffic: () => ({ recorded, transcribed: requests.filter(({ url }) => url.endsWith("/chat/transcribe")).length, lines: peers.filter((peer) => !peer.closed).length }),
    /** The other side gives up on a session nobody speaks in, and the chat's gateway line is a new one. */
    providerCloses: () => {
      act(() => {
        for (const peer of peers) { peer.event({ type: "session.closed" }); peer.channel?.onclose?.(); peer.become("failed"); }
        socket.lose();
      });
      socket = new FakeGatewaySocket();
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  mics.length = 0;
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  vi.stubGlobal("MediaRecorder", class {});
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => { const mic = new FakeMic(); mics.push(mic); return mic; } }, configurable: true });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

/** TASK-4243. The assistant speaks first: once for each line that comes up, in the words for it. */
describe.each(ENGINES)("the first line of a %s call", (id) => {
  let count = 0;
  const greeting = (resumed: boolean, name = "nobody") => `${resumed ? "Back" : "New"} ${++count}, ${name}.`;
  const rigUp = () => { count = 0; const rig = call(id, { greeting }); rig.boxSays(Promise.resolve({ voice: "cove", callerName: "Ivan" })); return rig; };
  const greetings = (rig: ReturnType<typeof call>) => (id === "simple"
    ? rig.spoken
    : rig.peers.flatMap((peer) => peer.sent.flatMap((event) => /You speak first[^"]*: "([^"]*)"/.exec(JSON.stringify(event).replaceAll('\\"', '"'))?.slice(1) ?? [])));

  it("is said once in a new call and once after each pause, never at the pause itself", async () => {
    const rig = rigUp();
    await rig.press();
    await pass(2_000);
    expect(greetings(rig)).toEqual(["New 1, Ivan."]);
    expect(rig.now().sayHello).toBe(false);
    await rig.say("My train leaves at nine.");
    await rig.handOver();
    await rig.answer("Noted: nine.");
    await pass(2_000);
    for (const said of ["Back 2, Ivan.", "Back 3, Ivan."]) {
      const before = greetings(rig).length;
      rig.pause();
      await pass(10_000);
      expect(greetings(rig)).toHaveLength(before);
      await rig.goOn();
      // The browser says it twice.
      if (id !== "simple") act(() => rig.peers.at(-1)!.connect());
      await pass(10_000);
      expect(greetings(rig).slice(before).filter((line) => line !== "Noted: nine.")).toEqual([said]);
    }
    expect(rig.inChat()).toEqual(["My train leaves at nine."]);
  });

  it.runIf(id !== "simple")("is said in both in a browser that needs a while for every reading of the level", async () => {
    const now = FakePeer.prototype.getStats;
    const slow = vi.spyOn(FakePeer.prototype, "getStats").mockImplementation(async function (this: FakePeer) {
      const taken = await now.call(this);
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      return taken;
    });
    const rig = rigUp();
    await rig.press();
    await pass(10_000);
    expect(greetings(rig)).toEqual(["New 1, Ivan."]);
    rig.pause();
    await pass(1_000);
    await rig.goOn();
    act(() => rig.peers.at(-1)!.connect());
    await pass(10_000);
    expect(greetings(rig)).toEqual(["New 1, Ivan.", "Back 2, Ivan."]);
    slow.mockRestore();
  });

  it("is not said while the call connects, nor in one that did not start", async () => {
    const rig = rigUp();
    rig.boxSays(new Promise(() => {}));
    await rig.press();
    await pass(10_000);
    expect(rig.phase()).toBe("connecting");
    await pass(CALL_CONNECT_TIMEOUT_MS);
    expect(rig.phase()).not.toBe("listening");
    expect(greetings(rig)).toEqual([]);
  });

  it("is not said in a call the assistant rang for: that opens with its reason", async () => {
    const rig = rigUp();
    await rig.press("The backup has failed twice.");
    await pass(5_000);
    expect(greetings(rig)).toEqual(id === "simple" ? ["The backup has failed twice."] : []);
    expect(count).toBe(0);
    rig.pause();
    await rig.goOn();
    await pass(5_000);
    expect(greetings(rig).at(-1)).toBe("Back 1, Ivan.");
  });
});

describe.each(ENGINES)("a pause of a %s call", (id) => {
  const placed = async (overrides?: Partial<UseCallOptions>) => { const rig = call(id, overrides); await rig.press(); expect(rig.phase()).toBe("listening"); return rig; };

  it.each([
    ["the button", null],
    ["English", "Can you put the conversation on pause?"],
    ["Bulgarian", "Изчакай малко."],
    ["German", "Kannst du das Gespräch kurz pausieren?"],
    ["Japanese", "通話を一時停止してください。"],
  ])("is reached by %s: silent at once, the microphone let go, the call still there", async (_way, words) => {
    const rig = await placed();
    if (words) await rig.say(words); else rig.pause();
    expect(rig.phase()).toBe("paused");
    expect(sending()).toHaveLength(0);
    await lastWord();
    expect(rig.phase()).toBe("paused");
    expect(open()).toHaveLength(0);
    expect(rig.traffic().lines).toBe(0);
    expect(rig.ended).toEqual([]);
    // A request to pause is no question for the assistant.
    expect(rig.turns).toEqual([]);
  });

  // Without a full stop too: the words before a silence are another utterance.
  it.each(["I understand.", "I understand", "Tell me about the pause"])("is reached by a request of its own after a silence, whatever was said before it: %s", async (before) => {
    const rig = await placed();
    await rig.say(before);
    // The simple engine hears nobody while an answer is owed.
    if (id === "simple") await rig.answer("Yes?");
    await pass(5_000);
    expect(rig.phase()).toBe("listening");
    const asked = rig.turns.length;
    await rig.say("Pause.");
    expect(rig.phase()).toBe("paused");
    await rig.handOver();
    await lastWord();
    expect(rig.turns).toHaveLength(asked);
    expect(open()).toHaveLength(0);
  });

  it.each(["What does the pause button do?", "Филмът е на пауза.", "Nach der Pause rufe ich Anna an.", "動画が一時停止しています。"])("is not reached by a sentence that only mentions one: %s", async (words) => {
    const rig = await placed();
    await rig.say(words);
    await lastWord();
    expect(rig.phase()).not.toBe("paused");
    expect(sending()).toHaveLength(1);
  });

  // A speaker hesitates: the page hears one sentence in two pieces, and the voice may hand over the first by itself.
  it.runIf(id === "clawbox-ai-live").each([
    ["The video is on", " pause.", 1_100, false], ["He said:", " pause.", 1_100, false], ["How do you spell the word", " pause?", 1_100, false],
    ["The video is on", " pause.", 1_100, true], ["Видеото е на", " пауза.", 2_000, true], ["Das Video ist auf", " Pause.", 2_900, false],
    ["Das Video ist auf", " Pause.", 1_100, true], ["動画は", "一時停止。", 1_100, true],
  ])("is not reached by the last word of one either: %s … %s", async (begun, last, gap, handedOver) => {
    const rig = await placed();
    await rig.hesitate(begun, gap, last, handedOver);
    await pass(1_100);
    await lastWord();
    expect(rig.phase()).not.toBe("paused");
    expect(sending()).toHaveLength(1);
    // Nor is the assistant asked whether it was meant: one did pause then.
    expect(rig.turns).toHaveLength(handedOver ? 1 : 0);
  });

  // Handed over is finished, though it is written down without its full stop.
  it.runIf(id === "clawbox-ai-live").each([
    ["Look up the opening hours", " Pause.", 1_500], ["Look up the opening hours", " Pause.", 2_000], ["Look up the opening hours", " Pause.", 2_999],
    ["Виж работното време", " Изчакай малко.", 2_000], ["Such die Öffnungszeiten heraus", " Pause.", 2_000], ["営業時間を調べて", "一時停止して。", 2_000], ["look up the opening hours", " wait a moment", 2_000],
  ])("is reached while the assistant works on what was handed over: %s … %s after %i ms", async (begun, last, gap) => {
    const rig = await placed();
    await rig.hesitate(begun, gap, last, true);
    await pass(1_100);
    expect(rig.phase()).toBe("paused");
    await lastWord();
    expect(open()).toHaveLength(0);
    await rig.answer("They open at ten.");
    expect(rig.turns.map((turn) => turn.text)).toEqual([begun]);
    await rig.goOn();
    expect(rig.told().join("")).toContain("They open at ten.");
  });

  it.runIf(id === "clawbox-ai-live")("is not the only wish heard then: the end of the call is too", async () => {
    const rig = await placed();
    await rig.hesitate("Look up the opening hours", 2_000, " End the call.", true);
    await pass(1_100);
    await lastWord();
    expect(rig.phase()).toBe("ended");
    expect(open()).toHaveLength(0);
  });

  it.runIf(id === "clawbox-ai-live")("is reached by a sentence behind one that has gone out", async () => {
    const rig = await placed();
    await rig.hesitate("What time is it?", 700, " Pause.", true);
    await rig.handOver();
    expect(rig.phase()).toBe("paused");
    expect(rig.turns.map((turn) => turn.text)).toEqual(["What time is it?"]);
  });

  it.runIf(id === "clawbox-ai-live")("lets the question right before it go out", async () => {
    const rig = await placed();
    await rig.hesitate("Look up the opening hours.", 1_200, " Pause.", false);
    await rig.handOver();
    expect(rig.phase()).toBe("paused");
    expect(rig.turns.map((turn) => turn.text)).toEqual(["Look up the opening hours."]);
  });

  it("hears nothing and says nothing; what the assistant did meanwhile is told once the call goes on", async () => {
    const rig = await placed();
    await rig.say("Check whether the backup has run.");
    await rig.handOver();
    const before = rig.inChat();
    expect(before).toHaveLength(1);
    rig.pause();
    const quiet = rig.traffic();
    await rig.say("Mum, the dinner is in the oven.");
    await rig.handOver();
    await rig.answer("The backup ran at **two**. It is complete. It took nine minutes. All of it is on the disk.");
    await pass(60_000);
    expect(rig.inChat()).toEqual(before);
    expect(rig.traffic()).toEqual(quiet);
    expect(open()).toHaveLength(0);
    expect(rig.told()).toEqual([]);

    await rig.goOn();
    expect(rig.phase()).not.toBe("paused");
    const told = rig.told().join("");
    expect(told).toContain("The backup ran at two. It is complete.");
    // The voice that reads out what it is given gets two sentences; a live one is asked for no more.
    if (id === "simple") expect(told).toBe("The backup ran at two. It is complete.");
    else expect(told).toContain("in one or two short sentences");
    await pass(5_000);
    expect(rig.told().join("")).toBe(told);
    expect(rig.inChat()).toEqual(before);
  });

  it("goes on in the same conversation, though the provider has closed the session meanwhile", async () => {
    const rig = await placed();
    const { startedAt } = rig.now().state;
    await rig.say("My train leaves at nine.");
    await rig.handOver();
    await rig.answer("Noted: nine.");
    await pass(2_000);
    rig.pause();
    await pass(1_000);
    if (id !== "simple") rig.providerCloses();
    await pass(CALL_PAUSE_MAX_MS - 60_000);
    expect(rig.phase()).toBe("paused");

    await rig.goOn();
    expect(rig.phase()).toBe("listening");
    expect(sending()).toHaveLength(1);
    expect(rig.now().state.startedAt).toBe(startedAt);
    expect(rig.now().sayHello).toBe(false);
    if (id === "openclaw-live") {
      // The gateway gives a new session the conversation's latest lines by itself.
      expect(rig.gateway.of("talk.client.create").map((asked) => asked.sessionKey)).toEqual([KEY, KEY]);
      const order = rig.gateway.calls.map(({ method }) => method).filter((method) => /create|close/.test(method));
      expect(order).toEqual(["talk.client.create", "talk.client.close", "talk.client.create"]);
    }
    if (id === "clawbox-ai-live") {
      expect(rig.peers).toHaveLength(2);
      expect(rig.peers[1].sent).toEqual([expect.objectContaining({ type: "session.thinking.append", delegation_id: null, content: expect.stringContaining("User: My train leaves at nine.") })]);
    }
    await rig.say("Which train did I mean?");
    await rig.handOver();
    if (id !== "openclaw-live") expect(rig.turns.map((turn) => [turn.sessionKey, turn.text])).toEqual([[KEY, "My train leaves at nine."], [KEY, "Which train did I mean?"]]);
    act(() => rig.now().hangUp());
    expect(open()).toHaveLength(0);
    // One call, and one card with all of it.
    expect(rig.ended).toHaveLength(1);
    expect(rig.ended[0].lines.filter((line) => line.role === "user").map((line) => line.text)).toEqual(["My train leaves at nine.", "Which train did I mean?"]);
    // The rows of the last session alone are not the call's transcript.
    expect(rig.ended[0].voiceSessionId).toBeNull();
  });

  it("left open ends the call after 30 minutes, with its card, and no microphone comes back", async () => {
    const rig = await placed();
    rig.pause();
    await pass(CALL_PAUSE_MAX_MS - 1);
    expect(rig.phase()).toBe("paused");
    await pass(1);
    expect(rig.now().state).toMatchObject({ phase: "ended", endReason: "pause_limit" });
    expect(rig.ended).toEqual([expect.objectContaining({ sessionKey: KEY, pausedOut: true })]);
    await rig.goOn();
    await pass(CALL_PAUSE_MAX_MS);
    expect(mics).toHaveLength(1);
    expect(open()).toHaveLength(0);
    expect(rig.ended).toHaveLength(1);
  });

  it.each<[string, (rig: ReturnType<typeof call>) => void]>([
    ["hanging up", (rig) => rig.now().hangUp()],
    ["the page going away", () => window.dispatchEvent(new Event("pagehide"))],
    ["signing out", (rig) => rig.signOut()],
    ["its conversation being deleted", (rig) => rig.now().hangUpIn(KEY)],
  ])("is over at once by %s, also while its last word is said and while it connects again", async (_way, leave) => {
    for (const when of ["last word", "paused", "connecting"] as const) {
      const rig = await placed();
      if (when === "last word") await rig.say("Pause."); else rig.pause();
      if (when === "connecting") act(() => rig.now().resume());
      act(() => leave(rig));
      // Granted only now, the new microphone is let go as it comes.
      if (when === "connecting") await pass(0);
      expect(open(), when).toHaveLength(0);
      expect(rig.phase(), when).toBe("ended");
      await pass(CALL_PAUSE_MAX_MS);
      expect(open(), when).toHaveLength(0);
      expect(rig.traffic().lines, when).toBe(0);
      expect(rig.ended, when).toHaveLength(1);
      cleanup();
    }
  });

  it("by the assistant's tool: its own \"it is paused\" is no news afterwards, a later result is", async () => {
    const rig = await placed();
    await rig.say("There is somebody at the door, let us stop here for a moment.");
    await rig.handOver();
    expect(rig.pauseByTool()).toBe(true);
    expect(rig.phase()).toBe("paused");
    await lastWord();
    await rig.answer("Okay, it is paused.");
    await rig.goOn();
    expect(rig.told().join("")).not.toContain("it is paused");

    await rig.say("Look up the opening hours, and let us stop here meanwhile.");
    await rig.handOver();
    expect(rig.pauseByTool()).toBe(true);
    await lastWord();
    await pass(30_000);
    await rig.answer("They open at ten.");
    expect(rig.told().join("")).not.toContain("They open at ten.");
    await rig.goOn();
    expect(rig.told().join("")).toContain("They open at ten.");
  });

  const quicker: [string, (rig: ReturnType<typeof call>) => unknown][] = [
    ["the button", (rig) => rig.pause()],
    ["words", (rig) => rig.say("Pause.")],
  ];
  // `simple` hears nobody while the assistant works.
  it.each(id === "simple" ? quicker.slice(0, 1) : quicker)("by %s, a moment before the assistant's tool: its own \"it is paused\" is no news then either", async (_way, pauseIt) => {
    const rig = await placed();
    await rig.say("There is somebody at the door, let us stop here for a moment.");
    await rig.handOver();
    await pauseIt(rig);
    expect(rig.phase()).toBe("paused");
    await lastWord();
    expect(rig.pauseByTool()).toBe(true);
    await rig.answer("Okay, it is paused. They open at ten.", 1);
    await rig.goOn();
    await pass(5_000);
    expect(rig.told().join("")).not.toContain("it is paused");
    expect(rig.told().join("")).toContain("They open at ten.");
  });

  it.each([["by the button again", true], ["by the tool itself", false]])("by the assistant's tool, for work from before an earlier pause, and %s: its own \"it is paused\" is no news either", async (_way, pressed) => {
    const rig = await placed();
    await rig.say("Look up the opening hours, and let us stop here meanwhile.");
    await rig.handOver();
    rig.pause();
    await lastWord();
    await rig.goOn();
    rig.stillWorks();
    if (pressed) rig.pause();
    expect(rig.pauseByTool()).toBe(true);
    await lastWord();
    expect(rig.phase()).toBe("paused");
    await rig.answer("Okay, it is paused. They open at ten.", 1);
    await rig.goOn();
    await pass(5_000);
    expect(rig.told().join("")).not.toContain("it is paused");
    expect(rig.told().join("").split("They open at ten.")).toHaveLength(2);
  });

  it.each([
    ["while the last word is said", 100, "They open at ten."],
    ["5 s later", 5_000, "They open at ten."],
    ["19 s later", 19_000, "They open at ten."],
    ["21 s later", 21_000, "They open at ten."],
    ["behind the confirmation", 5_000, "Okay. The call is paused. Press Continue when you're ready. They open at ten."],
    ["about another pause", 5_000, "They open at ten, the lunch break is paused."],
    ["behind two courtesies", 5_000, "Of course! Got it. The call is paused. They open at ten."],
  ])("by the assistant's tool, while it works: the result that comes %s is told once the call goes on", async (_when, after, answer) => {
    const rig = await placed();
    await rig.say("Look up the opening hours, and let us stop here meanwhile.");
    await rig.handOver();
    expect(rig.pauseByTool()).toBe(true);
    await pass(after);
    await rig.answer(answer);
    expect(rig.told().join("")).not.toContain("They open at ten");
    await lastWord();
    expect(rig.phase()).toBe("paused");
    await rig.goOn();
    const told = rig.told().join("");
    expect(told).toContain("They open at ten");
    expect(told).not.toContain("press Continue");
    expect(told).not.toContain("call is paused.");
  });

  // The phone was in a pocket: the chat has another line to its gateway by the time the answer comes.
  it.each([["the button"], ["the assistant's tool"]])("by %s: a result that comes on the chat's next line is told too, once", async (way) => {
    const rig = await placed();
    await rig.say("Wann ist die Pause der Konferenz?");
    await rig.handOver();
    if (way === "the button") rig.pause(); else rig.pauseByTool();
    await lastWord();
    rig.providerCloses();
    await pass(100);
    // About a break, and not about this call.
    await rig.answer("Die Pause ist jetzt.");
    expect(rig.told().join("")).not.toContain("Pause ist jetzt");
    await rig.goOn();
    expect(rig.told().join("").split("Die Pause ist jetzt.")).toHaveLength(2);
  });

  it("twice while the same work goes on: its result is told once", async () => {
    const rig = await placed();
    await rig.say("Look up the opening hours.");
    await rig.handOver();
    for (let i = 0; i < 2; i++) {
      rig.pause();
      await lastWord();
      if (i) await rig.answer("They open at ten.");
      await rig.goOn();
      if (!i) rig.stillWorks();
    }
    expect(rig.told().join("").split("They open at ten.")).toHaveLength(2);
  });

  it("twice, and the same work ends only after the second Continue: its result is told once", async () => {
    const rig = await placed();
    await rig.say("Look up the opening hours.");
    await rig.handOver();
    for (let i = 0; i < 2; i++) {
      rig.pause();
      await lastWord();
      await rig.goOn();
      rig.stillWorks();
    }
    await rig.answer("They open at ten.");
    await pass(5_000);
    expect(rig.told().join("").split("They open at ten.")).toHaveLength(2);
  });

  it("twice, with a question before each: two answers in the same words are both told", async () => {
    const rig = await placed();
    await rig.say("When does the library open?");
    await rig.handOver();
    rig.pause();
    await lastWord();
    await rig.goOn();
    rig.stillWorks();
    await rig.say("When does the museum open?");
    await rig.handOver();
    rig.pause();
    await lastWord();
    await rig.answer("Ten o'clock.", 1);
    await rig.answer("Ten o'clock.");
    await rig.goOn();
    await pass(5_000);
    expect(rig.told().join("").split("Ten o'clock.")).toHaveLength(3);
  });

  it.runIf(id === "simple")("an answer in the words of an earlier one is on the screen too, and one that was there before the pause is not there twice", async () => {
    const rig = await placed();
    await rig.say("When does the library open?");
    await rig.handOver();
    await rig.answer("They open at ten.");
    await pass(2_000);
    await rig.say("When does the museum open?");
    await rig.handOver();
    rig.pause();
    await rig.answer("They open at ten.");
    await rig.goOn();
    await pass(2_000);
    rig.slowVoice("making");
    await rig.say("And the pool?");
    await rig.handOver();
    await rig.answer("They open at ten.");
    // Twice, before its sound has come.
    for (const what of ["making", null] as const) {
      rig.pause();
      rig.slowVoice(what);
      await rig.goOn();
      await pass(2_000);
    }
    expect(rig.spoken).toEqual(["They open at ten.", "They open at ten.", "They open at ten."]);
    act(() => rig.now().hangUp());
    expect(rig.ended[0].lines.map((line) => line.text)).toEqual(["When does the library open?", "When does the museum open?", "And the pool?"].flatMap((asked) => [asked, "They open at ten."]));
  });

  it.each<[string, (rig: ReturnType<typeof call>) => unknown]>([
    ["the button", (rig) => rig.pause()],
    ["words", (rig) => rig.say("Pause.")],
    ["the assistant's tool", (rig) => rig.pauseByTool()],
  ])("by %s just before the call's own time is up: only the pause's limit ends it", async (_way, pauseIt) => {
    const rig = await placed();
    // Late enough for the time to run out while the last word is said; a sentence itself takes some of it.
    await pass(CALL_MAX_MS - (id === "simple" ? 3_500 : id === "clawbox-ai-live" ? 1_600 : 500));
    await pauseIt(rig);
    expect(rig.phase()).toBe("paused");
    await pass(CALL_GOODBYE_MS);
    expect(rig.phase()).toBe("paused");
    expect(open()).toHaveLength(0);
    await pass(CALL_PAUSE_MAX_MS);
    expect(rig.now().state).toMatchObject({ phase: "ended", endReason: "pause_limit" });
    expect(rig.ended).toEqual([expect.objectContaining({ pausedOut: true })]);
  });

  // OpenClaw's gateway takes that engine's questions itself.
  it.skipIf(id === "openclaw-live")("by the button stays, though the question before it was over the owner's chat limit: that is told afterwards", async () => {
    const rig = await placed();
    await rig.say("Check whether the backup has run.");
    await rig.handOver();
    await rig.pause();
    await rig.refuse("You have reached your chat limit on this ClawBox: 2 messages a minute. Try again in 42 seconds.");
    expect(rig.phase()).toBe("paused");
    await rig.goOn();
    expect(rig.told().join("")).toContain("your chat limit");
    expect(rig.told().join("")).not.toContain("could not take this request");
  });

  it.each<[string, (rig: ReturnType<typeof call>) => unknown]>([
    ["during it", async (rig) => { rig.pause(); await pass(5_000); }],
    ["while its last word is said", (rig) => rig.pauseByTool()],
  ])("says afterwards that a request did not work when it failed %s", async (_when, pauseIt) => {
    const rig = await placed({ requestFailed: "Das ging leider nicht." });
    await rig.say("Check whether the backup has run.");
    await rig.handOver();
    await pauseIt(rig);
    await rig.refuse("Failed to fetch");
    expect(rig.phase()).toBe("paused");
    await lastWord();
    expect(rig.told().join("")).not.toContain("ging leider nicht");
    await rig.goOn();
    await pass(5_000);
    expect(rig.told().join("").split("Das ging leider nicht.")).toHaveLength(2);
  });

  it.skipIf(id === "openclaw-live")("is over, with nothing told, when the box says that the conversation of a question was cleared", async () => {
    const rig = await placed();
    await rig.say("Check whether the backup has run.");
    await rig.handOver();
    rig.pause();
    await rig.refuse(new HarnessError("cleared", "This conversation was cleared."));
    expect(rig.phase()).toBe("ended");
    await rig.goOn();
    expect(rig.told()).toEqual([]);
  });

  it.runIf(id === "simple").each<["making" | "starting" | "saying", string[]]>([
    ["making", ["They open at ten.", "It costs nine euros."]],
    // Handed to the browser, which has not begun to play it.
    ["starting", ["They open at ten.", "It costs nine euros."]],
    // Heard in part: not said again.
    ["saying", ["It costs nine euros."]],
  ])("again before all the answers are said (%s the first): the rest follow after the next Continue, once", async (first, rest) => {
    const rig = await placed();
    await rig.say("When does the museum open?");
    rig.pause();
    await rig.goOn();
    await rig.say("And what does it cost?");
    rig.pause();
    await rig.answer("They open at ten.");
    await rig.answer("It costs nine euros.");
    rig.slowVoice(first);
    await rig.goOn();
    const before = rig.spoken.length;
    expect(before).toBe(first === "saying" ? 1 : 0);
    rig.pause();
    await pass(5_000);
    rig.slowVoice(null);
    await rig.goOn();
    await pass(5_000);
    expect(rig.spoken.slice(before)).toEqual(rest);
    act(() => rig.now().hangUp());
    expect(rig.ended[0].lines.filter((line) => line.role === "assistant").map((line) => line.text)).toEqual(["They open at ten.", "It costs nine euros."]);
  });

  it.runIf(id === "simple").each<["making" | "starting" | "saying", string[]]>([
    ["making", ["They open at ten."]],
    ["starting", ["They open at ten."]],
    ["saying", []],
  ])("over an answer to a question of just now (%s it): said after Continue unless it was heard, and written down once", async (stage, said) => {
    const rig = await placed();
    rig.slowVoice(stage);
    await rig.say("When does the museum open?");
    await rig.answer("They open at ten.");
    const before = rig.spoken.length;
    rig.pause();
    await pass(5_000);
    rig.slowVoice(null);
    await rig.goOn();
    await pass(5_000);
    expect(rig.spoken.slice(before)).toEqual(said);
    act(() => rig.now().hangUp());
    expect(rig.ended[0].lines.map((line) => line.text)).toEqual(["When does the museum open?", "They open at ten."]);
  });

  it.runIf(id !== "openclaw-live")("that the assistant made is not told as news, even when its \"Paused.\" comes only after a second pause", async () => {
    const rig = await placed();
    await rig.say("Could you hold on for me while I get the door");
    await rig.handOver();
    expect(rig.turns).toHaveLength(1);
    expect(rig.pauseByTool()).toBe(true);
    await lastWord();
    await rig.goOn();
    rig.pause();
    const before = rig.told();
    await rig.answer("Paused.");
    await rig.goOn();
    await pass(5_000);
    expect(rig.told()).toEqual(before);
  });

  it.runIf(id === "simple")("a tap that skips an answer before its first sound leaves it on the screen, and it is not said later", async () => {
    const rig = await placed();
    await rig.say("When does the museum open?");
    rig.pause();
    await rig.answer("They open at ten.");
    rig.slowVoice("making");
    await rig.goOn();
    act(() => rig.now().interrupt());
    rig.slowVoice(null);
    rig.pause();
    await rig.goOn();
    await pass(5_000);
    expect(rig.spoken).toEqual([]);
    act(() => rig.now().hangUp());
    expect(rig.ended[0].lines.map((line) => line.text)).toEqual(["When does the museum open?", "They open at ten."]);
  });

  describe("and its conversation", () => {
    /** Named as OpenClaw's gateway does, or counted as Hermes' box does. */
    const named = async (then: string | null | undefined, clears?: number) => {
      const rig = call(id);
      const box = { name: then, clears };
      rig.host.conversationNow = async () => box.name;
      rig.host.engineNow = async () => ({ voice: "cove", clears: box.clears });
      await rig.press();
      await rig.say("My train leaves at nine.");
      await rig.handOver();
      return { rig, box };
    };

    it.each<[string, { name?: string; clears?: number }, { name?: string; clears?: number }]>([
      ["OpenClaw", { name: "s r1" }, { name: "s r2" }],
      ["Hermes", { clears: 0 }, { clears: 1 }],
    ])("was reset meanwhile, on %s: Continue ends the call, opens nothing and tells nothing", async (_harness, then, today) => {
      const { rig, box } = await named(then.name, then.clears);
      rig.pause();
      await rig.answer("Noted: nine.");
      const { traffic, peers, told } = rig;
      Object.assign(box, today);
      await rig.goOn();
      await pass(10_000);
      expect(rig.phase()).not.toBe("listening");
      expect(rig.ended).toHaveLength(1);
      expect(rig.now().failure).toBeNull();
      expect(open()).toHaveLength(0);
      expect(peers).toHaveLength(id === "simple" ? 0 : 1);
      expect(traffic().lines).toBe(0);
      expect(rig.gateway.of("talk.client.create")).toHaveLength(id === "openclaw-live" ? 1 : 0);
      expect(told()).toEqual([]);
    });

    it.each<[string, string | null | undefined, string | null | undefined]>([
      ["is the same", "s r1", "s r1"],
      ["was not known at the pause", null, "s r1"],
      ["is not known now", "s r1", null],
      ["is not known now, for the gateway is away", "s r1", undefined],
      ["was only begun by what was said last", " ", "s r1"],
    ])("%s: the call goes on", async (_what, then, today) => {
      const { rig, box } = await named(then);
      rig.pause();
      await rig.answer("Noted: nine.");
      box.name = today;
      await rig.goOn();
      expect(sending()).toHaveLength(1);
      expect(rig.ended).toEqual([]);
      expect(rig.told().join("")).toContain("Noted: nine.");
    });

    it("was begun by the call itself, long before the pause: the call goes on, and a later reset is still seen", async () => {
      const { rig, box } = await named(" ");
      box.name = "s r1";
      rig.pause();
      await rig.goOn();
      expect(rig.ended).toEqual([]);
      rig.pause();
      box.name = "s r2";
      await rig.goOn();
      expect(rig.ended).toHaveLength(1);
    });

    it("is one the gateway never names: that holds Continue up for a few seconds at most", async () => {
      const { rig } = await named("s r1");
      rig.pause();
      rig.host.conversationNow = () => new Promise(() => {});
      await rig.goOn();
      await pass(5_000);
      expect(rig.ended).toEqual([]);
      expect(sending()).toHaveLength(1);
      expect(rig.phase()).not.toBe("connecting");
    });
  });

  // The simple engine hears nobody while an answer is owed: there only the button pauses.
  it.skipIf(id === "simple")("keeps an answer that comes while its last word is still being said", async () => {
    const rig = await placed();
    await rig.say("Check whether the backup has run.");
    await rig.handOver();
    await rig.say("Pause.");
    expect(rig.phase()).toBe("paused");
    expect(open()).toHaveLength(1);
    await rig.answer("The backup ran at two.");
    expect(rig.told()).toEqual([]);
    await lastWord();
    expect(open()).toHaveLength(0);
    await rig.goOn();
    expect(rig.told().join("")).toContain("The backup ran at two.");
  });

  it.skipIf(id !== "clawbox-ai-live")("says the assistant's own words as the last one, and does not take the next answer for them", async () => {
    const rig = await placed();
    await rig.say("There is somebody at the door, let us stop here for a moment.");
    await rig.handOver();
    await rig.say("And check the backup.");
    await rig.handOver();
    expect(rig.pauseByTool()).toBe(true);
    await rig.answer("Okay, it is paused.");
    expect(rig.told()).toEqual(["Okay, it is paused."]);
    await lastWord();
    await rig.answer("The backup ran at two.");
    await rig.goOn();
    expect(rig.told().join("")).toContain("The backup ran at two.");
  });

  it("can be ended while its last word is still being said, and gives each part of the call its full time", async () => {
    const rig = await placed();
    await pass(CALL_MAX_MS - 60_000);
    await rig.say("Pause.");
    expect(rig.phase()).toBe("paused");
    await rig.goOn();
    await pass(1_000);
    expect(rig.phase()).toBe("listening");
    expect(sending()).toHaveLength(1);
    expect(open()).toHaveLength(1);
    await pass(CALL_MAX_MS - 60_000);
    expect(rig.phase()).toBe("listening");
    // The first pause's own limit does not count against the second.
    rig.pause();
    await pass(CALL_PAUSE_MAX_MS - 1_000);
    expect(rig.phase()).toBe("paused");
  });
});

/** A forgotten call (TASK-4114): it pauses by itself once its owner has said nothing for as long as they set. */
describe.each(ENGINES)("a silent %s call", (id) => {
  const MINUTE = 60_000;
  const placed = async (silenceMinutes = 5) => { const rig = call(id, { silenceMinutes }); await rig.press(); expect(rig.phase()).toBe("listening"); return rig; };
  type Rig = Awaited<ReturnType<typeof placed>>;
  const isOver = (rig: Rig, minutes = 5) => {
    expect(rig.phase()).toBe("paused");
    expect(rig.now().pausesSoon).toBe(false);
    expect(open()).toHaveLength(0);
    expect(rig.traffic().lines).toBe(0);
    expect(rig.silences).toEqual([[KEY, minutes]]);
    expect(rig.ended).toEqual([]);
  };

  it.each([5, 10])("shows a sign and then pauses after %i minutes, says nothing, and goes on with one press", async (minutes) => {
    const rig = await placed(minutes);
    await pass(minutes * MINUTE - 32_000);
    expect(rig.now().pausesSoon).toBe(false);
    await pass(3_000);
    expect(rig.now().pausesSoon).toBe(true);
    await pass(27_000);
    expect(rig.phase()).toBe("listening");
    await pass(3_000);
    isOver(rig, minutes);
    expect(rig.told()).toEqual([]);
    expect(rig.turns).toEqual([]);
    await rig.goOn();
    expect(rig.phase()).toBe("listening");
    expect(sending()).toHaveLength(1);
    await pass(minutes * MINUTE + 1_000);
    expect(rig.phase()).toBe("paused");
    expect(rig.silences).toHaveLength(2);
  });

  it("is over after 30 minutes as any pause is", async () => {
    const rig = await placed();
    await pass(5 * MINUTE + 1_000);
    isOver(rig);
    await pass(CALL_PAUSE_MAX_MS);
    expect(rig.now().state).toMatchObject({ phase: "ended", endReason: "pause_limit" });
    expect(rig.ended).toEqual([expect.objectContaining({ pausedOut: true })]);
  });

  it("never pauses with the setting off, and a choice made meanwhile counts from then on", async () => {
    const rig = await placed(0);
    await pass(20 * MINUTE);
    expect(rig.phase()).toBe("listening");
    expect(rig.now().pausesSoon).toBe(false);
    rig.change(5);
    await pass(4 * MINUTE);
    expect(rig.now().pausesSoon).toBe(false);
    await pass(MINUTE + 2_000);
    isOver(rig);
  });

  it("counts neither the work the owner waits for nor the answer: the count begins after it", async () => {
    const rig = await placed();
    await rig.speaks(true);
    await rig.say("When do they open?");
    await rig.speaks(false);
    if (id === "simple") await rig.speaks(true);
    await rig.handOver();
    // As long as each engine waits for an answer.
    await pass(id === "simple" ? 115_000 : 4.8 * MINUTE);
    expect(rig.phase()).toBe("working");
    await rig.answer("They open at ten.");
    if (id !== "simple") await rig.speaks(true);
    await pass(6 * MINUTE);
    expect(rig.phase()).toBe("speaking");
    expect(rig.now().pausesSoon).toBe(false);
    await rig.speaks(false);
    await pass(5 * MINUTE - 5_000);
    expect(rig.phase()).toBe("listening");
    await pass(8_000);
    isOver(rig);
  });

  it("waits for work from before a pause too, once the call goes on", async () => {
    const rig = await placed();
    await rig.say("When do they open?");
    await rig.handOver();
    rig.pause();
    await pass(1_000);
    await rig.goOn();
    await pass(7 * MINUTE);
    expect(rig.phase()).toBe("listening");
    await rig.answer("They open at ten.");
    await pass(4 * MINUTE);
    expect(rig.phase()).not.toBe("paused");
    await pass(MINUTE + 5_000);
    isOver(rig);
  });

  it.runIf(id === "openclaw-live")("waits for the whole answer, not for its first words", async () => {
    const rig = await placed();
    await rig.say("When do they open?");
    await rig.handOver();
    rig.pause();
    await pass(1_000);
    await rig.goOn();
    await pass(5_000);
    rig.answersPartly();
    await pass(7 * MINUTE);
    expect(rig.phase()).toBe("listening");
    await rig.answer("They open at ten.");
    await pass(5 * MINUTE + 5_000);
    isOver(rig);
  });

  it.runIf(id === "openclaw-live")("does not wait for work nobody asked for in the call", async () => {
    const rig = await placed();
    rig.elsewhere();
    await pass(1_000);
    expect(rig.phase()).toBe("working");
    await pass(5 * MINUTE);
    isOver(rig);
  });

  it.runIf(id === "openclaw-live")("waits for what the voice has handed over, whatever else runs, and not for a run that ended without a word", async () => {
    const rig = await placed();
    await rig.say("When do they open?");
    rig.delegates();
    rig.elsewhere();
    await pass(6 * MINUTE);
    expect(rig.phase()).toBe("working");
    await rig.handOver();
    rig.endsWordless();
    await pass(5 * MINUTE + 2_000);
    isOver(rig);
  });

  it.each<[string, (rig: Rig) => unknown]>([
    ["a word", (rig) => rig.say("Yes.")],
    ["a click anywhere", () => act(() => { document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })); })],
    ["a key", () => act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true })); })],
  ])("is counted anew from %s after the sign", async (_what, breaks) => {
    const rig = await placed();
    await pass(4.8 * MINUTE);
    expect(rig.now().pausesSoon).toBe(true);
    await breaks(rig);
    if (rig.turns.length) await rig.answer("Good.");
    expect(rig.now().pausesSoon).toBe(false);
    await pass(4.4 * MINUTE);
    expect(rig.phase()).toBe("listening");
    expect(rig.now().pausesSoon).toBe(false);
    await pass(0.7 * MINUTE);
    isOver(rig);
  });

  // The sign takes a line of the card along, and the buttons under it move: with the finger still down, the click would be lost.
  it("keeps the sign until a press is let go", async () => {
    const rig = await placed();
    await pass(4.8 * MINUTE);
    act(() => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(rig.now().pausesSoon).toBe(true);
    act(() => { document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(rig.now().pausesSoon).toBe(false);
  });

  it("keeps a setting that was changed while the box still answered with the one before", async () => {
    const rig = call(id, { silenceMinutes: 5 });
    let answer!: (now: { voice: "cove"; silenceMinutes: number }) => void;
    rig.boxSays(new Promise((resolve) => { answer = resolve; }));
    await rig.press();
    rig.change(0);
    answer({ voice: "cove", silenceMinutes: 5 });
    await pass(1_000);
    expect(rig.phase()).toBe("listening");
    await pass(6 * MINUTE);
    expect(rig.phase()).toBe("listening");
  });

  it("is still a silence when the owner only presses things before the sign", async () => {
    const rig = await placed();
    await pass(4 * MINUTE);
    act(() => { document.body.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await pass(MINUTE + 1_000);
    isOver(rig);
  });

  it.each(["", " . ", "[Music]", "(wind blowing)", "（音楽）", "*coughs*"])("is not broken by noise, whatever it is written down as: %j", async (written) => {
    const rig = await placed();
    await pass(2 * MINUTE);
    await rig.noise(written);
    expect(rig.turns).toEqual([]);
    await pass(2.7 * MINUTE);
    expect(rig.now().pausesSoon).toBe(true);
    await rig.noise(written);
    expect(rig.now().pausesSoon).toBe(true);
    await pass(20_000);
    isOver(rig);
  });

  it.runIf(id === "clawbox-ai-live")("is not broken by a noise whose name comes in pieces, but by a word behind it", async () => {
    const rig = await placed();
    await pass(4.7 * MINUTE);
    expect(rig.now().pausesSoon).toBe(true);
    await rig.hesitate("[Mus", 300, "ic]", false);
    expect(rig.now().pausesSoon).toBe(true);
    await rig.hesitate("(wind ", 300, "blowing) Hello", false);
    expect(rig.now().pausesSoon).toBe(false);
  });

  it.runIf(id === "clawbox-ai-live")("is not broken by a noise the voice hands over", async () => {
    const rig = await placed();
    await pass(3 * MINUTE);
    await rig.handOver();
    await pass(2 * MINUTE + 1_000);
    isOver(rig);
  });

  it("waits for the words of somebody who speaks as the time is up, but not for ever", async () => {
    const rig = await placed();
    await pass(5 * MINUTE - 3_000);
    await rig.begins();
    await pass(3_000);
    expect(rig.phase()).toBe("listening");
    await rig.finishes("I am still here.");
    expect(rig.phase()).not.toBe("paused");
    expect(rig.now().pausesSoon).toBe(false);
    if (rig.turns.length) await rig.answer("Good.");
    await pass(4 * MINUTE);
    expect(rig.phase()).toBe("listening");
    await pass(MINUTE - 5_000);
    await rig.begins();
    await pass(70_000);
    expect(rig.phase()).toBe("paused");
  });
});

it("does not pause a call that is still connecting, and a mute outlives a pause", async () => {
  const rig = call("simple");
  act(() => rig.now().start());
  expect(rig.pauseByTool()).toBe(false);
  rig.pause();
  await pass(0);
  expect(rig.phase()).toBe("listening");
  act(() => rig.now().toggleMute());
  rig.pause();
  act(() => rig.now().toggleMute());
  await rig.goOn();
  expect(rig.now().state.muted).toBe(true);
  expect(open()).toHaveLength(1);
  expect(sending()).toHaveLength(0);
});

// A question of a paused call that waited behind another is sent when the first is answered: the chat's line may be a new one by then.
it("somebody who begins to listen on a line that has closed already hears the chat's next one, once", async () => {
  const [gone, first, second] = [new FakeGatewaySocket(), new FakeGatewaySocket(), new FakeGatewaySocket()];
  let now: FakeGatewaySocket | null = null;
  gone.lose();
  const heard: unknown[] = [];
  const off = gatewayFromSocket(gone as unknown as WebSocket, vi.fn(), () => now as unknown as WebSocket | null).onEvent((_name, { nr }) => heard.push(nr));
  await pass(1_000);
  now = first;
  await pass(100);
  first.frame("chat", { nr: 1 });
  first.lose();
  now = second;
  await pass(100);
  second.frame("chat", { nr: 2 });
  // There already: not a moment later.
  const offToo = gatewayFromSocket(gone as unknown as WebSocket, vi.fn(), () => now as unknown as WebSocket | null).onEvent((_name, { nr }) => heard.push(nr));
  second.frame("chat", { nr: 3 });
  off();
  offToo();
  second.frame("chat", { nr: 4 });
  await pass(1_000);
  expect(heard).toEqual([1, 2, 3, 3]);
  expect(vi.getTimerCount()).toBe(0);
});
