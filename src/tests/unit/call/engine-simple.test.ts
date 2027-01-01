import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CallEvent, CallTurn, CallTurnAnswer } from "@/lib/call/engine";
import { browserCallMedia, createSimpleCallEngine, SIMPLE_ANSWER_MAX_MS, SPEECH_TIMEOUT_MS, spokenSentences, type SimpleCallMedia } from "@/lib/call/engine-simple";
import { gatewayFromSocket } from "@/hooks/useCall";
import { FakeGatewaySocket, FakeMic } from "@/tests/helpers/fake-call";

/** The call made of the box's own parts: a level goes in, an utterance, a turn and a voice come out. */

const KEY = "agent:main:main";
const LOUD = 0.1;
const QUIET = 0.0005;

function rig({ gateway = false }: { gateway?: boolean } = {}) {
  const socket = new FakeGatewaySocket();
  let onLevel: ((rms: number, at: number) => void) | null = null;
  const recordings: { finished: boolean; discarded: boolean }[] = [];
  const played: { clip: Blob; end: () => void; fail: () => void; stopped: boolean }[] = [];
  const media: SimpleCallMedia = {
    watchLevel: (_mic, listener) => { onLevel = listener; return () => { onLevel = null; }; },
    record: () => {
      const recording = { finished: false, discarded: false };
      recordings.push(recording);
      return {
        finish: async () => { recording.finished = true; return new Blob(["utterance"], { type: "audio/webm" }); },
        discard: () => { recording.discarded = true; },
      };
    },
    play: (_output, clip, signal) => new Promise((resolve, reject) => {
      const playing = { clip, end: resolve, fail: () => reject(new Error("no sound")), stopped: false };
      played.push(playing);
      signal.addEventListener("abort", () => { playing.stopped = true; resolve(); });
    }),
  };
  const heard: string[] = [];
  let status = 200;
  let mute = false;
  let held = Promise.resolve();
  const requests: { url: string; body: unknown }[] = [];
  const doFetch = vi.fn(async (url: string, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    requests.push({ url, body });
    if (url.endsWith("/chat/transcribe")) return new Response(JSON.stringify({ text: heard.shift() ?? "" }), { status });
    // Not a Response: from Node 24 on, reading a Blob out of one takes a real turn of the event loop, which fake timers never give.
    if (url.endsWith("/tts/speak") && mute) return new Promise((_, reject) => { init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))); });
    if (url.endsWith("/tts/speak")) await held;
    if (url.endsWith("/tts/speak")) return { ok: status === 200, status, blob: async () => new Blob([(body as { text: string }).text]) };
    return new Response("{}");
  });
  const turns: CallTurn[] = [];
  let reply: (turn: CallTurn) => Promise<CallTurnAnswer> = async () => ({ acknowledged: false, text: "Fine." });
  const settledTurns: string[] = [];
  const events: CallEvent[] = [];
  const engine = createSimpleCallEngine({
    sendTurn: (turn) => { turns.push(turn); return reply(turn); },
    gateway: gateway ? gatewayFromSocket(socket as unknown as WebSocket, vi.fn()) : null,
    onTurnSettled: (key) => settledTurns.push(key),
    newId: () => `turn-${turns.length + 1}`,
    media,
    fetch: doFetch as unknown as typeof fetch,
  });
  const mic = new FakeMic();
  let clock = 0;
  const flush = () => vi.advanceTimersByTimeAsync(0);
  /** The microphone at one level for a while. */
  const hear = async (rms: number, ms: number) => {
    for (let t = 0; t < ms; t += 20) onLevel?.(rms, clock += 20);
    await flush();
  };
  return {
    engine, events, turns, recordings, played, requests, settledTurns, socket, mic, hear, flush,
    start: (opening?: string, greeting?: string) => engine.start({ opening, greeting, sessionKey: KEY, mic: mic as unknown as MediaStream, output: {} as HTMLAudioElement, signal: new AbortController().signal, on: (event) => events.push(event) }),
    /** The owner says something, whole: 1 s of voice and the pause after it. */
    say: async (text: string) => { heard.push(text); await hear(QUIET, 1_200); await hear(LOUD, 1_000); await hear(QUIET, 800); },
    answerWith: (next: typeof reply) => { reply = next; },
    failWith: (next: number) => { status = next; },
    hangSpeech: () => { mute = true; },
    holdSpeech: (until: Promise<void>) => { held = until; },
    watching: () => onLevel !== null,
    states: () => events.flatMap((event) => (event.t === "state" ? [event.s] : [])),
    said: () => events.flatMap((event) => (event.t === "transcript" ? [`${event.role}: ${event.text}`] : [])),
    spoken: () => requests.filter((request) => request.url.endsWith("/tts/speak")).map((request) => request.body as { text: string; purpose: string }),
  };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a turn", () => {
  it("goes utterance, transcription, chat turn, spoken answer, and back to listening", async () => {
    const call = rig();
    await call.start();
    expect(call.requests[0].url).toBe("/setup-api/tts/warm");
    expect(call.events).toContainEqual({ t: "greeting", spoken: false });
    await call.say("How are you?");
    expect(call.recordings).toEqual([{ finished: true, discarded: false }]);
    expect(call.turns).toEqual([{ text: "How are you?", idempotencyKey: "turn-1", sessionKey: KEY }]);
    expect(call.spoken()).toMatchObject([{ text: "Fine.", purpose: "call" }]);
    expect(call.states()).toEqual(["listening", "working", "speaking"]);
    call.played[0].end();
    await call.flush();
    expect(call.states()).toEqual(["listening", "working", "speaking", "listening"]);
    expect(call.said()).toEqual(["user: How are you?", "assistant: Fine."]);
    expect(call.settledTurns).toEqual([KEY]);
  });

  it("goes nowhere when nothing was understood", async () => {
    const call = rig();
    await call.start();
    await call.say("");
    expect(call.turns).toEqual([]);
    expect(call.states()).toEqual(["listening", "listening"]);
  });

  describe("on a harness that only acknowledges the turn", () => {
    async function asked() {
      const call = rig({ gateway: true });
      call.answerWith(async () => ({ acknowledged: true }));
      await call.start();
      await call.say("What is on today?");
      const final = async (sessionKey: string, runId: string, text: string) => {
        call.socket.frame("chat", { sessionKey, runId, state: "final", message: { role: "assistant", content: [{ type: "text", text }] } });
        await call.flush();
      };
      return { ...call, final };
    }

    it("speaks the answer of its own conversation and run", async () => {
      const call = await asked();
      await call.final("agent:main:other", "turn-1", "Another tab.");
      await call.final(KEY, "typed-1", "The typed one.");
      expect(call.spoken()).toEqual([]);
      await call.final(KEY, "turn-1", "Two meetings.");
      expect(call.spoken()).toMatchObject([{ text: "Two meetings." }]);
    });

    it("never speaks another run's answer, however long its own takes", async () => {
      const call = await asked();
      await call.final(KEY, "typed-1", "The typed one.");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(call.spoken()).toEqual([]);
      await call.final(KEY, "turn-1", "Two meetings.");
      expect(call.spoken()).toMatchObject([{ text: "Two meetings." }]);
    });

    it("speaks what a run that had to wait says as it ends: its final comes without a message", async () => {
      const call = await asked();
      const ends = (runId: string, text: string) => {
        call.socket.frame("agent", { sessionKey: KEY, runId, stream: "lifecycle", data: { phase: "end", terminalReply: { disposition: "visible", text } } });
        call.socket.frame("chat", { sessionKey: KEY, runId, state: "final", stopReason: "stop" });
      };
      ends("typed-1", "The typed one.");
      await call.flush();
      expect(call.spoken()).toEqual([]);
      ends("turn-1", "Two meetings.");
      await call.flush();
      expect(call.spoken()).toMatchObject([{ text: "Two meetings." }]);
    });
  });

  it("stops waiting for an answer after two minutes and listens again", async () => {
    const call = rig();
    call.answerWith(() => new Promise(() => {}));
    await call.start();
    await call.say("Something long");
    await vi.advanceTimersByTimeAsync(SIMPLE_ANSWER_MAX_MS - 1);
    expect(call.states().at(-1)).toBe("working");
    await vi.advanceTimersByTimeAsync(1);
    expect(call.states().at(-1)).toBe("listening");
  });

  it("listens again when the voice never comes", async () => {
    const call = rig();
    call.hangSpeech();
    await call.start();
    await call.say("How are you?");
    await vi.advanceTimersByTimeAsync(SPEECH_TIMEOUT_MS - 1_000);
    expect(call.states().at(-1)).toBe("working");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.states().at(-1)).toBe("listening");
  });

  it("holds the line through one that broke, and gives up at the third in a row", async () => {
    const call = rig();
    call.failWith(503);
    await call.start();
    await call.say("one");
    await call.say("two");
    expect(call.events.some((event) => event.t === "error")).toBe(false);
    expect(call.states().at(-1)).toBe("listening");
    await call.say("three");
    expect(call.events).toContainEqual(expect.objectContaining({ t: "error", code: "network" }));
  });
});

describe("interrupting", () => {
  const speaking = async () => {
    const call = rig();
    call.answerWith(async () => ({ acknowledged: false, text: `${"This is a long first sentence about the weather and what to wear. "}${"This is the second one, which nobody wants to hear any more."}` }));
    await call.start();
    await call.say("Tell me about the weather");
    expect(call.states().at(-1)).toBe("speaking");
    return call;
  };

  it("by a tap: silent at once, listening, and the next sentence never plays", async () => {
    const call = await speaking();
    call.engine.interrupt();
    expect(call.played[0].stopped).toBe(true);
    expect(call.states().at(-1)).toBe("listening");
    await call.flush();
    expect(call.played).toHaveLength(1);
    // The answer stays in the chat, whole.
    expect(call.said().at(-1)).toContain("the second one");
  });

  it("by a quarter of a second of voice, already recording what is said", async () => {
    const call = await speaking();
    const before = call.recordings.length;
    await call.hear(LOUD, 240);
    expect(call.played[0].stopped).toBe(false);
    await call.hear(LOUD, 60);
    expect(call.played[0].stopped).toBe(true);
    expect(call.recordings).toHaveLength(before + 1);
    expect(call.recordings.at(-1)).toEqual({ finished: false, discarded: false });
    expect(call.states().at(-1)).toBe("listening");
    await call.hear(LOUD, 600);
    await call.hear(QUIET, 800);
    expect(call.recordings.at(-1)!.finished).toBe(true);
  });

  it("in the last moment of its answer: what the owner had begun to say is kept, whole", async () => {
    const call = rig();
    await call.start();
    await call.say("How are you?");
    await call.hear(QUIET, 400);
    await call.hear(LOUD, 200);
    call.played[0].end();
    await call.flush();
    expect(call.states().at(-1)).toBe("listening");
    await call.hear(LOUD, 200);
    await call.hear(QUIET, 800);
    expect(call.recordings).toHaveLength(2);
    expect(call.recordings[1]).toEqual({ finished: true, discarded: false });
  });

  it("in the moment its voice breaks, or a mute: what had begun is dropped", async () => {
    for (const how of ["fail", "mute", "stop"] as const) {
      const call = rig();
      await call.start();
      await call.say("How are you?");
      await call.hear(QUIET, 400);
      await call.hear(LOUD, 200);
      if (how === "fail") call.played[0].fail();
      else if (how === "mute") call.engine.setMuted(true);
      else await call.engine.stop("hangup");
      await call.flush();
      expect(call.recordings.at(-1), how).toEqual({ finished: false, discarded: true });
    }
  });

  it("while it thinks: the turn goes on in the chat, only the wait is over", async () => {
    const call = rig();
    let answer!: (value: CallTurnAnswer) => void;
    call.answerWith(() => new Promise((resolve) => { answer = resolve; }));
    await call.start();
    await call.say("Look something up");
    call.engine.interrupt();
    expect(call.states().at(-1)).toBe("listening");
    answer({ acknowledged: false, text: "Found it." });
    await call.flush();
    expect(call.spoken()).toEqual([]);
    expect(call.settledTurns).toEqual([KEY]);
  });
});

it("plays sentence after sentence, fetching the next while one plays", async () => {
  const call = rig();
  call.answerWith(async () => ({ acknowledged: false, text: "This is the first sentence, and it is long enough to stand alone. This is the second sentence, and it is long enough as well." }));
  await call.start();
  await call.say("Go on");
  expect(call.played).toHaveLength(1);
  expect(call.spoken()).toHaveLength(2);
  call.played[0].end();
  await call.flush();
  expect(call.played).toHaveLength(2);
  expect(call.states().filter((state) => state === "speaking")).toHaveLength(1);
});

it("drops what was being said when the owner mutes, and hears nothing until unmuted", async () => {
  const call = rig();
  await call.start();
  await call.hear(QUIET, 1_200);
  await call.hear(LOUD, 600);
  call.engine.setMuted(true);
  expect(call.recordings).toEqual([{ finished: false, discarded: true }]);
  await call.hear(LOUD, 2_000);
  await call.hear(QUIET, 1_000);
  expect(call.recordings).toHaveLength(1);
  call.engine.setMuted(false);
  await call.say("Back again");
  expect(call.turns).toHaveLength(1);
});

it("stops listening, recording and speaking when the call is over, and never touches the microphone", async () => {
  const call = rig();
  await call.start();
  await call.say("Hello");
  const events = call.events.length;
  await call.engine.stop("hangup");
  await call.engine.stop("hangup");
  expect(call.played[0].stopped).toBe(true);
  expect(call.watching()).toBe(false);
  await call.flush();
  expect(call.events).toHaveLength(events);
  expect(call.mic.tracks[0].readyState).toBe("live");
});

it("cuts an answer where a voice would breathe, short ones together", () => {
  expect(spokenSentences("Yes. It is. The report is ready and I have put it in your Documents folder. Shall I send it?")).toEqual([
    "Yes. It is. The report is ready and I have put it in your Documents folder.",
    "Shall I send it?",
  ]);
  expect(spokenSentences("")).toEqual([]);
  expect(spokenSentences("One line\nand another")).toEqual(["One line and another"]);
});

describe("a call the assistant rang for", () => {
  it("opens with what it was about, listens to nobody meanwhile, and then hears the owner", async () => {
    const call = rig();
    await call.start("The backup has failed twice.");
    await call.flush();
    expect(call.events).toContainEqual({ t: "greeting", spoken: true });
    expect(call.spoken()).toMatchObject([{ text: "The backup has failed twice.", purpose: "call" }]);
    expect(call.said()).toEqual(["assistant: The backup has failed twice."]);
    expect(call.states()).toEqual(["listening", "working", "speaking"]);
    call.played[0].end();
    await call.flush();
    expect(call.states().at(-1)).toBe("listening");
    expect(call.turns).toEqual([]);
    await call.say("What do I do?");
    expect(call.turns.map(({ text }) => text)).toEqual(["What do I do?"]);
  });

  it("lets the owner talk over it", async () => {
    const call = rig();
    await call.start("The backup has failed twice.");
    await call.flush();
    await call.say("I know. Try it again.");
    expect(call.played[0].stopped).toBe(true);
    expect(call.turns.map(({ text }) => text)).toEqual(["I know. Try it again."]);
  });

  it("listens all the same when the voice cannot say it", async () => {
    const call = rig();
    call.failWith(503);
    await call.start("The backup has failed twice.");
    await call.flush();
    expect(call.states().at(-1)).toBe("listening");
    expect(call.events.some((event) => event.t === "error")).toBe(false);
  });
});

describe("the first line (TASK-4243)", () => {
  const HI = "Hi, Ivan! I'm listening.";
  const greeted = async () => { const call = rig(); await call.start(undefined, HI); await call.flush(); return call; };

  it("is said once as the call is up, is no turn of the chat, and then the owner is heard", async () => {
    const call = await greeted();
    expect(call.events).toContainEqual({ t: "greeting", spoken: true });
    expect(call.said()).toEqual([`assistant: ${HI}`]);
    expect(call.states()).toEqual(["listening", "speaking"]);
    call.played[0].end();
    await call.flush();
    expect(call.states()).toEqual(["listening", "speaking", "listening"]);
    await call.say("What is on today?");
    expect(call.turns.map(({ text }) => text)).toEqual(["What is on today?"]);
    expect(call.spoken().map(({ text }) => text)).toEqual([HI, "Fine."]);
  });

  /** The voice takes its time: what happens meanwhile decides. */
  async function slow() {
    const call = rig();
    let ready!: () => void;
    call.holdSpeech(new Promise<void>((resolve) => { ready = resolve; }));
    await call.start(undefined, HI);
    return { ...call, ready: async () => { ready(); await call.flush(); } };
  }

  it("is not said to an owner who was quicker: that is answered", async () => {
    const call = await slow();
    await call.say("What is on today?");
    await call.ready();
    expect(call.turns.map(({ text }) => text)).toEqual(["What is on today?"]);
    expect(call.said()).toEqual(["user: What is on today?", "assistant: Fine."]);
    call.played[0].end();
    await call.flush();
    expect(call.played).toHaveLength(1);
  });

  it("waits while the owner begins to speak, and is said after all when it was only a noise", async () => {
    const call = await slow();
    await call.hear(QUIET, 1_200);
    await call.hear(LOUD, 400);
    await call.ready();
    expect(call.played).toHaveLength(0);
    await call.hear(QUIET, 800); // written down as nothing
    expect(call.turns).toEqual([]);
    expect(call.said()).toEqual([`assistant: ${HI}`]);
  });

  it("is not cut short by its own sound in the microphone, nor taken for the owner, who is heard right after it", async () => {
    const call = await greeted();
    await call.hear(QUIET, 1_200);
    await call.hear(LOUD, 1_000);
    expect(call.played[0].stopped).toBe(false);
    call.played[0].end();
    await call.flush();
    await call.hear(LOUD, 100); // the last of it
    await call.hear(QUIET, 800);
    expect(call.recordings.every(({ discarded }) => discarded)).toBe(true);
    await call.say("What is on today?");
    expect(call.turns.map(({ text }) => text)).toEqual(["What is on today?"]);
  });

  it("keeps nobody unheard for long when its sound hangs", async () => {
    const call = await greeted();
    await vi.advanceTimersByTimeAsync(5_000);
    await call.say("What is on today?");
    expect(call.played[0].stopped).toBe(true);
    expect(call.turns.map(({ text }) => text)).toEqual(["What is on today?"]);
  });

  it("is stopped by a tap, and the owner is heard", async () => {
    const call = await greeted();
    call.engine.interrupt();
    await call.flush();
    expect(call.played[0].stopped).toBe(true);
    await call.say("What is on today?");
    expect(call.turns.map(({ text }) => text)).toEqual(["What is on today?"]);
  });

  it("comes before what the assistant finished during a pause", async () => {
    const call = await slow();
    call.engine.tell!("The report is ready.");
    await call.ready();
    expect(call.said()).toEqual([`assistant: ${HI}`]);
    call.played[0].end();
    await call.flush();
    expect(call.spoken().map(({ text }) => text)).toEqual([HI, "The report is ready."]);
  });

  it("leaves the first word to the owner when the voice cannot say it", async () => {
    const call = rig();
    call.failWith(503);
    await call.start(undefined, HI);
    await call.flush();
    expect(call.events.at(-1)).toEqual({ t: "greeting", spoken: false });
    expect(call.said()).toEqual([]);
  });

  it("is not said into a pause, nor once the call is over", async () => {
    for (const reason of ["paused", "hangup"] as const) {
      const call = await slow();
      await call.engine.stop(reason);
      await call.ready();
      expect(call.played, reason).toHaveLength(0);
      expect(call.said(), reason).toEqual([]);
    }
  });
});

describe("the goodbye", () => {
  it("speaks it instead of asking the assistant, when the words themselves ended the call", async () => {
    const call = rig();
    await call.start();
    // What the shell does as it hears the sentence.
    const emit = call.events.push.bind(call.events);
    let goodbye: Promise<void> | undefined;
    call.events.push = (event) => {
      if (event.t === "transcript" && event.role === "user") goodbye = call.engine.goodbye!("Goodbye!");
      return emit(event);
    };
    await call.say("Close the call.");
    expect(call.turns).toEqual([]);
    expect(call.spoken()).toMatchObject([{ text: "Goodbye!", purpose: "call" }]);
    expect(call.said()).toEqual(["user: Close the call.", "assistant: Goodbye!"]);
    expect(call.states().at(-1)).toBe("speaking");
    call.played[0].end();
    await expect(goodbye).resolves.toBeUndefined();
  });

  it("leaves the turn that asked for the end to the chat, and never speaks its answer", async () => {
    const call = rig();
    let answer!: (answer: CallTurnAnswer) => void;
    call.answerWith(() => new Promise((resolve) => { answer = resolve; }));
    await call.start();
    await call.say("That will be all, you may close this.");
    void call.engine.goodbye!("Goodbye!");
    await call.flush();
    answer({ acknowledged: false, text: "The call has ended." });
    await call.flush();
    expect(call.settledTurns).toEqual([KEY]);
    expect(call.spoken().map(({ text }) => text)).toEqual(["Goodbye!"]);
  });

  it("is over at once when the voice cannot say it", async () => {
    const call = rig();
    await call.start();
    call.failWith(503);
    await expect(call.engine.goodbye!("Goodbye!")).resolves.toBeUndefined();
    expect(call.played).toHaveLength(0);
  });
});

// TASK-4112, with the browser's own player: a press on Pause can come between `play()` and the first sound.
it.each<[string, boolean, string[]]>([
  ["has not begun with", false, ["They open at ten.", "It costs nine euros."]],
  ["has begun with", true, ["It costs nine euros."]],
])("a pause hands back every answer the browser %s", async (_what, begins, kept) => {
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:clip", revokeObjectURL: () => {} }));
  let begin = () => {};
  const output = { play: vi.fn(() => new Promise<void>((resolve) => { begin = resolve; })), pause: () => {}, removeAttribute: () => {} };
  const late: string[] = [];
  const engine = createSimpleCallEngine({
    sendTurn: vi.fn(), gateway: null, newId: () => "turn",
    media: { ...browserCallMedia, watchLevel: () => () => {} },
    fetch: (async () => ({ ok: true, blob: async () => new Blob(["voice"]) })) as unknown as typeof fetch,
  });
  await engine.start({ sessionKey: KEY, mic: new FakeMic() as unknown as MediaStream, output: output as unknown as HTMLAudioElement, signal: new AbortController().signal, on: () => {}, onLateAnswer: (text) => { late.push(text); return true; } });
  engine.tell!("They open at ten.");
  engine.tell!("It costs nine euros.");
  await vi.waitFor(() => expect(output.play).toHaveBeenCalledTimes(1));
  if (begins) begin();
  await vi.advanceTimersByTimeAsync(0);
  await engine.stop("paused");
  // The browser says so too late: it is with the shell already.
  begin();
  await vi.advanceTimersByTimeAsync(0);
  expect(late).toEqual(kept);
});
