import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAWBOX_AI_CALL_GONE_MS, type CallEvent, type CallGateway, type CallTurn, type CallTurnAnswer } from "@/lib/call/engine";
import { createClawboxAiLiveEngine, DELEGATION_ANSWER_MAX_MS, fitAppend, recapOf } from "@/lib/call/engine-clawbox-ai-live";
import { FakeMic, FakePeer } from "@/tests/helpers/fake-call";

/** The page's half of a live call on the box's ClawBox AI plan, with the box, the line and the assistant faked. */

const KEY = "agent:main:main";
let peer: FakePeer;
let sentOnLine: Record<string, unknown>[];
let asked: { path: string; init: RequestInit }[];
let startAnswer: () => Response | Promise<Response>;
let stateAnswer: () => Response | Promise<Response>;
let endAnswer: () => Response | Promise<Response>;
let turns: CallTurn[];
let assistant: (turn: CallTurn) => Promise<CallTurnAnswer>;
let events: CallEvent[];
let listener: ((name: string, payload: Record<string, unknown>) => void) | null;

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const to = (path: string) => asked.filter((request) => request.path.includes(`/${path}`));
const left = (secondsLeft: number, capped = false) => Response.json({ live: { available: false, reason: "call_active", resetsAt: null, planSeconds: 0, creditSeconds: 0, call: { id: "lc_1", secondsLeft, capped } } });
const last = (t: CallEvent["t"]) => events.filter((event) => event.t === t).at(-1);
const heard = (delta: string, start_ms = 0) => peer.event({ type: "session.input_transcript.delta", delta, start_ms, end_ms: start_ms + 200 });
const spoken = (delta: string, start_ms = 0) => peer.event({ type: "session.output_transcript.delta", delta, start_ms, end_ms: start_ms + 200 });
const delegation = (id: string, target = "client") => peer.event({ type: "session.delegation.created", event_id: `ev-${id}`, offset_ms: 0, delegation: { id, type: "delegation", target } });

function setup({ gateway = false, opening, greeting }: { gateway?: boolean; opening?: string; greeting?: string } = {}) {
  let ids = 0;
  const controller = new AbortController();
  const settled = vi.fn();
  const engine = createClawboxAiLiveEngine({
    createPeer: () => peer as unknown as RTCPeerConnection,
    fetch: (async (path: string, init: RequestInit = {}) => {
      asked.push({ path, init });
      return path.includes("/start") ? startAnswer() : path.includes("/end") ? endAnswer() : stateAnswer();
    }) as typeof fetch,
    gateway: gateway ? { request: async () => ({}), onEvent: (on) => { listener = on; return () => { listener = null; }; } } as CallGateway : null,
    sendTurn: (turn) => { turns.push(turn); return assistant(turn); },
    onTurnSettled: settled,
    newId: () => `id-${++ids}`,
  });
  const mic = new FakeMic();
  const start = () => engine.start({
    sessionKey: KEY, mic: mic as unknown as MediaStream, output: document.createElement("audio"), signal: controller.signal, opening, greeting, on: (event) => events.push(event),
  });
  return { engine, start, controller, settled, track: mic.tracks[0], connect: async () => { const starting = start(); await pass(0); await starting; } };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("document", { createElement: () => ({ play: async () => {} }) });
  sentOnLine = [];
  asked = [];
  turns = [];
  events = [];
  listener = null;
  startAnswer = () => Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 });
  stateAnswer = () => left(600);
  endAnswer = () => Response.json({ status: "ended" });
  assistant = async () => ({ acknowledged: false, text: "**Eleven** gigabytes are free." });
  peer = new FakePeer();
  Object.assign(peer, { localDescription: { sdp: "v=0 the gathered offer" } });
  const open = peer.createDataChannel.bind(peer);
  peer.createDataChannel = (label: string) => {
    const channel = open(label);
    return Object.assign(channel, { send: (raw: string) => { if (channel.closed) throw new Error("closed"); sentOnLine.push(JSON.parse(raw)); } });
  };
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("the line", () => {
  it("opens its data channel before the offer, and hands the box the offer once", async () => {
    const order: string[] = [];
    const channel = peer.createDataChannel.bind(peer);
    const offer = peer.createOffer.bind(peer);
    peer.createDataChannel = (label: string) => { order.push(label); return channel(label); };
    peer.createOffer = async () => { order.push("offer"); return offer(); };
    const { connect } = setup();
    await connect();
    expect(order).toEqual(["oai-events", "offer"]);
    expect(to("start").map(({ path, init }) => [path, init.method, init.body])).toEqual([["/setup-api/call/clawbox-ai/start", "POST", "v=0 the gathered offer"]]);
    expect(peer.answer).toEqual({ type: "answer", sdp: "v=0 answer" });
    expect(events).toContainEqual({ t: "state", s: "listening" });
    expect(last("greeting")).toEqual({ t: "greeting", spoken: false });
    // Nothing is said on the line that the service does not allow, and nothing before it is needed.
    expect(sentOnLine).toEqual([]);
  });

  it("tells the voice quietly, once, why the assistant rang", async () => {
    const { connect } = setup({ opening: 'The "nightly" backup has failed twice.' });
    await connect();
    await pass(10_000);
    expect(sentOnLine).toEqual([{ type: "session.thinking.append", event_id: "id-1", delegation_id: null, content: expect.stringContaining(String.raw`You rang to tell them: "The \"nightly\" backup has failed twice.".`) }]);
  });

  it.each([
    ["limit", "2026-12-31T00:00:00.000Z", "limit"],
    ["limit_reached", undefined, "limit_reached"],
    ["chat_limit", "You have reached your chat limit on this ClawBox: 1 message a minute. Try again in 9 seconds.", "chat_limit"],
    ["call_active", undefined, "call_active"],
    ["clawai_sign_in", undefined, "clawai_sign_in"],
    ["email_unconfirmed", undefined, "email_unconfirmed"],
    ["try_later", undefined, "try_later"],
    ["engine_off", undefined, "no_engine"],
    ["cloud_ai_locked", undefined, "no_engine"],
    ["bad_offer", undefined, "try_later"],
  ])("refused with %s is not tried again", async (code, detail, meaning) => {
    startAnswer = () => Response.json({ error: "x", code, detail }, { status: 429 });
    const { start, engine } = setup();
    await expect(start()).rejects.toMatchObject({ code: meaning, detail });
    void engine.stop("error");
    await pass(120_000);
    expect(to("start")).toHaveLength(1);
    expect(to("end")).toEqual([]);
  });

  it("without an answer from the box is not tried again either", async () => {
    startAnswer = () => { throw new TypeError("network"); };
    await expect(setup().start()).rejects.toMatchObject({ code: "network" });
    await pass(120_000);
    expect(to("start")).toHaveLength(1);
  });
});

describe("the first line (TASK-4243)", () => {
  const HI = "Hi, Ivan! I'm listening.";
  const greetings = () => sentOnLine.filter((event) => String(event.content).includes(JSON.stringify(HI)));

  it("is given to the voice once, as it is to be said, however often the line says that it is open", async () => {
    const { connect } = setup({ greeting: HI });
    await connect();
    expect(last("greeting")).toEqual({ t: "greeting", spoken: true });
    expect(greetings()).toEqual([]);
    await pass(1_000);
    expect(greetings()).toEqual([{ type: "session.commentary.append", event_id: "id-1", delegation_id: null, content: expect.stringMatching(/^You speak first/) }]);
    peer.connect();
    await pass(30_000);
    expect(greetings()).toHaveLength(1);
  });

  it("is not said to an owner who speaks already", async () => {
    const { connect } = setup({ greeting: HI });
    await connect();
    peer.microphone = 0.2;
    await pass(2_000);
    peer.microphone = 0;
    await pass(1_000);
    heard("What is on today?");
    await pass(30_000);
    expect(greetings()).toEqual([]);
  });

  /** A browser that needs a while for each reading: what it says is as old as that. */
  const slowStats = (...ms: number[]) => {
    const now = peer.getStats.bind(peer);
    peer.getStats = async () => { const taken = await now(); await new Promise((r) => { setTimeout(r, ms.length > 1 ? ms.shift() : ms[0]); }); return taken; };
  };

  it.each([[[30], 600], [[30], 665], [[30], 699], [[820, 30], 0], [[820], 300], [[200], 650], [[90], 690]])("is not said when the readings take %j ms and the owner begins at %i ms", async (ms, begins) => {
    const { connect, track, engine } = setup({ greeting: HI });
    slowStats(...ms);
    await connect();
    await pass(begins);
    peer.microphone = 0.2;
    await pass(3_000);
    expect(greetings()).toEqual([]);
    peer.level = 0.3; // the voice begins all the same, as it may
    await pass(200);
    expect(engine.hearing!()).toBe(true);
    expect(track.enabled).toBe(true);
    peer.microphone = 0;
    heard("What is on today?");
    await pass(30_000);
    expect(greetings()).toEqual([]);
  });

  it.each([[[820, 820, 30]], [[120]], [[300]], [[820]], [[3_000]]])("is said once all the same when the readings take %j ms and nobody speaks", async (ms) => {
    const { connect, track } = setup({ greeting: HI });
    slowStats(...ms);
    await connect();
    await pass(9_000);
    expect(greetings()).toHaveLength(1);
    await pass(30_000);
    expect(greetings()).toHaveLength(1);
    expect(track.enabled).toBe(true);
  });

  it("leaves the first word to the owner when the browser never says whether they speak", async () => {
    const { connect, engine } = setup({ greeting: HI });
    slowStats(1e9);
    await connect();
    engine.tell!("The report is ready.");
    await pass(30_000);
    expect(greetings()).toEqual([]);
    expect(last("greeting")).toEqual({ t: "greeting", spoken: false });
    expect(sentOnLine.map(({ content }) => content)).toEqual([expect.stringContaining("The report is ready.")]);
  });

  it("is taken back from an owner who begins before the voice does, and who stays heard", async () => {
    const { connect, track } = setup({ greeting: HI });
    await connect();
    await pass(1_000);
    expect(greetings()).toHaveLength(1);
    peer.microphone = 0.2;
    await pass(600);
    expect(sentOnLine.slice(1)).toEqual([{ type: "session.thinking.append", event_id: "id-2", delegation_id: null, content: expect.stringContaining("Leave the first line out") }]);
    peer.level = 0.3;
    await pass(1_000);
    expect(track.enabled).toBe(true);
    await pass(30_000);
    expect(sentOnLine).toHaveLength(2);
  });

  it("is not taken back for a cough", async () => {
    const { connect, track } = setup({ greeting: HI });
    await connect();
    await pass(1_000);
    peer.microphone = 0.2;
    await pass(100);
    peer.microphone = 0;
    await pass(900);
    peer.level = 0.3;
    await pass(200);
    expect(sentOnLine).toHaveLength(1);
    expect(track.enabled).toBe(false);
  });

  it("is said after a noise that left no words", async () => {
    const { connect } = setup({ greeting: HI });
    await connect();
    peer.microphone = 0.2;
    await pass(1_000);
    peer.microphone = 0;
    await pass(1_000);
    expect(greetings()).toEqual([]);
    await pass(4_000);
    expect(greetings()).toHaveLength(1);
  });

  it("is not said when the call did not start, or is over before it", async () => {
    startAnswer = () => Response.json({ code: "try_later" }, { status: 429 });
    await expect(setup({ greeting: HI }).start()).rejects.toMatchObject({ code: "try_later" });
    await pass(5_000);
    startAnswer = () => Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 });
    const { connect, engine } = setup({ greeting: HI });
    await connect();
    void engine.stop("paused");
    await pass(5_000);
    expect(greetings()).toEqual([]);
  });

  it("does not reach the provider through the microphone, which is the owner's again right after it", async () => {
    const { connect, track } = setup({ greeting: HI });
    await connect();
    heard(" "); // as the provider begins: nobody has said anything
    await pass(2_000);
    expect(track.enabled).toBe(true); // given to the voice, and not heard yet
    peer.level = 0.3;
    await pass(200);
    expect(track.enabled).toBe(false);
    peer.level = 0;
    await pass(600);
    expect(track.enabled).toBe(true);
    peer.level = 0.3; // any later answer
    await pass(1_000);
    expect(track.enabled).toBe(true);
  });

  it("leaves a muted microphone off, and keeps it from nobody who has begun to speak, nor for long", async () => {
    const muted = setup({ greeting: HI });
    await muted.connect();
    await pass(1_000);
    peer.level = 0.3;
    await pass(200);
    muted.track.enabled = false; // as the page does it
    muted.engine.setMuted(true);
    peer.level = 0;
    await pass(1_000);
    expect(muted.track.enabled).toBe(false);

    const talking = setup({ greeting: HI });
    await talking.connect();
    await pass(1_000);
    heard("What is on today?");
    peer.level = 0.3;
    await pass(200);
    expect(talking.track.enabled).toBe(true);

    peer.level = 0;
    const endless = setup({ greeting: HI });
    await endless.connect();
    await pass(1_000);
    peer.level = 0.3;
    await pass(6_000);
    expect(endless.track.enabled).toBe(true);
  });

  it("comes before what the assistant finished during a pause, and is not quoted in a short request", async () => {
    const { connect, engine } = setup({ greeting: HI });
    await connect();
    engine.tell!("The report is ready.");
    await pass(2_500); // as long as the voice takes to begin
    peer.level = 0.3;
    spoken(HI);
    await pass(1_500);
    expect(sentOnLine.map(({ content }) => content)).toEqual([expect.stringContaining(HI)]);
    peer.level = 0;
    await pass(1_000);
    expect(sentOnLine.map(({ content }) => content)).toEqual([expect.stringContaining(HI), expect.stringContaining("The report is ready.")]);
    heard("What time is it?", 5_000);
    delegation("item_1");
    await pass(5_000);
    expect(turns.map(({ text }) => text)).toEqual(["What time is it?"]);
  });
});

describe("what goes along into the session after a pause (TASK-4112)", () => {
  const line = (n: number) => ({ role: n % 2 ? "user" as const : "assistant" as const, text: `Line ${n}: ${"слово ".repeat(60)}` });

  it("is the latest of what was said, oldest first, in as many appends as the provider takes", () => {
    expect(recapOf([])).toEqual([]);
    expect(recapOf([{ role: "user", text: "My name is\nMaria." }, { role: "assistant", text: " " }, { role: "assistant", text: "Hello, Maria." }]))
      .toEqual([expect.stringMatching(/Do not greet the user[^\n]*:\nUser: My name is Maria\.\nYou: Hello, Maria\.$/)]);
    const parts = recapOf(Array.from({ length: 40 }, (_, n) => line(n)));
    expect(parts.length).toBeLessThanOrEqual(4);
    // `fitAppend` leaves alone what one append holds.
    for (const part of parts) expect(fitAppend(part)).toBe(part);
    const kept = parts.join("\n").match(/Line \d+/g)!.map((said) => Number(said.slice(5)));
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, n) => 40 - kept.length + n));
    expect(kept.length).toBeGreaterThan(2);
  });

  it.each([["Japanese", "今日は会議の予定を確認します。"], ["Chinese", "今天我们确认会议的安排。"]])("fits an append with a long line in %s", (_, sentence) => {
    const parts = recapOf([{ role: "user", text: sentence.repeat(40) }, { role: "assistant", text: sentence.repeat(40) }]);
    expect(parts).toHaveLength(2);
    for (const part of parts) {
      expect(fitAppend(part)).toBe(part);
      expect(part).toContain(sentence.repeat(10));
      expect(part.endsWith("…")).toBe(true);
    }
  });
});

describe("the end", () => {
  const ways: [string, (rig: ReturnType<typeof setup>) => void][] = [
    ["hanging up", ({ engine }) => void engine.stop("hangup")],
    ["a page that closes", ({ engine }) => void engine.stop("pagehide")],
    ["an error", ({ engine }) => void engine.stop("error")],
  ];
  it.each(ways)("is told the box after %s, once, by a request that outlives the page", async (_way, leave) => {
    const rig = setup();
    await rig.connect();
    leave(rig);
    // At once, while the page is still there to send it.
    expect(to("end").map(({ init }) => [init.method, init.keepalive, init.body])).toEqual([["POST", true, '{"id":"lc_1"}']]);
    expect(peer.closed).toBe(true);
    expect(sentOnLine).toEqual([{ type: "session.close" }]);
    leave(rig);
    await pass(60_000);
    expect(to("end")).toHaveLength(1);
  });

  it("is told of a call that opened after the owner had hung up", async () => {
    let answer: (res: Response) => void = () => {};
    startAnswer = () => new Promise((resolve) => { answer = resolve; });
    const { start, engine, controller } = setup();
    const starting = start();
    starting.catch(() => {});
    await pass(0);
    void engine.stop("hangup");
    controller.abort();
    expect(to("end")).toEqual([]);
    answer(Response.json({ id: "lc_1", sdp: "v=0 answer" }, { status: 201 }));
    await expect(starting).rejects.toMatchObject({ name: "AbortError" });
    expect(to("end")).toHaveLength(1);
  });

  it("is said again to a box that did not answer, and left to it once it did", async () => {
    let tries = 0;
    endAnswer = () => { if (++tries < 3) throw new TypeError("network"); return Response.json({ status: "ending" }, { status: 202 }); };
    const rig = setup();
    await rig.connect();
    void rig.engine.stop("hangup");
    await pass(120_000);
    expect(tries).toBe(3);
  });

  it("by the service says the time was up when it was, and only that the call is over when it was not", async () => {
    for (const [seconds, capped, end] of [[600, false, { t: "closed" }], [10, false, { t: "error", code: "limit_reached" }], [10, true, { t: "closed" }]] as const) {
      events = [];
      peer.connectionState = "new";
      stateAnswer = () => left(seconds, capped);
      const rig = setup();
      await rig.connect();
      expect(last("left")).toEqual({ t: "left", seconds });
      peer.event({ type: "session.closed" });
      expect(events.at(-1)).toEqual(end);
      void rig.engine.stop("hangup");
    }
  });

  it("is noticed from the service's own count when its goodbye was lost, and from a box that no longer answers", async () => {
    const rig = setup();
    await rig.connect();
    stateAnswer = () => Response.json({ live: { available: true, reason: null, planSeconds: 60, creditSeconds: 0, call: null } });
    await pass(15_000);
    expect(events.at(-1)).toEqual({ t: "closed" });

    events = [];
    peer.connectionState = "new";
    stateAnswer = () => left(600);
    await setup().connect();
    stateAnswer = () => { throw new TypeError("network"); };
    await pass(CLAWBOX_AI_CALL_GONE_MS - 15_000);
    expect(last("error")).toBeUndefined();
    await pass(15_000);
    expect(last("error")).toEqual({ t: "error", code: "network", detail: "box" });
  });
});

it("is over once the service names another call of the same person", async () => {
  const { connect } = setup();
  await connect();
  await pass(0);
  expect(last("closed")).toBeUndefined();
  stateAnswer = () => Response.json({ live: { available: false, reason: "call_active", resetsAt: null, planSeconds: 0, creditSeconds: 0, call: { id: "lc_2", secondsLeft: 300, capped: false } } });
  await pass(16_000);
  expect(last("closed")).toEqual({ t: "closed" });
});

it("hangs up by itself once the box is local-only", async () => {
  const { connect } = setup();
  stateAnswer = () => left(5); // near its end: not what is said then
  await connect();
  stateAnswer = () => Response.json({ live: null, locked: true });
  await pass(15_000);
  expect(events.at(-1)).toEqual({ t: "closed" });
});

describe("a delegation", () => {
  it("is one turn in the call's own chat, in the owner's words, and its answer is spoken back", async () => {
    const { connect, settled } = setup();
    await connect();
    heard("How much ");
    heard("disk space is free on this box, and what is taking the most of it?", 300);
    delegation("item_1");
    delegation("item_1");
    expect(last("state")).toEqual({ t: "state", s: "working" });
    await pass(1_000);
    expect(turns).toEqual([{ sessionKey: KEY, idempotencyKey: "id-1", text: "How much disk space is free on this box, and what is taking the most of it?" }]);
    expect(sentOnLine).toEqual([{ type: "session.commentary.append", event_id: "id-2", delegation_id: "item_1", content: "Eleven gigabytes are free." }]);
    expect(last("state")).toEqual({ t: "state", s: "listening" });
    expect(settled).toHaveBeenCalledWith(KEY);
    await pass(60_000);
    expect(turns).toHaveLength(1);
  });

  it("waits for words that come after it, and quotes what a short answer answers", async () => {
    const { connect } = setup();
    await connect();
    heard("Book the dentist for me.");
    spoken("Thursday at two or Friday at nine?", 2_000);
    delegation("item_1");
    await pass(400);
    heard("The second", 4_000);
    heard(" one", 4_200);
    await pass(3_000);
    expect(turns[0].text).toBe("> Thursday at two or Friday at nine?\n\nBook the dentist for me. The second one");
    // Said already: the next request does not repeat it.
    heard("And tell my sister.", 9_000);
    delegation("item_2");
    await pass(3_000);
    expect(turns.map((turn) => turn.text).at(-1)).toBe("And tell my sister.");
  });

  it("quotes the question also when its answer comes so soon that it counts to the words before it", async () => {
    const { connect } = setup();
    await connect();
    heard("Book the dentist.", 0);
    delegation("item_1");
    await pass(1_000);
    spoken("Friday?", 400);
    heard(" Yes.", 900);
    delegation("item_2");
    await pass(3_000);
    expect(turns.map((turn) => turn.text)).toEqual(["Book the dentist.", "> Friday?\n\nYes."]);
  });

  it("keeps the question for the short answer when a long request went out without it", async () => {
    const { connect } = setup();
    await connect();
    heard("Please book a dentist appointment for next week, preferably in the morning.");
    spoken("Thursday or Friday?", 1_000);
    delegation("dg_1");
    await pass(4_000);
    heard("Friday.", 9_000);
    delegation("dg_2");
    await pass(4_000);
    expect(turns.map((turn) => turn.text)).toEqual(["Please book a dentist appointment for next week, preferably in the morning.", "> Thursday or Friday?\n\nFriday."]);
  });

  it("on OpenClaw takes the answer of its own run and of no other", async () => {
    assistant = async () => ({ acknowledged: true });
    const { connect } = setup({ gateway: true });
    await connect();
    heard("What is on my calendar for tomorrow morning, before eleven o'clock?");
    delegation("item_1");
    await pass(1_000);
    const final = (runId: string, text: string, sessionKey = KEY) => listener?.("chat", { sessionKey, runId, state: "final", message: { role: "assistant", content: [{ type: "text", text }] } });
    final("another", "Not this one.");
    final("id-1", "Not this chat.", "agent:main:other");
    await pass(0);
    expect(sentOnLine).toEqual([]);
    final("id-1", "Nothing until noon.");
    await pass(0);
    expect(sentOnLine.map((event) => event.content)).toEqual(["Nothing until noon."]);
  });

  it("always gets a word back: for a turn that failed, one that takes too long, and words that never came", async () => {
    const { connect } = setup();
    await connect();
    assistant = async () => { throw new Error("busy"); };
    heard("Please restart the living room lights and then tell me that you did.");
    delegation("item_1");
    await pass(1_000);
    expect(sentOnLine.at(-1)).toMatchObject({ delegation_id: "item_1", content: expect.stringContaining("could not take this request") });
    assistant = () => new Promise(() => {});
    heard("Read the whole archive and write me a summary of every letter in it.", 5_000);
    delegation("item_2");
    await pass(DELEGATION_ANSWER_MAX_MS + 1_000);
    expect(sentOnLine.at(-1)).toMatchObject({ delegation_id: "item_2", content: expect.stringContaining("in the chat") });
    delegation("item_3");
    await pass(4_000);
    expect(sentOnLine.at(-1)).toMatchObject({ delegation_id: "item_3", content: expect.stringContaining("not understood") });
    expect(turns).toHaveLength(2);
  });

  it("for the provider's own tools is none of the box's", async () => {
    const { connect } = setup();
    await connect();
    heard("What is the weather in the mountains going to be like this weekend?");
    delegation("item_1", "responses");
    await pass(4_000);
    expect(turns).toEqual([]);
    expect(sentOnLine).toEqual([]);
  });

  it("the owner hangs up on still reaches the assistant, and so does the one behind it", async () => {
    const { connect, engine, controller, settled } = setup();
    await connect();
    assistant = () => new Promise(() => {});
    heard("Put the dentist into my calendar for Thursday at ten in the morning.");
    delegation("item_1");
    await pass(4_000);
    heard("And remind me on Wednesday evening to look for the papers they wanted.", 9_000);
    delegation("item_2");
    await pass(100);
    void engine.stop("hangup");
    controller.abort();
    await pass(1_000);
    expect(turns.map(({ text, sessionKey }) => [text, sessionKey])).toEqual([
      ["Put the dentist into my calendar for Thursday at ten in the morning.", KEY],
      ["And remind me on Wednesday evening to look for the papers they wanted.", KEY],
    ]);
    expect(settled).not.toHaveBeenCalled(); // both turns are still running
    expect(sentOnLine).toEqual([{ type: "session.close" }]);
  });

  it("takes its own words while an earlier turn is still running", async () => {
    const { connect } = setup();
    await connect();
    let done: (answer: CallTurnAnswer) => void = () => {};
    assistant = () => new Promise((resolve) => { done = resolve; });
    heard("Read the whole archive and write me a summary of every letter in it.");
    delegation("item_1");
    await pass(4_000);
    heard("Put the dentist into my calendar for Thursday at ten in the morning.", 5_000);
    delegation("item_2");
    await pass(4_000);
    heard("And remind me on Wednesday evening to look for the papers they wanted.", 12_000);
    delegation("item_3");
    await pass(4_000);
    expect(turns).toHaveLength(1);
    assistant = async () => ({ acknowledged: false, text: "Done." });
    done({ acknowledged: false, text: "Done." });
    await pass(1_000);
    expect(turns.slice(1).map((turn) => turn.text)).toEqual([
      "Put the dentist into my calendar for Thursday at ten in the morning.",
      "And remind me on Wednesday evening to look for the papers they wanted.",
    ]);
    expect(sentOnLine.map((event) => [event.delegation_id, event.content])).toEqual([["item_1", "Done."], ["item_2", "Done."], ["item_3", "Done."]]);
  });

  it("waits for its own words when only small talk was heard before it", async () => {
    const { connect } = setup();
    await connect();
    heard("Good morning, how are you?");
    spoken("Very well.", 1_000);
    await pass(6_000);
    delegation("item_1");
    await pass(1_000);
    expect(turns).toEqual([]);
    heard("Put the dentist into my calendar for Thursday at ten in the morning.", 7_000);
    await pass(1_000);
    expect(turns.map((turn) => turn.text)).toEqual(["Good morning, how are you? Put the dentist into my calendar for Thursday at ten in the morning."]);
  });

  it("is dropped with the conversation it was asked in", async () => {
    const { connect, engine, controller } = setup();
    await connect();
    assistant = () => new Promise(() => {});
    heard("Put the dentist into my calendar for Thursday at ten in the morning.");
    delegation("item_1");
    await pass(4_000);
    heard("And remind me on Wednesday evening to look for the papers they wanted.", 9_000);
    delegation("item_2");
    await pass(100);
    void engine.stop("cleared");
    controller.abort();
    await pass(10_000);
    expect(turns).toHaveLength(1);
    expect(to("end")).toHaveLength(1);
  });

  it("on Hermes is not waited for once its turn is over without an answer to hand on", async () => {
    const { connect } = setup();
    await connect();
    assistant = async () => ({ acknowledged: true });
    heard("How many letters came in this morning from the insurance company?");
    delegation("item_1");
    await pass(4_000);
    expect(sentOnLine).toMatchObject([{ delegation_id: "item_1", content: expect.stringContaining("in the chat") }]);
  });

  it("keeps an answer within one append, at the end of a sentence, whatever the script", () => {
    expect(fitAppend("Short.")).toBe("Short.");
    for (const sentence of ["All of this is fine to say. ", "Всичко това може да се каже. ", "这些都可以说出来。"]) {
      const cut = fitAppend(sentence.repeat(400));
      expect(cut).toMatch(/[.。] \(The rest of the answer is in the chat\.\)$/);
      expect(cut.length).toBeLessThan(1_100);
      expect(cut.length).toBeGreaterThan(200);
    }
  });
});

it("puts the pieces of what was said together, each side for itself, for the card the call leaves", async () => {
  const { connect, engine } = setup();
  await connect();
  spoken("Good mor", 0);
  heard("Hello", 100);
  spoken("ning.", 200);
  heard(" there.", 300);
  heard("What time is it?", 9_000);
  expect(engine.heard?.().map(({ role, text }) => [role, text])).toEqual([["assistant", "Good morning."], ["user", "Hello there."], ["user", "What time is it?"]]);
});

it("a pause inside a sentence does not break it in two", async () => {
  const { engine, connect } = setup();
  await connect();
  // The times of a real call: spelling a name out leaves the voice's clock 2.6 s behind.
  spoken(" Let me check.", 13_000);
  spoken(" The hostname is nanolab2-s0527", 21_800);
  spoken(",", 25_600);
  spoken(" and it has about 398 gigabytes free.", 26_000);
  heard("Thank you.", 30_000);
  expect(engine.heard?.().map(({ role, text }) => [role, text])).toEqual([
    ["assistant", "Let me check."],
    ["assistant", "The hostname is nanolab2-s0527, and it has about 398 gigabytes free."],
    ["user", "Thank you."],
  ]);
});

describe("the wish to end the call", () => {
  const finished = () => events.flatMap((event) => (event.t === "transcript" && event.final ? [[event.role, event.text]] : []));

  it("is told the shell as one finished sentence, once the owner has stopped", async () => {
    const { connect, engine } = setup();
    await connect();
    heard("Close", 1000);
    await pass(600);
    heard(" the call.", 1600);
    await pass(900);
    expect(finished()).toEqual([]);
    await pass(200);
    expect(finished()).toEqual([["user", "Close the call."]]);
    heard(" Bye", 5000);
    void engine.stop("hangup");
    await pass(5_000);
    expect(finished()).toHaveLength(1);
  });

  it("is no turn for the assistant when the voice hands it over, before the hang-up or after it", async () => {
    const { connect, engine } = setup();
    await connect();
    heard("Close the call, please.", 1000);
    delegation("d1");
    await pass(700);
    expect(finished()).toEqual([["user", "Close the call, please."]]);
    heard("Hang up.", 9000);
    delegation("d2");
    void engine.stop("hangup");
    await pass(5_000);
    expect(turns).toEqual([]);
    expect(sentOnLine).toEqual([{ type: "session.close" }]);
  });

  it("in any other words is the assistant's, which has a tool for it", async () => {
    const { connect } = setup();
    await connect();
    heard("I think you may disconnect us now.", 1000);
    delegation("d1");
    await pass(1_500);
    expect(turns.map((turn) => turn.text)).toEqual(["I think you may disconnect us now."]);
  });

  it("goes to the assistant also when the voice only says that it is ending the call, and once", async () => {
    const { connect } = setup();
    await connect();
    heard("I think we are finished here, so you may go ahead and disconnect us.", 1000);
    spoken("All right, ending the call now.", 2000);
    await pass(2_400);
    expect(turns).toEqual([]);
    await pass(200);
    expect(turns.map((turn) => turn.text)).toEqual(["I think we are finished here, so you may go ahead and disconnect us."]);
    // A delegation that comes for the same words after all is no second turn, and nobody asks the owner to repeat them.
    delegation("d1");
    await pass(5_000);
    expect(turns).toHaveLength(1);
    expect(sentOnLine).toEqual([expect.objectContaining({ delegation_id: "d1", content: expect.stringContaining("in the chat") })]);
  });

  it("that waited behind another turn is dropped with its call: the owner may be in the next one", async () => {
    const { connect, engine } = setup();
    await connect();
    let answered!: () => void;
    assistant = () => new Promise((resolve) => { answered = () => resolve({ acknowledged: false, text: "Done." }); });
    heard("Put the dentist into my calendar.", 1000);
    delegation("d1");
    await pass(3_000);
    heard("You may disconnect us now.", 9000);
    await pass(3_000);
    void engine.stop("hangup");
    answered();
    await pass(3_000);
    expect(turns.map((turn) => turn.text)).toEqual(["Put the dentist into my calendar."]);
  });

  it("is not read into a goodbye, a request not to end it, or words already handed over", async () => {
    const { connect } = setup();
    await connect();
    heard("Okay Mum, bye bye, see you tomorrow.", 1000);
    await pass(4_000);
    heard("Please don't end the call.", 9000);
    await pass(4_000);
    expect(turns).toEqual([]);
    heard("You may disconnect us now.", 20_000);
    delegation("d1");
    await pass(10_000);
    expect(turns).toHaveLength(1);
  });
});
