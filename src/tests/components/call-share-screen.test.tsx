import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCall, type CallHost, type UseCallOptions } from "@/hooks/useCall";
import { CALL_GOODBYE_MS, CALL_MAX_MS, CALL_PAUSE_MAX_MS } from "@/lib/call/call-state";
import type { CallEngineId, CallTurn } from "@/lib/call/engine";
import { createClawboxAiLiveEngine } from "@/lib/call/engine-clawbox-ai-live";
import { createOpenclawLiveEngine } from "@/lib/call/engine-openclaw-live";
import type { EndedCall } from "@/lib/call/ended-call";
import type { ScreenWord } from "@/lib/call/open-calls";
import { FakeGatewaySocket, FakeMic, FakePeer, FakeTrack, fakeTalkGateway } from "@/tests/helpers/fake-call";

/**
 * A screen shared in a call (TASK-4113), over the shell and the real live
 * engines: only a press starts it, nothing of it leaves the page unasked, and
 * there is no way out of a call that leaves it shared.
 */

const KEY = "agent:main:main";
const PICTURE = "/9j/THE-SCREEN";

/** What the browser hands over once the person has chosen a screen. */
class FakeDisplay {
  tracks = [Object.assign(new FakeTrack(), { kind: "video", muted: false })];
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks; }
}

const displays: FakeDisplay[] = [];
const mics: FakeMic[] = [];
const shared = () => displays.flatMap((display) => display.tracks).filter((track) => track.readyState === "live");
const pass = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const getDisplayMedia = vi.fn();
const drawn = vi.fn();

/** `asShipped`: with the engine as the page makes it, on the browser's own peer and fetch. */
function call(id: CallEngineId = "openclaw-live", asShipped = false) {
  const socket = new FakeGatewaySocket();
  const gateway = fakeTalkGateway();
  const peers: (FakePeer & { sent: Record<string, unknown>[] })[] = [];
  const turns: CallTurn[] = [];
  const ended: EndedCall[] = [];
  const traffic: string[] = [];
  let ids = 0;
  const held: { callId: string; sessionKey: string }[] = [];
  let asked: { end: () => boolean; pause: () => boolean; screen: (what: "look" | "stop") => ScreenWord } | null = null;
  const doFetch = (async (url: URL | string, init?: RequestInit) => {
    traffic.push(String(init?.body ?? ""));
    if (String(url).endsWith("/start")) return Response.json({ id: `lc_${++ids}`, sdp: "v=0 answer" }, { status: 201 });
    if (String(url).includes("/state")) return Response.json({ live: null });
    return String(url).startsWith("/setup-api") ? Response.json({}) : new Response("v=0 answer", { status: 201 });
  }) as typeof fetch;
  const createPeer = () => {
    const peer = Object.assign(new FakePeer(), { sent: [] as Record<string, unknown>[], localDescription: { sdp: "v=0 offer" } });
    const channel = peer.createDataChannel.bind(peer);
    peer.createDataChannel = (label: string) => Object.assign(channel(label), { send: (raw: string) => { peer.sent.push(JSON.parse(raw)); } });
    peers.push(peer);
    return peer as unknown as RTCPeerConnection;
  };
  const host: CallHost = {
    sessionKey: () => KEY,
    socket: () => (id === "openclaw-live" ? socket as unknown as WebSocket : null),
    request: gateway.request,
    sendTurn: async (turn) => { turns.push(turn); return { acknowledged: false, text: "Done." }; },
    holdLine: (one, end, pause, screen) => { held.push(one); asked = { end, pause, screen }; return () => {}; },
    onEnded: (one) => ended.push(one),
  };
  const options: UseCallOptions = {
    allowed: true, engine: id, voice: "cove", host,
    createEngine: (_id, { gateway: line, voice, newId, host: { sendTurn } }) => (id === "openclaw-live"
      ? createOpenclawLiveEngine({ gateway: line!, voice, createPeer, fetch: doFetch })
      : createClawboxAiLiveEngine({ gateway: line, sendTurn, newId, createPeer, fetch: doFetch })),
  };
  if (asShipped) {
    delete options.createEngine;
    vi.stubGlobal("fetch", doFetch);
    vi.stubGlobal("RTCPeerConnection", function () { return createPeer(); });
  }
  const hook = renderHook((props: UseCallOptions) => useCall(props), { initialProps: options });
  let clock = 0;
  const rig = {
    hook, socket, peers, turns, held, ended, gateway, traffic,
    now: () => hook.result.current,
    /** The assistant's tool, as the box passes it on. */
    look: () => { let word: ScreenWord | null = null; act(() => { word = asked!.screen("look"); }); return word as ScreenWord | null; },
    stopByTool: () => { let word: ScreenWord | null = null; act(() => { word = asked!.screen("stop"); }); return word as ScreenWord | null; },
    endByTool: () => act(() => { asked!.end(); }),
    signOut: () => hook.rerender({ ...options, allowed: false }),
    pauseAfter: (silenceMinutes: number) => hook.rerender({ ...options, silenceMinutes }),
    say: async (text: string) => {
      if (id === "openclaw-live") act(() => peers.at(-1)!.event({ type: "turn.done", turn: { role: "user", transcript: text } }));
      else {
        const start_ms = clock += 5_000;
        act(() => peers.at(-1)!.event({ type: "session.input_transcript.delta", delta: text, start_ms, end_ms: start_ms + 200 }));
        await pass(1_100);
      }
      await pass();
    },
    place: async () => { act(() => hook.result.current.start()); await pass(); expect(hook.result.current.state.phase).toBe("listening"); },
    share: async () => { act(() => hook.result.current.shareScreen()); await pass(); },
  };
  return rig;
}
type Rig = ReturnType<typeof call>;

beforeEach(() => {
  vi.useFakeTimers();
  displays.length = 0;
  mics.length = 0;
  drawn.mockReset();
  getDisplayMedia.mockReset().mockImplementation(async () => { const display = new FakeDisplay(); displays.push(display); return display; });
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  vi.stubGlobal("MediaRecorder", class {});
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: async () => { const mic = new FakeMic(); mics.push(mic); return mic; }, getDisplayMedia }, configurable: true });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(3840);
  vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(2160);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(HTMLMediaElement.HAVE_ENOUGH_DATA);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: drawn } as never);
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(`data:image/jpeg;base64,${PICTURE}`);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("sharing ends", () => {
  const ways: [name: string, leave: (rig: Rig) => void | Promise<void>][] = [
    ["hanging up", (rig) => act(() => rig.now().hangUp())],
    ["the owner's own words for it", async (rig) => { await rig.say("Hang up, please."); await pass(CALL_GOODBYE_MS + 100); }],
    ["the assistant's tool for it", async (rig) => { rig.endByTool(); await pass(CALL_GOODBYE_MS + 100); }],
    ["the conversation being cleared", (rig) => act(() => rig.now().hangUpIn(KEY))],
    ["an error: the peer fails", (rig) => act(() => rig.peers.at(-1)!.become("failed"))],
    ["the page going away", () => { act(() => { window.dispatchEvent(new Event("pagehide")); }); }],
    ["a lost gateway", (rig) => act(() => rig.socket.lose())],
    ["the provider closing the session", (rig) => act(() => rig.socket.frame("talk.event", { voiceSessionId: "vs-1", talkEvent: { type: "session.closed" } }))],
    ["the microphone being unplugged", () => act(() => mics[0].tracks[0].unplug())],
    ["signing out", (rig) => rig.signOut()],
    ["the time limit", () => pass(CALL_MAX_MS)],
    ["a pause that nobody ends", async (rig) => { act(() => rig.now().pause()); await pass(CALL_PAUSE_MAX_MS); }],
    ["the chat of the call closing", (rig) => rig.hook.unmount()],
  ];

  it.each(ways)("with the call, after %s", async (_name, leave) => {
    const rig = call();
    await rig.place();
    await rig.share();
    expect(rig.now().sharing).toBe(true);
    expect(shared()).toHaveLength(1);
    await leave(rig);
    expect(shared(), "nothing is captured any more").toHaveLength(0);
    expect(rig.look(), "and no picture is given").toBe("not_sharing");
    if (_name !== "the chat of the call closing") expect(rig.now().sharing).toBe(false);
    expect(mics.flatMap((mic) => mic.tracks).filter((track) => track.readyState === "live")).toHaveLength(0);
  });

  it.each<[string, (rig: Rig) => void | Promise<void>]>([
    ["the browser's own Stop, or the shared window closing", () => act(() => displays[0].tracks[0].unplug())],
    ["Stop on the call", (rig) => act(() => rig.now().stopSharing())],
    ["the words for it", (rig) => rig.say("Okay, stop sharing my screen, please.")],
    ["the words for it in Bulgarian", (rig) => rig.say("Спри споделянето на екрана.")],
    ["the assistant's tool for it", (rig) => { expect(rig.stopByTool()).toBe("stopped"); }],
  ])("and the call goes on, after %s", async (_name, stop) => {
    const rig = call();
    await rig.place();
    await rig.share();
    await stop(rig);
    expect(shared()).toHaveLength(0);
    expect(rig.now().sharing).toBe(false);
    expect(rig.look()).toBe("not_sharing");
    expect(rig.stopByTool()).toBe("not_sharing");
    expect(rig.now().state.phase).toBe("listening");
    // And can begin anew, on another press.
    await rig.share();
    expect(shared()).toHaveLength(1);
  });

  it.each<[string, (rig: Rig) => void | Promise<void>]>([
    ["the assistant's tool", (rig) => { expect(rig.stopByTool()).toBe("stopped"); }],
    ["the words for it", (rig) => rig.say("Stop sharing my screen.")],
  ])("before it has begun, when the screen is chosen only after %s", async (_name, stop) => {
    const choose: (() => FakeDisplay)[] = [];
    getDisplayMedia.mockImplementation(() => new Promise((resolve) => { choose.push(() => { const display = new FakeDisplay(); displays.push(display); resolve(display); return display; }); }));
    const rig = call();
    await rig.place();
    await rig.share();
    await stop(rig);
    // Another press, while the browser still asks about the first.
    await rig.share();
    choose[0]();
    await pass();
    expect(shared()).toHaveLength(0);
    expect(rig.now().sharing).toBe(false);
    choose[1]();
    await pass();
    expect(shared()).toHaveLength(1);
    expect(rig.now().sharing).toBe(true);
  });

  it("before it has begun, when the screen is chosen only after the call is over", async () => {
    let choose = () => {};
    getDisplayMedia.mockImplementationOnce(() => new Promise((resolve) => { choose = () => { const display = new FakeDisplay(); displays.push(display); resolve(display); }; }));
    const rig = call();
    await rig.place();
    await rig.share();
    act(() => rig.now().hangUp());
    choose();
    await pass();
    expect(displays).toHaveLength(1);
    expect(shared()).toHaveLength(0);
    expect(rig.now().sharing).toBe(false);
  });
});

describe("a screen is shared", () => {
  it("by the person's press alone: no word, no tool and no call starts it", async () => {
    const rig = call();
    await rig.place();
    await rig.say("Share my screen.");
    expect(rig.look()).toBe("not_sharing");
    expect(rig.stopByTool()).toBe("not_sharing");
    act(() => rig.now().pause());
    act(() => rig.now().resume());
    await pass(300);
    expect(getDisplayMedia).not.toHaveBeenCalled();
    await rig.share();
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    // The picture alone: no sound of the computer goes along.
    expect(getDisplayMedia.mock.calls[0][0]).toMatchObject({ audio: false });
  });

  it("not without a call, not twice, and not when the person chooses nothing", async () => {
    const rig = call();
    await rig.share();
    expect(getDisplayMedia).not.toHaveBeenCalled();
    await rig.place();
    getDisplayMedia.mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    await rig.share();
    expect(rig.now().sharing).toBe(false);
    expect(rig.now().state.phase).toBe("listening");
    await rig.share();
    await rig.share();
    expect(displays).toHaveLength(1);
  });
});

describe("a picture of it", () => {
  it.each(["openclaw-live", "clawbox-ai-live"] as const)("is taken when asked for and at no other time, and is in nothing the %s call keeps or sends", async (id) => {
    const rig = call(id);
    await rig.place();
    await rig.share();
    await rig.say("What is on my screen?");
    await pass(60_000);
    expect(drawn).not.toHaveBeenCalled();
    expect(rig.look()).toEqual({ picture: PICTURE });
    expect(drawn).toHaveBeenCalledTimes(1);
    // The whole of a large screen, made small enough to be sent.
    expect(drawn.mock.calls[0].slice(3)).toEqual([1920, 1080]);
    act(() => rig.now().hangUp());
    await pass();
    const kept = JSON.stringify([rig.ended, rig.turns, rig.peers.map((peer) => peer.sent), rig.traffic, rig.gateway.calls]);
    expect(rig.ended).toHaveLength(1);
    expect(kept).not.toContain("THE-SCREEN");
  });

  it("is not taken during a pause, and is again when the call goes on, without asking the browser anew", async () => {
    const rig = call();
    await rig.place();
    await rig.share();
    act(() => rig.now().pause());
    expect(rig.now().sharing).toBe(true);
    expect(rig.look()).toBe("paused");
    await pass(60_000);
    expect(rig.look()).toBe("paused");
    expect(drawn).not.toHaveBeenCalled();
    act(() => rig.now().resume());
    await pass(300);
    expect(rig.now().state.phase).toBe("listening");
    expect(rig.look()).toEqual({ picture: PICTURE });
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    act(() => rig.now().pause());
    act(() => rig.now().stopSharing());
    expect(shared()).toHaveLength(0);
  });

  it("is not taken once the call has paused by itself, and the sharing is still there when it goes on (TASK-4114)", async () => {
    const rig = call();
    rig.pauseAfter(5);
    await rig.place();
    await rig.share();
    await pass(4 * 60_000 + 45_000);
    expect(rig.now().pausesSoon).toBe(true);
    expect(rig.look(), "seen until the pause").toEqual({ picture: PICTURE });
    await pass(15_000);
    expect(rig.now().state.phase).toBe("paused");
    expect([rig.now().sharing, rig.look()]).toEqual([true, "paused"]);
    act(() => rig.now().resume());
    await pass(10_000);
    expect(rig.now().state.phase).toBe("listening");
    expect(rig.look()).toEqual({ picture: PICTURE });
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  });

  it("is none while the browser gets no picture of what is shared", async () => {
    const rig = call();
    await rig.place();
    await rig.share();
    displays[0].tracks[0].muted = true;
    expect(rig.look()).toBe("no_picture");
    expect(drawn).not.toHaveBeenCalled();
  });

  it.each([[900_000, 540_000], [1_500_000, 525_000], [3_000_000, 466_666], [9_000_000, null]])("of a screen full of detail (%i) is made small enough for a slow line, or is none (TASK-4113)", async (size, sent) => {
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockImplementation(function (this: HTMLCanvasElement, _type, quality) {
      return `data:image/jpeg;base64,${"x".repeat(size * Number(quality) * (this.width / 1920) ** 2)}`;
    });
    const rig = call();
    await rig.place();
    await rig.share();
    expect(rig.look()).toEqual(sent ? { picture: "x".repeat(sent) } : "no_picture");
  });

  it("is none before the first frame, though its size is known (TASK-4113)", async () => {
    const rig = call();
    await rig.place();
    await rig.share();
    const ready = vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(HTMLMediaElement.HAVE_METADATA);
    expect(rig.look()).toBe("no_picture");
    expect(drawn).not.toHaveBeenCalled();
    ready.mockReturnValue(HTMLMediaElement.HAVE_CURRENT_DATA);
    expect(rig.look()).toEqual({ picture: PICTURE });
  });
});

describe("the assistant knows", () => {
  it.each(["openclaw-live", "clawbox-ai-live"] as const)("on %s: the voice is told quietly, also in the session after a pause, and when it is over", async (id) => {
    const rig = call(id);
    const told = () => rig.peers.at(-1)!.sent.filter((event) => /append$/.test(String(event.type)))
      .map((event) => ({ quiet: event.type === "session.thinking.append" || event.channel === "commentary", said: JSON.stringify(event.content) }));
    await rig.place();
    expect(told()).toEqual([]);
    await rig.share();
    expect(told()).toEqual([{ quiet: true, said: expect.stringMatching(/shares their screen.*Never guess/) }]);
    act(() => rig.now().pause());
    act(() => rig.now().resume());
    await pass(300);
    expect(rig.peers).toHaveLength(2);
    expect(told().filter(({ said }) => /shares their screen in this call now/.test(said))).toHaveLength(1);
    act(() => rig.now().stopSharing());
    expect(told().at(-1)).toEqual({ quiet: true, said: expect.stringMatching(/no longer shares/) });
  });

  it("with each turn while a screen is shared, and with none after", async () => {
    const rig = call("clawbox-ai-live");
    const ask = async (id: string, text: string) => {
      await rig.say(text);
      act(() => rig.peers.at(-1)!.event({ type: "session.delegation.created", delegation: { id, target: "client" } }));
      await pass(1_000);
    };
    await rig.place();
    await ask("d1", "What is the time in Tokyo now?");
    await rig.share();
    await ask("d2", "Which button do I press here?");
    act(() => rig.now().stopSharing());
    await ask("d3", "And what is the weather like there?");
    expect(rig.turns.map((turn) => turn.sharesScreen)).toEqual([undefined, true, undefined]);
  });

  it("in no turn but one of the call the screen is shared in: each names its call, also after a pause", async () => {
    const rig = call("clawbox-ai-live", true);
    const ask = async (id: string, text: string) => {
      await rig.say(text);
      act(() => rig.peers.at(-1)!.event({ type: "session.delegation.created", delegation: { id, target: "client" } }));
      await pass(1_000);
    };
    await rig.place();
    await ask("d1", "What is the time in Tokyo now?");
    act(() => rig.now().pause());
    await pass(1_000);
    act(() => rig.now().resume());
    await pass(2_000);
    await ask("d2", "And what is it in Lisbon?");
    act(() => rig.now().hangUp());
    await pass(3_000);
    await rig.place();
    await ask("d3", "Which button do I press here?");
    const [first, second] = rig.held.map((one) => one.callId);
    expect(rig.held).toHaveLength(2);
    expect(second).not.toBe(first);
    const names = rig.turns.map((turn) => turn.idempotencyKey);
    expect(names.map((name) => name.replace(/-\d+$/, ""))).toEqual([first, first, second]);
    expect(new Set(names).size).toBe(3);
    // What Hermes takes for a turn's id.
    for (const name of names) expect(name).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
  });

  it("of a wish to stop in other words, that the voice handed to nobody", async () => {
    const rig = call("clawbox-ai-live");
    await rig.place();
    const wish = "I think we have seen enough, so you can end the sharing of this window now.";
    await rig.say(wish);
    await pass(3_000);
    expect(rig.turns).toEqual([]);
    await rig.share();
    await rig.say(wish);
    await pass(3_000);
    expect(rig.turns).toHaveLength(1);
    expect(rig.turns[0].text).toContain("end the sharing of this window");
  });
});
