import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CallSettings from "@/components/CallSettings";
import { useChatCall } from "@/components/ChatCall";
import Mascot from "@/components/Mascot";
import { PhoneNavHandle } from "@/components/PhoneGestureLayer";
import WakeWord from "@/components/WakeWord";
import WakeWordSetup, { TRY_MS } from "@/components/WakeWordSetup";
import { CALL_LOCK, claimCallLine, forgetCall, isCallLineTaken, WAKE_LOCK } from "@/lib/call/call-state";
import { CALL_REQUEST_MS } from "@/lib/ui-events";
import type { CallEngine } from "@/lib/call/engine";
import type { CallReadiness } from "@/lib/call/pick";
import { WAKE_CHUNK } from "@/lib/call/wake-detector";
import { WAKE_PHRASES, type WakePhrase } from "@/lib/call/wake-phrases";
import { listenForPhrase, setWakePage, switchWakeWord, WAKE_COOLDOWN_MS } from "@/lib/call/wake-listen";
import type { WakeStatus } from "@/lib/call/wake-store";
import type { WakeWorkerAnswer, WakeWorkerRequest } from "@/lib/call/wake-worker";
import type { HarnessAdapter } from "@/lib/harness/transport";
import { markChatRecording } from "@/lib/chat-voice-input";
import { I18nProvider } from "@/lib/i18n";
import { startScreenRecording, stopScreenRecording } from "@/lib/screenshot/recorder";
import { NOTICE_AUTO_HIDE_MS } from "@/lib/use-auto-hide";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { FakeMic } from "@/tests/helpers/fake-call";

/** The wake phrase on the desktop: what it starts, when it listens, and what the owner sees of it. */

const engineStarts = vi.fn();
vi.mock("@/lib/call/engine-simple", () => ({
  createSimpleCallEngine: (): CallEngine => ({
    id: "simple", fullDuplex: false, start: async () => { engineStarts(); }, setMuted() {}, interrupt() {}, outputLevel: () => 0, stop: async () => {},
  }),
}));

/** The crab's own memory: what it saves late would be a request in the next test. */
vi.mock("@/lib/client-kv", () => ({ get: () => null, getJSON: () => null, set() {}, setJSON() {}, remove() {} }));

interface FakeWakeMic { chunks: { onmessage: ((event: { data: Float32Array }) => void) | null }; waiting: boolean; resume: () => Promise<void>; stop: () => void; live: boolean; lost: () => void; /** The sound starts: every `resume` so far is answered. */ start: () => void; /** Its first sound has come. */ sound: Promise<void> }
let wakeMics: FakeWakeMic[];
let openFails: Error | null;
let waiting: boolean;
/** The microphone opens, and brings no sound until its `start`. */
let muted: boolean;
/** For so long after a call the system still keeps its microphone from everybody else. */
let freedLateMs: number;
/** So many uploads arrive; the next one does not. */
let uploads: number;
/** What happens while the microphone is still opening. */
let opening: ((mic: FakeWakeMic) => Promise<void>) | null;
vi.mock("@/lib/call/wake-mic", () => ({
  openWakeMic: async (lost: () => void, signal: AbortSignal) => {
    if (openFails) throw openFails;
    if (callMics.some((mic) => Date.now() < mic.tracks[0].stoppedAt + freedLateMs)) { refused += 1; throw new DOMException("Could not start audio source", "NotReadableError"); }
    // As the browser does it: `resume` stays without an answer until the sound starts, and in a press it starts at once. A finger has pressed when it is lifted.
    let asked: (() => void)[] = [];
    let pressed = !waiting;
    window.addEventListener("pointerdown", (event) => { if (event.pointerType !== "touch") pressed = true; }, { capture: true });
    window.addEventListener("pointerup", () => { pressed = true; }, { capture: true });
    let comes = () => {};
    const sound = new Promise<void>((done) => { comes = done; });
    if (!waiting && !muted) comes();
    const start = () => { for (const done of asked) done(); asked = []; comes(); };
    const resume = () => new Promise<void>((done) => { asked.push(done); if (pressed) start(); });
    const mic: FakeWakeMic = { chunks: { onmessage: null }, waiting, resume, live: true, stop: () => { mic.live = false; }, lost, start, sound };
    wakeMics.push(mic);
    signal.addEventListener("abort", mic.stop, { once: true });
    await opening?.(mic);
    return mic;
  },
}));

/** Phrases whose files are not on the box, and phrases whose files do not load. */
const missing = new Set<WakePhrase>();
const damaged = new Set<WakePhrase>();
/** What the box holds for the phrases that are not the chosen one. */
const others = new Map<WakePhrase, Partial<WakeStatus>>();
const held = (phrase: WakePhrase): WakeStatus => ({
  ...(phrase === status.phrase ? status : { voice: `v-${phrase}`, samples: [], check: null, ...others.get(phrase) }), phrase, version: missing.has(phrase) ? null : "1",
});

/** What the box does to one phrase's recordings, the chosen one's or not. */
const change = (phrase: WakePhrase, to: Partial<WakeStatus>) => { if (phrase === status.phrase) status = { ...status, ...to }; else others.set(phrase, { ...held(phrase), ...to }); };
/** The owner picks another phrase in another tab. */
let picks = 0;
function pickElsewhere(phrase: WakePhrase) {
  const chosen = held(phrase);
  others.set(status.phrase, status);
  status = chosen;
  act(() => { window.dispatchEvent(new StorageEvent("storage", { key: "clawbox-wake-phrase", newValue: `${phrase} ${picks += 1}` })); });
}

let workers: FakeWorker[];
class FakeWorker {
  onmessage: ((event: { data: WakeWorkerAnswer }) => void) | null = null;
  onerror: (() => void) | null = null;
  asked: WakeWorkerRequest[] = [];
  gone = false;
  constructor() { workers.push(this); }
  postMessage(request: WakeWorkerRequest) {
    this.asked.push(request);
    if (request.t === "load") queueMicrotask(() => this.say({ t: damaged.has(request.phrase) ? "no_model" : "loaded" }));
    if (request.t === "listen") void wakeMics.at(-1)!.sound.then(() => act(() => this.say({ t: "hearing" })));
    if (request.t === "train") queueMicrotask(() => this.say({ t: "trained", check: trained }));
  }
  terminate() { this.gone = true; }
  say(data: WakeWorkerAnswer) { if (!this.gone) this.onmessage?.({ data }); }
  hear() { act(() => this.say({ t: "heard", pcm: new ArrayBuffer(8) })); }
}

/** Web Locks, as the browser keeps them for all its tabs: in line, one holder or several that share. */
class FakeLocks {
  held: { name: string; shared: boolean; drop: () => void }[] = [];
  line: { name: string; shared: boolean; go: () => void }[] = [];
  request(name: string, options: { signal?: AbortSignal; steal?: boolean; mode?: string }, work: () => unknown) {
    return new Promise<void>((resolve, reject) => {
      const shared = options.mode === "shared";
      const mine = { name, shared, drop: () => reject(new DOMException("stolen", "AbortError")) };
      const free = () => { this.held = this.held.filter((one) => one !== mine); this.next(); };
      const go = () => { this.held.push(mine); void Promise.resolve().then(work).then(() => resolve(), reject).finally(free); };
      if (options.steal) {
        const robbed = this.held.filter((one) => one.name === name);
        this.held = this.held.filter((one) => one.name !== name);
        for (const one of robbed) one.drop();
        go();
        return;
      }
      const waiting = { name, shared, go };
      const leave = () => { this.line = this.line.filter((one) => one !== waiting); reject(new DOMException("gone", "AbortError")); this.next(); };
      if (options.signal?.aborted) { leave(); return; }
      options.signal?.addEventListener("abort", () => { if (this.line.includes(waiting)) leave(); });
      this.line.push(waiting);
      this.next();
    });
  }
  async query() { return { held: this.held.map(({ name, shared }) => ({ name, mode: shared ? "shared" : "exclusive" })) }; }
  next() {
    const blocked = new Set<string>();
    for (const one of [...this.line]) {
      const holders = this.held.filter((other) => other.name === one.name);
      if (blocked.has(one.name) || holders.some((other) => !other.shared || !one.shared)) { blocked.add(one.name); continue; }
      this.line = this.line.filter((other) => other !== one);
      one.go();
    }
  }
}
/** What a call does to the locks, from a tab of its own. */
function callInAnotherTab() {
  let over = () => {};
  void navigator.locks.request(CALL_LOCK, { mode: "shared" }, () => new Promise<void>((done) => { over = done; }));
  void navigator.locks.request(WAKE_LOCK, { steal: true }, () => {}).catch(() => {});
  return () => over();
}

const READY: CallReadiness = {
  engine: "simple", reason: null, pending: false, preference: "auto", voice: "cove", silenceMinutes: 5,
  available: { "openclaw-live": false, simple: true }, liveSupported: false, assistantName: "Nova",
};
const CHECK = { weights: [1], bias: 0, threshold: 0.7 };
/** What `/users/me` says of the flag (wake-word-switch.ts). */
let flag: boolean;
let readiness: Partial<CallReadiness>;
let status: WakeStatus;
/** The box does not save the choice of a phrase. */
let patchFails: boolean;
/** What the box takes its time for, before it says which phrase it has. */
let statusRead: ((signal?: AbortSignal | null) => Promise<void>) | null;
/** What the chat hands to the popup around it. */
let chatCall: ReturnType<typeof useChatCall>;
let trained: typeof CHECK | null;
/** The box no longer offers the setup. */
let setupOver: boolean;
let callMics: (FakeMic & { tracks: { stoppedAt: number }[] })[];
/** How often the wake phrase was told that the microphone is taken. */
let refused: number;
/** The assistant's `call_end`, as the box hands it to the page that holds the call. */
let assistantEnds: () => void;
const asked: { method: string; path: string }[] = [];
const wakeRequests = () => asked.filter((one) => one.path.includes("wake-word"));

beforeEach(() => {
  engineStarts.mockReset();
  wakeMics = [];
  workers = [];
  callMics = [];
  openFails = null;
  waiting = false;
  muted = false;
  freedLateMs = 0;
  refused = 0;
  uploads = Infinity;
  opening = null;
  flag = true;
  _resetSessionUserForTest();
  readiness = {};
  trained = CHECK;
  setupOver = false;
  status = { phrase: "Hey Mycroft", version: "1", voice: "v1", samples: [], check: null };
  statusRead = null;
  patchFails = false;
  for (const one of [missing, damaged, others]) one.clear();
  asked.length = 0;
  window.localStorage.clear();
  setWakePage({ on: false, listening: "off", heard: null, training: false, said: null });
  Object.defineProperty(window, "isSecureContext", { value: true, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", {
    value: Object.assign(new EventTarget(), { getUserMedia: async () => {
      const mic = new FakeMic();
      const track = Object.assign(mic.tracks[0], { stoppedAt: -Infinity, stop() { track.readyState = "ended"; track.stoppedAt = Date.now(); } });
      callMics.push(Object.assign(mic, { tracks: [track] }));
      return mic;
    } }), configurable: true,
  });
  Object.defineProperty(navigator, "locks", { value: new FakeLocks(), configurable: true });
  vi.stubGlobal("MediaRecorder", class {});
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    asked.push({ method, path: url });
    if (url === "/setup-api/users/me") return Response.json({ username: "clawbox", isOwner: true, ...(flag && { wakeWord: true }) });
    if (url.startsWith("/setup-api/pets")) return Response.json({ supported: false });
    if (url.includes("/call/readiness")) return Response.json({ ...READY, ...readiness });
    if (url.includes("/call/live") && method === "GET") { await new Promise<void>((done) => { assistantEnds = done; }); return Response.json({ end: true }); }
    if (url.includes("&sample=")) return new Response(new Uint8Array(8));
    if (method === "GET") await statusRead?.(init?.signal);
    const query = new URL(url, "https://box.example").searchParams;
    const named = (query.get("phrase") ?? WAKE_PHRASES.find((one) => held(one).voice === query.get("voice")) ?? status.phrase) as WakePhrase;
    if (query.get("setup") === "over") { if (patchFails) return new Response(null, { status: 503 }); setupOver = true; return Response.json(status); }
    if (method === "PATCH") {
      if (patchFails) return new Response(null, { status: 500 });
      const chosen = held(named);
      others.set(status.phrase, status);
      status = chosen;
    }
    const kind = /kind=(phrase|other)/.exec(url)?.[1] as "phrase" | "other" | undefined;
    if (method === "POST" && (uploads -= 1) < 0) return new Response(null, { status: 500 });
    if (method === "POST" && kind) change(named, { samples: [...held(named).samples, { id: `${kind}-${held(named).samples.length + 1}`, kind }] });
    if (method === "PUT") change(named, { check: JSON.parse(String(init?.body)) });
    if (method === "DELETE") change(named, { samples: [], check: null });
    const mayOffer = !setupOver && WAKE_PHRASES.every((one) => !held(one).check);
    return Response.json({ ...held(named), ...(method === "GET" && { setup: mayOffer }) });
  });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** The desktop, reduced to the listener and the chat that answers it. */
function Desktop({ ready = true, open = true }: { ready?: boolean; open?: boolean }) {
  const call = useChatCall({
    mayCall: true, isOwner: true, ready, activeKey: "main", messages: [], adapter: {} as HarnessAdapter, answersRequests: true, open,
    sessionKey: () => "main", socket: () => null, request: async () => ({}), reload: () => {}, scrollToBottom: () => {},
  });
  useEffect(() => { chatCall = call; });
  return <><WakeWord />{call.view}</>;
}
const listening = async (n = 1) => {
  await waitFor(() => expect(wakeMics).toHaveLength(n));
  expect(wakeMics[n - 1].live).toBe(true);
  return workers.at(-1)!;
};
const inCall = () => waitFor(() => expect(screen.getByTestId("call-card").getAttribute("data-phase")).toBe("listening"));

describe("the wake phrase", () => {
  it("is off until the owner switches it on: no microphone, no worker, not even a question to the box", async () => {
    render(<Desktop />);
    await act(async () => {});
    expect(wakeMics).toHaveLength(0);
    expect(workers).toHaveLength(0);
    expect(wakeRequests()).toHaveLength(0);
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
  });

  it("starts the chat's own call once, with the microphone let go first, and listens again after it", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    worker.hear();
    worker.hear();
    expect(wakeMics[0].live).toBe(false);
    await pass(10);
    expect(screen.getByTestId("call-card").getAttribute("data-phase")).toBe("listening");
    expect(engineStarts).toHaveBeenCalledTimes(1);
    expect(callMics).toHaveLength(1);

    // During the call: no microphone of its own, no sign, however long it lasts.
    await pass(WAKE_COOLDOWN_MS * 3);
    expect(wakeMics).toHaveLength(1);
    expect(workers.every((one) => one.gone)).toBe(true);
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();

    fireEvent.click(screen.getByTestId("call-end"));
    await pass(10);
    expect(wakeMics).toHaveLength(2);
    expect(wakeMics[1].live).toBe(true);
    expect(engineStarts).toHaveBeenCalledTimes(1);
  });

  it("pauses for a call placed with the button, and for one in another tab", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    let line: ReturnType<typeof claimCallLine> = null;
    act(() => { line = claimCallLine(); });
    await waitFor(() => expect(wakeMics[0].live).toBe(false));
    act(() => line!.release());
    await listening(2);

    const over = callInAnotherTab();
    await waitFor(() => expect(wakeMics[1].live).toBe(false));
    await act(async () => {});
    expect(wakeMics).toHaveLength(2);
    over();
    await listening(3);
  });

  it("goes on with a call that is paused, in this tab and not with a new one", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    act(() => chatCall.start());
    await inCall();
    // Another tab waits for the call to be over: it would answer the phrase with a call of its own.
    const other = vi.fn();
    void navigator.locks.request(WAKE_LOCK, {}, () => navigator.locks.request(CALL_LOCK, {}, other)).catch(() => {});
    fireEvent.click(screen.getByTestId("call-pause"));
    expect(callMics.map((mic) => mic.tracks[0].readyState)).toEqual(["ended"]);
    (await listening(2)).hear();
    await inCall();
    expect(wakeMics.map((mic) => mic.live)).toEqual([false, false]);
    expect(engineStarts).toHaveBeenCalledTimes(2);
    expect(callMics.map((mic) => mic.tracks[0].readyState)).toEqual(["ended", "live"]);
    expect(screen.queryByTestId("call-ended-card")).toBeNull();
    expect(other).not.toHaveBeenCalled();
  });

  it("waits for the last of several calls, whichever of them ends first", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    const calls = [callInAnotherTab(), callInAnotherTab(), callInAnotherTab()];
    await waitFor(() => expect(wakeMics[0].live).toBe(false));
    for (const over of [calls[2], calls[0]]) {
      over();
      await act(() => new Promise((done) => setTimeout(done, 20)));
      expect(wakeMics).toHaveLength(1);
    }
    calls[1]();
    await listening(2);
  });

  it("no other tab listens between the phrase and the call it starts", async () => {
    const view = render(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    const other = new AbortController();
    const heardThere = vi.fn();
    void listenForPhrase(other.signal, heardThere);
    worker.hear();
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(wakeMics).toHaveLength(1);
    view.rerender(<Desktop />);
    await inCall();
    expect(wakeMics).toHaveLength(1);
    // Nor in what is left of the rest when that call is over soon.
    fireEvent.click(screen.getByTestId("call-end"));
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(wakeMics).toHaveLength(1);
    other.abort();
    expect(heardThere).not.toHaveBeenCalled();
  });

  it("said while the chat is still connecting, waits for it and calls once", async () => {
    const view = render(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    (await listening()).hear();
    await act(async () => {});
    expect(isCallLineTaken()).toBe(false);
    view.rerender(<Desktop />);
    await inCall();
    expect(engineStarts).toHaveBeenCalledTimes(1);
  });

  it("said while the chat cannot connect, keeps the microphone off until the call has said why", async () => {
    render(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    worker.hear();
    await act(() => vi.advanceTimersByTimeAsync(CALL_REQUEST_MS - 100));
    expect(screen.queryByTestId("call-error")).toBeNull();
    expect(wakeMics).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(200));
    expect(screen.getByTestId("call-error")).toBeTruthy();
    expect(wakeMics).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(wakeMics).toHaveLength(2);
    expect(engineStarts).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["switching the wake phrase off", () => switchWakeWord(false)],
    ["going to another conversation", () => chatCall.dropRequest()],
    ["starting the conversation anew", () => { chatCall.hangUpIn("main", true); }],
  ])("%s takes back a call that was still waiting for the chat", async (_, change) => {
    const view = render(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    (await listening()).hear();
    await act(async () => {});
    act(change);
    view.rerender(<Desktop />);
    await waitFor(() => expect(asked.some((one) => one.path.includes("readiness"))).toBe(true));
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(screen.queryByTestId("call-card")).toBeNull();
    expect(callMics).toHaveLength(0);
  });

  it("taken back in the moment its time is up, it opens no microphone", async () => {
    const view = render(<Desktop />);
    await waitFor(() => expect(asked.some((one) => one.path.includes("readiness"))).toBe(true));
    view.rerender(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    worker.hear();
    // Not in `act`: the timer fires before React has drawn that it was taken back.
    chatCall.dropRequest();
    vi.advanceTimersByTime(CALL_REQUEST_MS + 100);
    await act(async () => {});
    expect(screen.queryByTestId("call-error")).toBeNull();
    expect(screen.queryByTestId("call-card")).toBeNull();
    expect(callMics).toHaveLength(0);
  });

  it("a phrase switched off in the middle of a call leaves the call alone", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    (await listening()).hear();
    await inCall();
    act(() => switchWakeWord(false));
    await inCall();
    expect(isCallLineTaken()).toBe(true);
  });

  it("switched off while the box has not said which phrase, holds nobody up who listens next", async () => {
    statusRead = (signal) => new Promise((_, refuse) => { signal?.addEventListener("abort", () => refuse(new DOMException("gone", "AbortError"))); });
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(wakeRequests()).toHaveLength(1));
    act(() => switchWakeWord(false));
    statusRead = null;
    act(() => switchWakeWord(true));
    await listening();
  });

  it("models that never arrive: it says so, lets the next tab listen, and tries again", async () => {
    const { postMessage } = FakeWorker.prototype;
    const silent = vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(() => {});
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(workers).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    expect(screen.getByTestId("wake-word-sign").textContent).toContain("could not start");
    expect(workers[0].gone).toBe(true);
    expect((navigator.locks as unknown as FakeLocks).held).toEqual([]);
    silent.mockImplementation(function (this: FakeWorker, request) { postMessage.call(this, request); });
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    await listening();
    // Loaded in time, it is not cut off later.
    await act(() => vi.advanceTimersByTimeAsync(200_000));
    expect(wakeMics[0].live).toBe(true);
  });

  it("closing the chat takes back a call that was still waiting for it", async () => {
    const view = render(<Desktop />);
    await waitFor(() => expect(asked.some((one) => one.path.includes("readiness"))).toBe(true));
    view.rerender(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    worker.hear();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    view.rerender(<Desktop ready={false} open={false} />);
    await act(() => vi.advanceTimersByTimeAsync(CALL_REQUEST_MS));
    expect(screen.queryByTestId("call-card")).toBeNull();
    expect(callMics).toHaveLength(0);
  });

  it("does not call when the chat is there only after the request ran out, as on a computer that slept", async () => {
    const view = render(<Desktop />);
    await waitFor(() => expect(asked.some((one) => one.path.includes("readiness"))).toBe(true));
    await act(async () => {});
    view.rerender(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    worker.hear();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    // The clock goes on, the timers do not.
    vi.setSystemTime(Date.now() + 10 * CALL_REQUEST_MS);
    view.rerender(<Desktop />);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(engineStarts).not.toHaveBeenCalled();
    expect(screen.queryByTestId("call-card")).toBeNull();
    expect(callMics).toHaveLength(0);
  });

  it("does not call on the strength of an answer from before the chat lost its connection", async () => {
    const view = render(<Desktop />);
    await waitFor(() => expect(asked.some((one) => one.path.includes("readiness"))).toBe(true));
    await act(async () => {});
    view.rerender(<Desktop ready={false} />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    worker.hear();
    await act(() => vi.advanceTimersByTimeAsync(CALL_REQUEST_MS + 100));
    expect(screen.getByTestId("call-error")).toBeTruthy();
    expect(callMics).toHaveLength(0);
  });

  it("where a call cannot start, shows the reason the call itself has", async () => {
    readiness = { engine: null, reason: "chatgpt_required" };
    render(<Desktop />);
    act(() => switchWakeWord(true));
    (await listening()).hear();
    expect((await screen.findByTestId("call-error")).textContent).toContain("need ChatGPT sign-in");
    expect(callMics).toHaveLength(0);
  });

  it("with the live minutes used up, says when they come back", async () => {
    readiness = { engine: null, reason: "limit", clawboxAi: { available: false, reason: "limit", resetsAt: "2027-01-04T12:00:00Z", planSeconds: 0, creditSeconds: 0, nextCallSeconds: 0, call: null } };
    render(<Desktop />);
    act(() => switchWakeWord(true));
    (await listening()).hear();
    expect((await screen.findByTestId("call-error")).textContent).toMatch(/come back on .*January/);
    expect(callMics).toHaveLength(0);
  });

  it("said again while the last refusal is still on screen, asks again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockRejectedValueOnce(new DOMException("no", "NotAllowedError"));
    render(<Desktop />);
    act(() => switchWakeWord(true));
    (await listening()).hear();
    await screen.findByTestId("call-error");
    await act(async () => { await vi.advanceTimersByTimeAsync(WAKE_COOLDOWN_MS + 1_000); });
    expect(screen.queryByTestId("call-error")).not.toBeNull();
    (await listening(2)).hear();
    await inCall();
    expect(engineStarts).toHaveBeenCalledTimes(1);
  });

  it("one tap on the sign stops it, for good", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    fireEvent.click(screen.getByTestId("wake-word-sign"));
    expect(wakeMics[0].live).toBe(false);
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
    expect(window.localStorage.length).toBe(0);
  });

  it("says why it cannot listen, and takes a microphone that is plugged in later", async () => {
    openFails = new DOMException("no", "NotAllowedError");
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").textContent).toContain("Allow it in the browser"));
    act(() => switchWakeWord(false));
    openFails = new DOMException("none", "NotFoundError");
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").textContent).toContain("connect a USB microphone"));
    openFails = null;
    act(() => { navigator.mediaDevices.dispatchEvent(new Event("devicechange")); });
    await listening();
    act(() => wakeMics[0].lost());
    expect(wakeMics[0].live).toBe(false);
    expect(screen.getByTestId("wake-word-sign").textContent).toContain("connect a USB microphone");
  });

  it("asks for a press where the browser wants one before it lets sound through", async () => {
    waiting = true;
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").textContent).toContain("Click anywhere"));
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening"));
  });

  it("takes a tap with a finger, on the sign too, as that press", async () => {
    waiting = true;
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("press"));
    const sign = screen.getByTestId("wake-word-sign");
    fireEvent.pointerDown(sign, { pointerType: "touch" });
    await act(async () => {});
    expect(sign.dataset.state).toBe("press");
    fireEvent.pointerUp(sign, { pointerType: "touch" });
    await waitFor(() => expect(sign.dataset.state).toBe("listening"));
    fireEvent.click(sign);
    expect(wakeMics[0].live).toBe(true);
    expect(sign.dataset.state).toBe("listening");
  });

  it("listens as soon as the browser allows a microphone it had refused", async () => {
    const permission = new EventTarget();
    Object.defineProperty(navigator, "permissions", { value: { query: async () => permission }, configurable: true });
    openFails = new DOMException("no", "NotAllowedError");
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("denied"));
    openFails = null;
    await act(async () => { permission.dispatchEvent(new Event("change")); });
    await listening();
    Reflect.deleteProperty(navigator, "permissions");
  });

  it("follows a sound that starts late without a press", async () => {
    waiting = true;
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("press"));
    await act(async () => wakeMics[0].start());
    expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening");
  });

  it("tries again for a microphone that another program holds", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    openFails = new DOMException("busy", "NotReadableError");
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(workers).toHaveLength(1));
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(screen.getByTestId("wake-word-sign").textContent).toContain("The microphone could not be opened. Another program may be using it.");
    openFails = null;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    await listening();
  });

  it("names no other program when something else than the microphone fails", async () => {
    openFails = new Error("worklet");
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("failed"));
  });

  it("that press may be on the sign itself: it starts the listening, and only the next one stops it", async () => {
    waiting = true;
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("press"));
    expect(screen.getByTestId("wake-word-sign").getAttribute("aria-label")).not.toContain("Stop listening");
    expect(screen.getByTestId("wake-word-sign").title).toBe("");
    const press = () => { fireEvent.pointerDown(screen.getByTestId("wake-word-sign")); fireEvent.click(screen.getByTestId("wake-word-sign")); };
    press();
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening"));
    expect(wakeMics[0].live).toBe(true);
    expect(screen.getByTestId("wake-word-sign").getAttribute("aria-label")).toContain("Stop listening");
    press();
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
    expect(wakeMics[0].live).toBe(false);
  });

  it("left with Tab while it waits for a press, it is stopped by the next press of a screen reader, which brings no key", async () => {
    waiting = true;
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("press"));
    screen.getByTestId("wake-word-sign").focus();
    await userEvent.keyboard("{Tab}");
    fireEvent.pointerUp(document.body);
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening"));
    act(() => screen.getByTestId("wake-word-sign").click());
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
  });

  it("does not say that it listens before the microphone is open", async () => {
    let open = () => {};
    opening = () => new Promise<void>((done) => { open = done; });
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(wakeMics).toHaveLength(1));
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
    open();
    expect((await screen.findByTestId("wake-word-sign")).dataset.state).toBe("listening");
  });
});

describe("listening again after a call", () => {
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const live = () => wakeMics.filter((mic) => mic.live).length;
  const sign = () => screen.queryByTestId("wake-word-sign");
  const ENDS: [string, () => void][] = [
    ["the assistant's call_end", () => assistantEnds()],
    ["the End button", () => { fireEvent.click(screen.getByTestId("call-end")); }],
  ];
  /** A call the phrase has started, from then on by the clock of the test. */
  async function calling() {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    const worker = await listening();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    worker.hear();
    await pass(10);
    expect(screen.getByTestId("call-card").getAttribute("data-phase")).toBe("listening");
  }
  async function callOver(end: () => void) {
    end();
    await pass(10);
    expect(screen.getByTestId("call-card").getAttribute("data-phase")).toBe("ended");
    expect(callMics.at(-1)!.tracks[0].readyState).toBe("ended");
  }

  it.each(ENDS)("%s: after the rest the same detector listens, once, and the phrase calls again", async (_, end) => {
    await calling();
    await pass(5_000);
    await callOver(end);
    await pass(WAKE_COOLDOWN_MS - 5_100);
    expect(wakeMics).toHaveLength(1);
    expect(sign()).toBeNull();
    await pass(200);
    expect(sign()!.dataset.state).toBe("listening");
    await pass(120_000);
    expect(wakeMics.map((mic) => mic.live)).toEqual([false, true]);
    expect(workers.map((worker) => worker.gone)).toEqual([true, false]);
    expect(workers[1].asked).toEqual(workers[0].asked.map((request) => ({ ...request, ...(request.t === "listen" ? { chunks: wakeMics[1].chunks } : {}) })));
    workers[1].hear();
    await pass(10);
    expect(engineStarts).toHaveBeenCalledTimes(2);
    expect(live()).toBe(0);
  });

  it.each(ENDS)("%s, with the microphone given back late: it listens as soon as it is free, without a click", async (_, end) => {
    freedLateMs = 4_000;
    await calling();
    // The rest is over long before the call is: nothing stands between its microphone and the detector's.
    await pass(60_000);
    await callOver(end);
    for (let ms = 0; ms < 3_900; ms += 300) {
      await pass(300);
      expect(live()).toBe(0);
      expect(sign()).toBeNull();
    }
    expect(refused).toBeGreaterThan(1);
    await pass(600);
    expect(sign()!.dataset.state).toBe("listening");
    await pass(120_000);
    expect(wakeMics.map((mic) => mic.live)).toEqual([false, true]);
  });

  it.each(ENDS)("%s, with the microphone kept for good: it says why, and Try again listens once it is free", async (_, end) => {
    freedLateMs = 30_000;
    await calling();
    await pass(60_000);
    await callOver(end);
    await pass(11_000);
    expect(sign()!.textContent).toContain("The microphone could not be opened. Another program may be using it.");
    await pass(19_500);
    fireEvent.click(screen.getByTestId("wake-word-retry"));
    await pass(10);
    expect(sign()!.dataset.state).toBe("listening");
    expect(screen.queryByTestId("wake-word-retry")).toBeNull();
    await pass(120_000);
    expect(wakeMics.map((mic) => mic.live)).toEqual([false, true]);
  });

  it.each(ENDS)("%s, with the phrase's files gone: it says why, and listens again once they are back", async (_, end) => {
    await calling();
    await pass(60_000);
    missing.add("Hey Mycroft");
    await callOver(end);
    await pass(10);
    expect(sign()!.dataset.state).toBe("no_model");
    expect(sign()!.textContent).toContain("missing on this ClawBox");
    // Not back yet: it goes on saying so, and opens no microphone for it.
    fireEvent.click(screen.getByTestId("wake-word-retry"));
    await pass(10);
    expect(sign()!.dataset.state).toBe("no_model");
    missing.clear();
    // There, but damaged.
    damaged.add("Hey Mycroft");
    fireEvent.click(screen.getByTestId("wake-word-retry"));
    await pass(10);
    expect(sign()!.dataset.state).toBe("no_model");
    expect(wakeMics).toHaveLength(1);
    damaged.clear();
    // By itself, without a press.
    await pass(60_000);
    expect(sign()!.dataset.state).toBe("listening");
    expect(screen.queryByTestId("wake-word-retry")).toBeNull();
    workers.at(-1)!.hear();
    await pass(10);
    expect(engineStarts).toHaveBeenCalledTimes(2);
  });

  it.each(ENDS)("%s: a phrase switched off during the call stays off", async (_, end) => {
    await calling();
    act(() => switchWakeWord(false));
    await callOver(end);
    await pass(WAKE_COOLDOWN_MS + 120_000);
    expect(wakeMics).toHaveLength(1);
    expect(workers).toHaveLength(1);
    expect(sign()).toBeNull();
  });

  it.each(ENDS)("%s: the tab that had the call listens, not the one that stood in line behind it", async (_, end) => {
    await calling();
    const other = new AbortController();
    const heardThere = vi.fn();
    void listenForPhrase(other.signal, heardThere);
    await pass(60_000);
    await callOver(end);
    await pass(2_000);
    expect(live()).toBe(1);
    for (const worker of workers) worker.hear();
    await pass(10);
    expect(heardThere).not.toHaveBeenCalled();
    expect(engineStarts).toHaveBeenCalledTimes(2);
    other.abort();
  });

  it.each(ENDS)("%s before the rest is over: no other tab listens for the rest of it", async (_, end) => {
    await calling();
    const other = new AbortController();
    void listenForPhrase(other.signal, () => {});
    await pass(5_000);
    await callOver(end);
    await pass(5_000);
    expect(live()).toBe(0);
    await pass(WAKE_COOLDOWN_MS - 10_000);
    expect(live()).toBe(1);
    expect(sign()!.dataset.state).toBe("listening");
    // Switched off, it is the other tab's turn at once.
    act(() => switchWakeWord(false));
    await pass(10);
    expect(live()).toBe(1);
    other.abort();
  });

  it("switched off during the rest, holds up no other tab", async () => {
    await calling();
    await callOver(ENDS[1][1]);
    forgetCall(); // The other tab had none.
    const other = new AbortController();
    void listenForPhrase(other.signal, () => {});
    await pass(10);
    expect(live()).toBe(0);
    act(() => switchWakeWord(false));
    await pass(10);
    expect(live()).toBe(1);
    other.abort();
  });

  /** Another tab, in line for the listening again each time it loses it. */
  function tabBehind() {
    const tab = { robbed: 0 };
    const stand = () => { void navigator.locks.request(WAKE_LOCK, {}, () => new Promise<void>(() => {})).catch(() => { tab.robbed += 1; stand(); }); };
    stand();
    return tab;
  }

  it.each(ENDS)("%s, with the microphone kept for good and a tab behind: Try again still comes before that tab", async (_, end) => {
    freedLateMs = 30_000;
    await calling();
    const behind = tabBehind();
    await pass(60_000);
    await callOver(end);
    await pass(11_000);
    expect(sign()!.dataset.state).toBe("mic_busy");
    expect(behind.robbed).toBe(1);
    await pass(19_500);
    fireEvent.click(screen.getByTestId("wake-word-retry"));
    await pass(10);
    expect(sign()!.dataset.state).toBe("listening");
    expect(behind.robbed).toBe(2);
  });

  it("put out of sight while a call goes on in another tab, leaves the listening to the tab in front", async () => {
    await calling();
    const over = callInAnotherTab();
    const inFront = tabBehind();
    await pass(60_000);
    await callOver(ENDS[1][1]);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    over();
    await pass(1_000);
    expect(inFront.robbed).toBe(0);
    expect(live()).toBe(0);
  });

  it("leaves another tab alone that listens for a paused call of its own", async () => {
    await calling();
    const over = callInAnotherTab();
    let robbed = false;
    let stops = () => {};
    void navigator.locks.request(WAKE_LOCK, { steal: true }, () => new Promise<void>((done) => { stops = done; })).catch(() => { robbed = true; });
    await pass(60_000);
    await callOver(ENDS[1][1]);
    await pass(60_000);
    expect(robbed).toBe(false);
    expect(live()).toBe(0);
    over();
    stops();
    await pass(100);
    expect(live()).toBe(1);
  });
});

describe("the sign of the wake phrase", () => {
  it("says that it listens only once sound reaches the detector, and why not while none does", async () => {
    muted = true;
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    await act(() => vi.advanceTimersByTimeAsync(4_000));
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByTestId("wake-word-sign").textContent).toContain("No sound comes from the microphone");
    expect(screen.getByTestId("wake-word-retry").textContent).toBe("Try again");
    // Switched on after all: no press is needed.
    await act(async () => wakeMics[0].start());
    expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening");
    expect(screen.queryByTestId("wake-word-retry")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(wakeMics).toHaveLength(1);
    expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening");
  });

  it("while it listens, is a microphone named Stop listening and no text, and a press ends the listening", async () => {
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    const sign = screen.getByRole("button", { name: "Stop listening" });
    expect(sign.title).toBe("Stop listening");
    expect(sign.textContent).toBe("mic");
    // A real button in the tab order: Enter and the space bar press it.
    sign.focus();
    expect(document.activeElement).toBe(sign);
    await userEvent.keyboard("{Enter}");
    expect(wakeMics[0].live).toBe(false);
    expect(screen.queryByRole("button", { name: "Stop listening" })).toBeNull();
  });

  it("on a phone stands in the bar at the bottom while it listens, and over the page only with something to say", async () => {
    openFails = new DOMException("", "NotAllowedError");
    render(<><WakeWord phone /><PhoneNavHandle compact /></>);
    act(() => switchWakeWord(true));
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").textContent).toContain("Allow it in the browser"));
    expect(screen.getByTestId("shelf-phone-nav").contains(screen.getByTestId("wake-word-sign"))).toBe(false);
    openFails = null;
    fireEvent.click(screen.getByTestId("wake-word-retry"));
    await listening();
    const sign = screen.getByRole("button", { name: "Stop listening" });
    expect(screen.getByTestId("shelf-phone-nav").contains(sign)).toBe(true);
    await userEvent.click(sign);
    expect(wakeMics[0].live).toBe(false);
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
  });

  it.each([["let go", "pointerUp"], ["cancelled", "pointerCancel"]] as const)("on a phone stops at the first key after a drag on the bar that was %s", async (_, end) => {
    render(<><WakeWord phone /><PhoneNavHandle compact /></>);
    act(() => switchWakeWord(true));
    await listening();
    const bar = screen.getByTestId("shelf-phone-nav");
    fireEvent.pointerDown(bar, { pointerId: 1, button: 0, clientX: 100, clientY: 800 });
    fireEvent.pointerMove(bar, { pointerId: 1, clientX: 120, clientY: 795 });
    fireEvent[end](bar, { pointerId: 1, clientX: 120, clientY: 795 });
    screen.getByTestId("shelf-home-handle").focus();
    await userEvent.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop listening" }));
    await userEvent.keyboard("{Enter}");
    expect(wakeMics[0].live).toBe(false);
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
  });

  it.each([["with the release, as a mouse's", 0], ["in a later task, as a finger's", 20]])("on a phone a drag that began on the microphone does not stop it: its click comes %s", async (_, late) => {
    render(<><WakeWord phone /><PhoneNavHandle compact /></>);
    act(() => switchWakeWord(true));
    await listening();
    const sign = screen.getByTestId("wake-word-sign");
    fireEvent.pointerDown(sign, { pointerId: 1, button: 0, clientX: 300, clientY: 800 });
    fireEvent.pointerMove(sign, { pointerId: 1, clientX: 270, clientY: 795 });
    fireEvent.pointerUp(sign, { pointerId: 1, clientX: 270, clientY: 795 });
    if (late) await act(() => new Promise((done) => setTimeout(done, late)));
    fireEvent.click(sign);
    expect(wakeMics[0].live).toBe(true);
  });

  it("leaves the phrase to the crab, which says it while the page listens and not in the call", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99); // it has nothing to say of its own
    render(<I18nProvider><Desktop /><Mascot /></I18nProvider>);
    act(() => switchWakeWord(true));
    const worker = await listening();
    const bubble = () => document.querySelector("[data-speech]")?.textContent ?? "";
    await waitFor(() => expect(bubble()).toBe("Listening for “Hey Mycroft”"), { timeout: 4_000 });
    worker.hear();
    expect(bubble()).toBe("");
    await inCall();
    expect(bubble()).toBe("");
    fireEvent.click(screen.getByTestId("call-end"));
    await waitFor(() => expect(isCallLineTaken()).toBe(false));
  });

  it("while a recording has the microphone, neither the crab's reminder nor the sign is there", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    render(<I18nProvider><WakeWord /><CallSettings /><Mascot /></I18nProvider>);
    act(() => switchWakeWord(true));
    await listening();
    const bubble = () => document.querySelector("[data-speech]")?.textContent ?? "";
    await waitFor(() => expect(bubble()).toBe("Listening for “Hey Mycroft”"), { timeout: 4_000 });
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics).toHaveLength(2));
    expect(bubble()).toBe("");
    expect(screen.queryByTestId("wake-word-sign")).toBeNull();
    fireEvent.click(await screen.findByText("Stop"));
    await waitFor(() => expect(isCallLineTaken()).toBe(false));
  });

  it("offers no second try where the page is not secure", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    render(<WakeWord />);
    act(() => switchWakeWord(true));
    expect((await screen.findByTestId("wake-word-sign")).textContent).toContain("secure page");
    expect(screen.queryByTestId("wake-word-retry")).toBeNull();
  });
});

describe("Settings → Voice → Calls → the wake phrase", () => {
  it("is not there with its flag off, and asks the box nothing, models or not", async () => {
    flag = false;
    window.localStorage.setItem("clawbox-wake-word", "on");
    render(<CallSettings />);
    await screen.findByTestId("call-readiness");
    await act(async () => {});
    expect(asked.some((one) => one.path === "/setup-api/users/me")).toBe(true);
    expect(wakeRequests()).toHaveLength(0);
    expect(screen.queryByTestId("wake-word-switch")).toBeNull();
  });

  it("stays there where the files are missing, says so, and asks again", async () => {
    missing.add("Hey Mycroft");
    render(<CallSettings />);
    expect((await screen.findByTestId("wake-word-trouble")).textContent).toContain("missing on this ClawBox");
    expect(screen.getByTestId("wake-word-switch").getAttribute("aria-checked")).toBe("false");
    missing.clear();
    fireEvent.click(screen.getByTestId("wake-word-again"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-trouble")).toBeNull());
    expect(workers).toHaveLength(0);
  });

  it("says so when the box does not answer, and asks again", async () => {
    statusRead = async () => { throw new TypeError("network"); };
    render(<CallSettings />);
    expect((await screen.findByTestId("wake-word-trouble")).textContent).toContain("could not be read");
    statusRead = null;
    fireEvent.click(screen.getByTestId("wake-word-again"));
    await screen.findByTestId("wake-word-switch");
    expect(screen.queryByTestId("wake-word-trouble")).toBeNull();
  });

  it("is off, and cannot be switched on where the page is not secure", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    render(<CallSettings />);
    const toggle = await screen.findByTestId<HTMLButtonElement>("wake-word-switch");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(toggle.disabled).toBe(true);
    expect(screen.getByTestId("call-insecure").textContent).toContain("secure page");
  });

  it("records the owner, trains, and nobody listens or calls meanwhile", async () => {
    status = { ...status, samples: [{ id: "other-1", kind: "other" }] };
    render(<><WakeWord /><CallSettings /></>);
    act(() => switchWakeWord(true));
    await listening();
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics).toHaveLength(2));
    expect(wakeMics[0].live).toBe(false);
    expect(isCallLineTaken()).toBe(true);
    // Two seconds of the room, then ten times three seconds.
    const { chunks } = wakeMics[1];
    await waitFor(() => expect(chunks.onmessage).not.toBeNull());
    act(() => { for (let i = 0; i < 26; i += 1) chunks.onmessage!({ data: new Float32Array(WAKE_CHUNK) }); });
    expect(screen.getByTestId("wake-word-doing").textContent).toBe("Say “Hey Mycroft” now (1 of 10)");
    const { onmessage } = chunks;
    act(() => { for (let i = 0; i < 380; i += 1) onmessage!({ data: new Float32Array(WAKE_CHUNK) }); });
    // Sent by the microphone before the stop, delivered after it.
    await waitFor(() => expect(wakeMics[1].live).toBe(false));
    expect(chunks.onmessage).toBeNull();
    await waitFor(() => expect(screen.getByTestId("wake-word-samples").textContent).toContain("Trained: 10 recordings"));
    expect(wakeMics[1].live).toBe(false);
    expect(asked.filter((one) => one.method === "POST").map((one) => one.path)).toEqual(Array(10).fill("/setup-api/call/wake-word?kind=phrase&voice=v1"));
    // The box is told what it was trained from.
    expect((status.check as unknown as { samples: string[] }).samples).toEqual(status.samples.map((one) => one.id));
    // Listening starts anew, with what was learned.
    const worker = await listening(3);
    await waitFor(() => expect(worker.asked.at(-1)).toMatchObject({ t: "listen", check: CHECK }));
  });

  it("shows, and can delete, the recordings that arrived when a later one did not", async () => {
    uploads = 3;
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics[0]?.chunks.onmessage).toBeTruthy());
    act(() => { for (let i = 0; i < 410; i += 1) wakeMics[0].chunks.onmessage?.({ data: new Float32Array(WAKE_CHUNK) }); });
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("could not be saved");
    expect(screen.getByTestId("wake-word-samples").textContent).toContain("3 recordings of “Hey Mycroft”");
    expect(screen.getByTestId("wake-word-delete")).toBeTruthy();
  });

  it("offers no Stop while the recordings are being saved, and gives up on a box that does not answer", async () => {
    const limits = new Map<AbortSignal, { ms: number; pass: () => void }>();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const clock = new AbortController();
      limits.set(clock.signal, { ms, pass: () => clock.abort(new DOMException("late", "TimeoutError")) });
      return clock.signal;
    });
    const fetched = globalThis.fetch;
    let upload: AbortSignal | null | undefined;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => init?.method === "POST" ? new Promise((_, refuse) => { upload = init.signal; upload?.addEventListener("abort", () => refuse(upload?.reason)); }) : fetched(url, init));
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics[0]?.chunks.onmessage).toBeTruthy());
    expect(screen.getByText("Stop")).toBeTruthy();
    act(() => { for (let i = 0; i < 410; i += 1) wakeMics[0].chunks.onmessage?.({ data: new Float32Array(WAKE_CHUNK) }); });
    await waitFor(() => expect(screen.queryByText("Stop")).toBeNull());
    expect(screen.getByTestId("wake-word-doing")).toBeTruthy();
    // The upload's own limit, not the one of the question asked when the panel opened.
    const limit = limits.get(upload!);
    expect(limit?.ms).toBe(30_000);
    limit!.pass();
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("could not be saved");
    expect(isCallLineTaken()).toBe(false);
  });

  it.each<[string, (mic: FakeWakeMic) => Promise<void>]>([
    ["Stop", async () => { fireEvent.click(await screen.findByText("Stop")); }],
    ["an unplugged microphone", async (mic) => { mic.lost(); }],
  ])("%s ends a recording that has not begun yet", async (_, meanwhile) => {
    opening = meanwhile;
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics[0]?.live).toBe(false));
    await waitFor(() => expect(screen.queryByTestId("wake-word-doing")).toBeNull());
    expect(isCallLineTaken()).toBe(false);
    expect(asked.some((one) => one.method === "POST")).toBe(false);
  });

  it("asks for a press before a recording too, where the browser wants one, and only then", async () => {
    waiting = true;
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(screen.getByTestId("wake-word-doing").textContent).toBe("Click anywhere to start the recording"));
    fireEvent.pointerDown(document.body);
    await waitFor(() => expect(screen.getByTestId("wake-word-doing").textContent).toBe("Get ready…"));
    act(() => { for (let i = 0; i < 26; i += 1) wakeMics[0].chunks.onmessage!({ data: new Float32Array(WAKE_CHUNK) }); });
    // One in the middle of it changes nothing.
    fireEvent.pointerDown(document.body);
    await act(async () => {});
    expect(screen.getByTestId("wake-word-doing").textContent).toBe("Say “Hey Mycroft” now (1 of 10)");
  });

  it("Stop instead of that press: the microphone is off, and a later press starts nothing", async () => {
    waiting = true;
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await screen.findByText("Click anywhere to start the recording");
    fireEvent.click(screen.getByText("Stop"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-doing")).toBeNull());
    expect(wakeMics[0].live).toBe(false);
    const resume = vi.spyOn(wakeMics[0], "resume");
    fireEvent.pointerDown(document.body);
    await act(async () => {});
    expect(resume).not.toHaveBeenCalled();
    expect(screen.queryByTestId("wake-word-doing")).toBeNull();
  });

  it("an answer from before a delete, come after it, does not show the recordings again", async () => {
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    render(<CallSettings />);
    await screen.findByTestId("wake-word-samples");
    const fetched = globalThis.fetch;
    let arrive = () => {};
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
      if (init?.method) return fetched(url, init);
      const then = status;
      return new Promise((done) => { arrive = () => done(Response.json(then)); });
    });
    act(() => setWakePage({ training: true }));
    act(() => setWakePage({ training: false }));
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-samples")).toBeNull());
    await act(async () => { arrive(); await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.queryByTestId("wake-word-samples")).toBeNull();
  });

  it("asks for what the box has now, not for what it had when the panel opened", async () => {
    render(<CallSettings />);
    const button = await screen.findByTestId("wake-word-record");
    status = { ...status, phrase: "Hey Jarvis", voice: "v2", samples: Array.from({ length: 7 }, (_, i) => ({ id: `phrase-${i}`, kind: "phrase" as const })) };
    fireEvent.click(button);
    await waitFor(() => expect(wakeMics[0]?.chunks.onmessage).toBeTruthy());
    act(() => { for (let i = 0; i < 26; i += 1) wakeMics[0].chunks.onmessage!({ data: new Float32Array(WAKE_CHUNK) }); });
    expect(screen.getByTestId("wake-word-doing").textContent).toBe("Say “Hey Jarvis” now (1 of 3)");
  });

  it("opens no microphone when the models have gone from the box since", async () => {
    render(<CallSettings />);
    const button = await screen.findByTestId("wake-word-record");
    missing.add("Hey Mycroft");
    fireEvent.click(button);
    expect((await screen.findByTestId("wake-word-trouble")).textContent).toContain("missing on this ClawBox");
    await waitFor(() => expect(isCallLineTaken()).toBe(false));
    expect(wakeMics).toHaveLength(0);
  });

  it("Stop turns a microphone off that is still opening", async () => {
    opening = () => new Promise(() => {});
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics[0]?.live).toBe(true));
    fireEvent.click(screen.getByText("Stop"));
    expect(wakeMics[0].live).toBe(false);
  });

  it.each<[string, () => void]>([
    ["switched off", () => switchWakeWord(false)],
    ["a listener that breaks", () => workers[0].onerror?.()],
  ])("%s: a microphone that is still opening is off at once", async (_, ends) => {
    opening = () => new Promise(() => {});
    render(<Desktop />);
    act(() => switchWakeWord(true));
    await listening();
    act(ends);
    expect(wakeMics[0].live).toBe(false);
  });

  it("Stop before the box has answered: no microphone, no message, and the line is free", async () => {
    render(<CallSettings />);
    const button = await screen.findByTestId("wake-word-record");
    statusRead = (signal) => new Promise((_, refuse) => { signal?.addEventListener("abort", () => refuse(new DOMException("gone", "AbortError"))); });
    fireEvent.click(button);
    fireEvent.click(await screen.findByText("Stop"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-doing")).toBeNull());
    expect(isCallLineTaken()).toBe(false);
    expect(wakeMics).toHaveLength(0);
    expect(screen.queryByTestId("wake-word-said")).toBeNull();
  });

  it("a box that never says what it has: the recording gives up, with a message, and the line is free", async () => {
    render(<CallSettings />);
    const button = await screen.findByTestId("wake-word-record");
    const late = new AbortController();
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === 30_000 ? late.signal : real(ms)));
    statusRead = (signal) => new Promise((_, refuse) => { signal?.addEventListener("abort", () => refuse(signal.reason)); });
    fireEvent.click(button);
    await screen.findByText("Stop");
    late.abort(new DOMException("late", "TimeoutError"));
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("could not be saved");
    expect(isCallLineTaken()).toBe(false);
    expect(wakeMics).toHaveLength(0);
  });

  it("closed in the middle of a training, it goes on, and shows it when it is opened again", async () => {
    const learn: (() => void)[] = [];
    const { postMessage } = FakeWorker.prototype;
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(function (this: FakeWorker, request) {
      if (request.t === "train") learn.push(() => postMessage.call(this, request)); else postMessage.call(this, request);
    });
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    setWakePage({ heard: { pcm: new ArrayBuffer(8), voice: "v0" } });
    const first = render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-mistake"));
    await waitFor(() => expect(learn).toHaveLength(1));
    first.unmount();
    render(<CallSettings />);
    expect((await screen.findByTestId("wake-word-doing")).textContent).toBe("Learning your voice…");
    expect(screen.queryByText("Stop")).toBeNull();
    expect(screen.queryByTestId("wake-word-record")).toBeNull();
    expect(isCallLineTaken()).toBe(true);
    act(() => learn[0]());
    await waitFor(() => expect(screen.getByTestId("wake-word-samples").textContent).toContain("Trained: 1 recordings"));
    expect(isCallLineTaken()).toBe(false);
  });

  it("closed in the middle of a training that comes to nothing: the panel opened again says so, the one after it does not", async () => {
    trained = null;
    const learn: (() => void)[] = [];
    const { postMessage } = FakeWorker.prototype;
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(function (this: FakeWorker, request) {
      if (request.t === "train") learn.push(() => postMessage.call(this, request)); else postMessage.call(this, request);
    });
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    setWakePage({ heard: { pcm: new ArrayBuffer(8), voice: "v0" } });
    const first = render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-mistake"));
    await waitFor(() => expect(learn).toHaveLength(1));
    first.unmount();
    act(() => learn[0]());
    await waitFor(() => expect(isCallLineTaken()).toBe(false));
    const second = render(<CallSettings />);
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("Too few recordings");
    second.unmount();
    render(<CallSettings />);
    await screen.findByTestId("wake-word-record");
    expect(screen.queryByTestId("wake-word-said")).toBeNull();
  });

  it("Stop does not wait for the browser's question about the microphone", async () => {
    let allow = () => {};
    opening = () => new Promise<void>((done) => { allow = done; });
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    fireEvent.click(await screen.findByText("Stop"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-doing")).toBeNull());
    expect(isCallLineTaken()).toBe(false);
    allow();
    await waitFor(() => expect(wakeMics[0].live).toBe(false));
    expect(asked.some((one) => one.method === "POST")).toBe(false);
  });

  it("takes back a start that was a mistake, and deletes everything after asking once", async () => {
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }, { id: "other-2", kind: "other" }], check: CHECK };
    setWakePage({ heard: { pcm: new ArrayBuffer(8), voice: "v0" } });
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-mistake"));
    await waitFor(() => expect(screen.getByTestId("wake-word-samples").textContent).toContain("2 of other talk"));
    expect(screen.queryByTestId("wake-word-mistake")).toBeNull();
    // As a sound from when the listening began, not from now.
    expect(asked.filter((one) => one.method === "POST").map((one) => one.path)).toEqual(["/setup-api/call/wake-word?kind=other&voice=v0"]);
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    expect(asked.some((one) => one.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-samples")).toBeNull());
    expect(status).toMatchObject({ samples: [], check: null });
  });

  it("deletes them on a page that is not secure too", async () => {
    Object.defineProperty(window, "isSecureContext", { value: false, configurable: true });
    Object.defineProperty(navigator, "mediaDevices", { value: undefined, configurable: true });
    Object.defineProperty(navigator, "locks", { value: undefined, configurable: true });
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    render(<CallSettings />);
    expect((await screen.findByTestId<HTMLButtonElement>("wake-word-record")).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-samples")).toBeNull());
    expect(status.samples).toEqual([]);
  });

  it("gives up on a training that never ends, and lets go of the line", async () => {
    const late = new AbortController();
    const real = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => (ms === 300_000 ? late.signal : real(ms)));
    const { postMessage } = FakeWorker.prototype;
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementation(function (this: FakeWorker, request) { if (request.t !== "train") postMessage.call(this, request); });
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    setWakePage({ heard: { pcm: new ArrayBuffer(8), voice: "v0" } });
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-mistake"));
    await waitFor(() => expect(workers).toHaveLength(1));
    expect(isCallLineTaken()).toBe(true);
    late.abort(new DOMException("late", "TimeoutError"));
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("could not be saved");
    expect(isCallLineTaken()).toBe(false);
    expect(workers[0].gone).toBe(true);
  });

  it("says so when the recordings do not hold the phrase", async () => {
    trained = null;
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    setWakePage({ heard: { pcm: new ArrayBuffer(8), voice: "v0" } });
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-mistake"));
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("Too few recordings");
  });
});

describe("the choice of the phrase", () => {
  const selects = () => ["wake-word-phrase", "wake-word-voice-phrase"].map((id) => screen.getByTestId<HTMLSelectElement>(id));
  const shown = () => selects().map((select) => select.value);
  const pick = (phrase: WakePhrase, where = 0) => fireEvent.change(selects()[where], { target: { value: phrase } });
  const settled = (phrase: WakePhrase) => waitFor(() => { expect(shown()).toEqual([phrase, phrase]); expect(selects()[0].disabled).toBe(false); });

  it.each([["Wake phrase", 0], ["Your voice", 1]])("under %s is the same one in both places, and does not switch the listening on", async (_, where) => {
    render(<><WakeWord /><CallSettings /></>);
    await screen.findByTestId("wake-word-phrase");
    expect(selects().map((select) => [...select.options].map((one) => one.value))).toEqual([[...WAKE_PHRASES], [...WAKE_PHRASES]]);
    pick("Hey Jarvis", where);
    expect(shown()).toEqual(["Hey Jarvis", "Hey Jarvis"]);
    await settled("Hey Jarvis");
    expect(status.phrase).toBe("Hey Jarvis");
    expect(screen.getByTestId("wake-word-record").textContent).toContain("Record “Hey Jarvis”");
    expect(screen.getByTestId("wake-word-switch").getAttribute("aria-checked")).toBe("false");
    expect(wakeMics).toHaveLength(0);
    expect(workers.every((worker) => worker.gone)).toBe(true);
  });

  it("while it listens, goes on with the new phrase alone, without a reload", async () => {
    render(<><WakeWord /><CallSettings /></>);
    act(() => switchWakeWord(true));
    const before = await listening();
    await screen.findByTestId("wake-word-phrase");
    pick("Hey Jarvis");
    await listening(2);
    expect(wakeMics[0].live).toBe(false);
    expect(before.gone).toBe(true);
    expect(workers.at(-1)!.asked[0]).toEqual({ t: "load", phrase: "Hey Jarvis", version: "1" });
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening"));
  });

  it.each<[string, () => void]>([
    ["is not on the box", () => missing.add("Hey Jarvis")],
    ["does not load", () => damaged.add("Hey Jarvis")],
    ["is not saved", () => { patchFails = true; }],
  ])("one that %s is refused with a message, and the last one goes on", async (_, breaks) => {
    breaks();
    render(<><WakeWord /><CallSettings /></>);
    act(() => switchWakeWord(true));
    const before = await listening();
    await screen.findByTestId("wake-word-phrase");
    pick("Hey Jarvis");
    expect((await screen.findByTestId("wake-word-switch-failed")).textContent).toContain("“Hey Jarvis” could not be loaded. The wake phrase is still “Hey Mycroft”.");
    await settled("Hey Mycroft");
    expect(status.phrase).toBe("Hey Mycroft");
    expect(before.gone).toBe(false);
    expect(wakeMics.map((mic) => mic.live)).toEqual([true]);
    expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening");
  });

  it("is taken where only the answer to it was lost", async () => {
    const fetched = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const answer = await fetched(url, init);
      if (init?.method === "PATCH") throw new TypeError("network");
      return answer;
    });
    render(<CallSettings />);
    await screen.findByTestId("wake-word-phrase");
    pick("Hey Rhasspy");
    await settled("Hey Rhasspy");
    expect(screen.queryByTestId("wake-word-switch-failed")).toBeNull();
  });

  it("brings each phrase its own recordings and training back", async () => {
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }, { id: "other-2", kind: "other" }], check: CHECK };
    setWakePage({ heard: { pcm: new ArrayBuffer(8), voice: "v1" } });
    render(<CallSettings />);
    expect((await screen.findByTestId("wake-word-samples")).textContent).toContain("Trained: 1 recordings of “Hey Mycroft”");
    expect(screen.getByTestId("wake-word-mistake")).toBeTruthy();
    pick("Hey Jarvis");
    await settled("Hey Jarvis");
    expect(screen.queryByTestId("wake-word-samples")).toBeNull();
    // What was heard last was the other phrase.
    expect(screen.queryByTestId("wake-word-mistake")).toBeNull();
    pick("Hey Mycroft", 1);
    await settled("Hey Mycroft");
    expect(screen.getByTestId("wake-word-samples").textContent).toContain("Trained: 1 recordings of “Hey Mycroft”");
  });

  it("made in another tab is this tab's, too: what it shows and what it listens for", async () => {
    render(<><WakeWord /><CallSettings /></>);
    act(() => switchWakeWord(true));
    await listening();
    await screen.findByTestId("wake-word-phrase");
    pickElsewhere("Hey Rhasspy");
    await listening(2);
    await settled("Hey Rhasspy");
    expect(wakeMics).toHaveLength(2);
    expect(wakeMics[0].live).toBe(false);
    await waitFor(() => expect(screen.getByTestId("wake-word-sign").dataset.state).toBe("listening"));
    expect(workers.at(-1)!.asked[0]).toMatchObject({ t: "load", phrase: "Hey Rhasspy" });
  });

  it("while it loads, no recording starts: it would be the last phrase's", async () => {
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    render(<CallSettings />);
    const record = await screen.findByTestId<HTMLButtonElement>("wake-word-record");
    let go = () => {};
    statusRead = () => new Promise((done) => { go = done; });
    pick("Hey Jarvis");
    for (const id of ["wake-word-record", "wake-word-record-talk", "wake-word-delete"]) expect(screen.getByTestId<HTMLButtonElement>(id).disabled, id).toBe(true);
    fireEvent.click(record);
    statusRead = null;
    go();
    await settled("Hey Jarvis");
    expect(wakeMics).toHaveLength(0);
    expect(record.disabled).toBe(false);
  });

  it.each<[string, WakeStatus["samples"]]>([
    ["learned from", [{ id: "other-1", kind: "other" }]],
    ["only saved", []],
  ])("made in another tab during a recording that is %s: that one stays with its phrase, and the choice shows when it is over", async (_, samples) => {
    status = { ...status, samples };
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-record"));
    await waitFor(() => expect(wakeMics[0]?.chunks.onmessage).toBeTruthy());
    const hear = (chunks: number) => act(async () => { for (let i = 0; i < chunks; i += 1) wakeMics[0].chunks.onmessage?.({ data: new Float32Array(WAKE_CHUNK) }); });
    await hear(26);
    pickElsewhere("Hey Jarvis");
    await hear(38);
    expect(screen.getByTestId("wake-word-doing").textContent).toBe("Say “Hey Mycroft” now (2 of 10)");
    expect(shown()).toEqual(["Hey Mycroft", "Hey Mycroft"]);
    await hear(345);
    await settled("Hey Jarvis");
    expect(screen.queryByTestId("wake-word-samples")).toBeNull();
    expect(asked.filter((one) => one.method === "POST").map((one) => one.path)).toEqual(Array(10).fill("/setup-api/call/wake-word?kind=phrase&voice=v1"));
    expect(held("Hey Mycroft").samples).toHaveLength(samples.length + 10);
    expect(held("Hey Mycroft").check !== null).toBe(samples.length > 0);
    expect(held("Hey Jarvis")).toMatchObject({ samples: [], check: null });
  });

  it("made in another tab takes back the question about deleting the last phrase's recordings", async () => {
    status = { ...status, samples: [{ id: "phrase-1", kind: "phrase" }] };
    others.set("Hey Jarvis", { samples: [{ id: "phrase-2", kind: "phrase" }] });
    render(<CallSettings />);
    fireEvent.click(await screen.findByTestId("wake-word-delete"));
    expect(screen.getByTestId("wake-word-delete").textContent).toContain("Delete all of them?");
    pickElsewhere("Hey Jarvis");
    await settled("Hey Jarvis");
    expect(screen.getByTestId("wake-word-delete").textContent).toContain("Delete my recordings of “Hey Jarvis”");
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    await act(async () => {});
    expect(asked.some((one) => one.method === "DELETE")).toBe(false);
    fireEvent.click(screen.getByTestId("wake-word-delete"));
    await waitFor(() => expect(screen.queryByTestId("wake-word-samples")).toBeNull());
    expect(held("Hey Mycroft").samples).toHaveLength(1);
  });

  it("made in another browser is found out by the one that listens", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<WakeWord />);
    act(() => switchWakeWord(true));
    await listening();
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    expect(wakeMics).toHaveLength(1);
    status = held("Hey Jarvis");
    await act(() => vi.advanceTimersByTimeAsync(61_000));
    await listening(2);
    expect(wakeMics[0].live).toBe(false);
    expect(workers.at(-1)!.asked[0]).toMatchObject({ phrase: "Hey Jarvis" });
  });
});

describe("the desktop's offer to set it up", () => {
  const noticesWait = vi.fn();
  /** A start of the desktop, in whichever browser. */
  const startDesktop = (clear = true) => render(<><WakeWord /><WakeWordSetup clear={clear} onUp={noticesWait} /></>);
  const offered = () => screen.findByTestId("wake-setup");
  const notOffered = async () => {
    await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
    expect(screen.queryByTestId("wake-setup")).toBeNull();
  };
  const press = (id: string) => fireEvent.click(screen.getByTestId(id));
  /** `count` pieces into the microphone that was opened last. */
  const speak = async (nth: number, count: number, chunks: number) => {
    await waitFor(() => expect(wakeMics[nth]?.chunks.onmessage).toBeTruthy());
    const { onmessage } = wakeMics[nth].chunks;
    act(() => { for (let i = 0; i < 25 + count * chunks; i += 1) onmessage!({ data: new Float32Array(WAKE_CHUNK) }); });
    await waitFor(() => expect(wakeMics[nth].live).toBe(false));
  };
  const TEN = Array.from({ length: 10 }, (_, i) => ({ id: `phrase-${i + 1}`, kind: "phrase" as const }));

  it("says the saved phrase and how to go on, and asks for no microphone", async () => {
    status = { ...status, phrase: "Hey Jarvis" };
    startDesktop();
    const dialog = await offered();
    expect(dialog.textContent).toContain("Start a call by saying “Hey Jarvis”. Choose a wake phrase and teach ClawBox to recognize your voice.");
    expect(dialog.textContent).toContain("“Dismiss” ends these reminders. You can still set it up in Settings > Voice > Calls > Your voice.");
    expect(screen.getAllByRole("button").map((button) => button.textContent?.replace(/^close/, ""))).toEqual(["Dismiss", "Remind me later", "Set up now"]);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(noticesWait).toHaveBeenLastCalledWith(true);
    expect(wakeMics).toHaveLength(0);
    expect(workers).toHaveLength(0);
    press("wake-setup-now");
    await act(async () => {});
    expect(wakeMics).toHaveLength(0);
  });

  it.each([
    ["Remind me later", () => press("wake-setup-later")],
    ["Escape", () => fireEvent.keyDown(document.activeElement!, { key: "Escape" })],
    ["a setup left half way", async () => {
      press("wake-setup-now");
      press("wake-setup-record");
      await waitFor(() => expect(wakeMics).toHaveLength(1));
      press("wake-setup-leave");
      await waitFor(() => expect(wakeMics[0].live).toBe(false));
      expect(isCallLineTaken()).toBe(false);
    }],
  ])("after %s it comes once more, at the next start", async (_, leave) => {
    const { rerender } = startDesktop();
    await offered();
    await leave();
    expect(noticesWait).toHaveBeenLastCalledWith(false);
    // Nothing brings it back on this start.
    rerender(<><WakeWord /><WakeWordSetup clear={false} onUp={noticesWait} /></>);
    rerender(<><WakeWord /><WakeWordSetup clear onUp={noticesWait} /></>);
    await notOffered();
    expect(setupOver).toBe(false);
    cleanup();
    startDesktop();
    await offered();
  });

  it("dismissed, it never comes again, whatever the browser remembers", async () => {
    startDesktop();
    await offered();
    press("wake-setup-dismiss");
    await waitFor(() => expect(setupOver).toBe(true));
    cleanup();
    window.localStorage.clear();
    startDesktop();
    await notOffered();
  });

  it("trains as Settings does, tries the phrase without a call, and switches the listening on only with a press", async () => {
    startDesktop();
    await offered();
    press("wake-setup-now");
    fireEvent.change(screen.getByTestId("wake-setup-phrase"), { target: { value: "Hey Jarvis" } });
    await waitFor(() => expect(screen.getByTestId("wake-setup-record").textContent).toContain("Record “Hey Jarvis”"));
    press("wake-setup-record");
    await speak(0, 10, 38);
    await waitFor(() => expect(screen.getByTestId("wake-setup-record").textContent).toContain("Record ordinary talk"));
    press("wake-setup-record");
    await speak(1, 4, 100);
    await screen.findByTestId("wake-setup-try");
    expect(status).toMatchObject({ phrase: "Hey Jarvis", check: CHECK });
    expect(screen.getByTestId("wake-setup").dataset.step).toBe("try");

    press("wake-setup-try");
    await waitFor(() => expect(screen.getByTestId("wake-setup-trying").textContent).toBe("Say “Hey Jarvis” now"));
    expect(workers.at(-1)!.asked.at(-1)).toMatchObject({ t: "listen", check: CHECK });
    workers.at(-1)!.hear();
    expect((await screen.findByTestId("wake-setup-heard")).textContent).toContain("“Hey Jarvis” was recognized.");
    expect(wakeMics.every((mic) => !mic.live)).toBe(true);
    expect(engineStarts).not.toHaveBeenCalled();
    expect(isCallLineTaken()).toBe(false);

    // Finished without the switch: nothing listens, and nobody is asked again.
    expect(window.localStorage.getItem("clawbox-wake-word")).toBeNull();
    expect(wakeMics).toHaveLength(3);
    press("wake-setup-on");
    await listening(4);
    expect((await screen.findByTestId("wake-setup-listening")).textContent).toBe("Listening for “Hey Jarvis”");
    press("wake-setup-finish");
    expect(screen.queryByTestId("wake-setup")).toBeNull();
    expect(wakeMics[3].live).toBe(true);
    cleanup();
    act(() => switchWakeWord(false));
    startDesktop();
    await notOffered();
  });

  it("finished without that press, nothing listens", async () => {
    status = { ...status, samples: TEN };
    startDesktop();
    await offered();
    press("wake-setup-now");
    press("wake-setup-record");
    await speak(0, 4, 100);
    fireEvent.click(await screen.findByTestId("wake-setup-finish"));
    await notOffered();
    expect(window.localStorage.getItem("clawbox-wake-word")).toBeNull();
    expect(wakeMics).toHaveLength(1);
  });

  it("a test in which the phrase is not heard says so, and never that it listens before it does", async () => {
    status = { ...status, samples: TEN };
    startDesktop();
    await offered();
    press("wake-setup-now");
    press("wake-setup-record");
    await speak(0, 4, 100);
    await screen.findByTestId("wake-setup-try");
    muted = true;
    press("wake-setup-try");
    await waitFor(() => expect(wakeMics).toHaveLength(2));
    expect(screen.getByTestId("wake-setup-trying").textContent).toBe("Get ready…");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { wakeMics[1].start(); await Promise.resolve(); });
    expect(screen.getByTestId("wake-setup-trying").textContent).toBe("Say “Hey Mycroft” now");
    await act(() => vi.advanceTimersByTimeAsync(TRY_MS));
    vi.useRealTimers();
    expect((await screen.findByTestId("wake-setup-missed")).textContent).toContain("“Hey Mycroft” was not recognized.");
    expect(wakeMics[1].live).toBe(false);
    openFails = new DOMException("no", "NotAllowedError");
    press("wake-setup-try");
    expect((await screen.findByTestId("wake-setup-trial-trouble")).textContent).toContain("microphone");
  });

  it("a training that failed is not done: it offers another try, and is offered at the next start", async () => {
    trained = null;
    status = { ...status, samples: TEN };
    startDesktop();
    await offered();
    press("wake-setup-now");
    press("wake-setup-record");
    await speak(0, 4, 100);
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("Too few recordings");
    expect(screen.getByTestId("wake-setup").dataset.step).toBe("voice");
    expect(screen.queryByTestId("wake-setup-on")).toBeNull();
    expect(screen.getByTestId("wake-setup-leave").textContent).toContain("Finish later");
    cleanup();
    startDesktop();
    await offered();

    press("wake-setup-now");
    expect(screen.getByTestId("wake-setup-record").textContent).toContain("Try again");
    press("wake-setup-record");
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("Too few recordings");
    trained = CHECK;
    press("wake-setup-record");
    // The whole round of the phrase again, not one more.
    await waitFor(() => expect(wakeMics).toHaveLength(2));
    await speak(1, 10, 38);
    await screen.findByTestId("wake-setup-try");
    expect(status.samples.filter((one) => one.kind === "phrase")).toHaveLength(20);
  });

  it("a refused microphone is said, with another try", async () => {
    openFails = new DOMException("no", "NotAllowedError");
    startDesktop();
    await offered();
    press("wake-setup-now");
    press("wake-setup-record");
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("microphone");
    openFails = null;
    expect(screen.getByTestId("wake-setup-record").textContent).toContain("Try again");
    press("wake-setup-record");
    await waitFor(() => expect(wakeMics).toHaveLength(1));
  });

  it("a phrase whose files are missing, or do not load, is said, with another try", async () => {
    missing.add("Hey Mycroft");
    startDesktop();
    await offered();
    press("wake-setup-now");
    expect(screen.getByTestId("wake-setup-trouble").textContent).toContain("missing on this ClawBox");
    expect(screen.getByTestId<HTMLButtonElement>("wake-setup-record").disabled).toBe(true);
    missing.clear();
    press("wake-word-again");
    await waitFor(() => expect(screen.queryByTestId("wake-setup-trouble")).toBeNull());
    status = { ...status, samples: TEN };
    damaged.add("Hey Mycroft");
    press("wake-setup-record");
    await speak(0, 10, 38);
    await waitFor(() => expect(screen.getByTestId("wake-setup-record").textContent).toContain("Record ordinary talk"));
    press("wake-setup-record");
    await speak(1, 4, 100);
    expect((await screen.findByTestId("wake-word-said")).textContent).toContain("“Hey Mycroft” could not be loaded.");
    damaged.clear();
    press("wake-setup-record");
    await screen.findByTestId("wake-setup-try");
  });

  it("who has a trained voice for any phrase is not asked, and nothing of theirs changes", async () => {
    others.set("Hey Rhasspy", { samples: TEN, check: CHECK });
    const before = structuredClone([status, held("Hey Rhasspy")]);
    startDesktop();
    await notOffered();
    expect([status, held("Hey Rhasspy")]).toEqual(before);
    expect(wakeRequests().map((one) => one.method)).toEqual(["GET"]);
    expect(window.localStorage.getItem("clawbox-wake-word")).toBeNull();
  });

  it("who listens already is not asked, now or with the listening off later", async () => {
    window.localStorage.setItem("clawbox-wake-word", "on");
    setWakePage({ on: true });
    startDesktop();
    await listening();
    await notOffered();
    expect(wakeMics[0].live).toBe(true);
    expect(status.samples).toEqual([]);
    expect(window.localStorage.getItem("clawbox-wake-word")).toBe("on");
    act(() => switchWakeWord(false));
    cleanup();
    startDesktop();
    await notOffered();
  });

  it("waits for a call, a recording, another dialog and the notices, and asks only then", async () => {
    let line = claimCallLine();
    const elsewhere = callInAnotherTab();
    const question = document.body.appendChild(document.createElement("div"));
    question.setAttribute("role", "alertdialog");
    const { rerender } = startDesktop(false);
    await notOffered();
    rerender(<><WakeWord /><WakeWordSetup clear onUp={noticesWait} /></>);
    await notOffered();
    act(() => line!.release());
    await notOffered();
    elsewhere();
    await notOffered();
    expect(wakeRequests()).toHaveLength(0);
    question.remove();
    await waitFor(() => expect(screen.getByTestId("wake-setup")).toBeTruthy(), { timeout: 3_000 });

    // And it makes room for what begins while it is up.
    expect(noticesWait).toHaveBeenLastCalledWith(true);
    act(() => { line = claimCallLine(); });
    expect(screen.queryByTestId("wake-setup")).toBeNull();
    // The notices do not wait for a pop-up that is not there.
    expect(noticesWait).toHaveBeenLastCalledWith(false);
    act(() => line!.release());
    await offered();
    let recorded = () => {};
    act(() => { recorded = markChatRecording(); });
    expect(screen.queryByTestId("wake-setup")).toBeNull();
    act(() => recorded());
    await offered();
    // A call in another tab as well.
    const over = callInAnotherTab();
    await waitFor(() => expect(screen.queryByTestId("wake-setup")).toBeNull(), { timeout: 4_000 });
    await notOffered();
    over();
    await offered();
  });

  it("waits for a call that another tab already has at the start, and asks the box only after it", async () => {
    const over = callInAnotherTab();
    startDesktop();
    await notOffered();
    expect(wakeRequests()).toHaveLength(0);
    over();
    await offered();
  });

  it("waits for a screen recording, and makes room for one", async () => {
    vi.stubGlobal("MediaRecorder", class { static isTypeSupported = () => true; });
    Object.assign(navigator.mediaDevices, { getDisplayMedia: () => new Promise(() => {}) });
    const record = () => act(() => startScreenRecording({ microphone: false }));
    record();
    startDesktop();
    await notOffered();
    act(() => stopScreenRecording());
    await offered();
    record();
    expect(screen.queryByTestId("wake-setup")).toBeNull();
    await notOffered();
    act(() => stopScreenRecording());
    await offered();
  });

  it("does not come up over a question that opened while the box took its time", async () => {
    let answers = () => {};
    statusRead = () => new Promise((done) => { answers = done; });
    startDesktop();
    await waitFor(() => expect(wakeRequests()).toHaveLength(1));
    const question = document.body.appendChild(document.createElement("div"));
    question.setAttribute("role", "alertdialog");
    statusRead = null;
    await act(async () => answers());
    await notOffered();
    question.remove();
    await waitFor(() => expect(screen.getByTestId("wake-setup")).toBeTruthy(), { timeout: 3_000 });
  });

  it("does not come up over a call that began while the box took its time", async () => {
    let answers = () => {};
    statusRead = () => new Promise((done) => { answers = done; });
    startDesktop();
    await waitFor(() => expect(wakeRequests()).toHaveLength(1));
    const over = callInAnotherTab();
    statusRead = null;
    await act(async () => answers());
    await notOffered();
    over();
    await screen.findByTestId("wake-setup", {}, { timeout: 3_000 });
  });

  it.each([
    ["dismissed", () => { setupOver = true; }],
    ["trained for another phrase", () => { others.set("Hey Jarvis", { samples: TEN, check: CHECK }); }],
  ])("%s elsewhere while a call had its place, it does not come back", async (_, elsewhere) => {
    startDesktop();
    await offered();
    let line = claimCallLine();
    await waitFor(() => expect(screen.queryByTestId("wake-setup")).toBeNull());
    elsewhere();
    act(() => line!.release());
    await notOffered();
    // Nor a setup that was begun.
    cleanup();
    setupOver = false;
    others.clear();
    startDesktop();
    await offered();
    press("wake-setup-now");
    act(() => { line = claimCallLine(); });
    elsewhere();
    act(() => line!.release());
    await notOffered();
  });

  it("begun before a call, it goes on after it with the recordings the box has", async () => {
    startDesktop();
    await offered();
    press("wake-setup-now");
    press("wake-setup-record");
    await speak(0, 10, 38);
    await waitFor(() => expect(screen.getByTestId("wake-setup-record").textContent).toContain("Record ordinary talk"));
    let line: ReturnType<typeof claimCallLine> = null;
    act(() => { line = claimCallLine(); });
    expect(screen.queryByTestId("wake-setup")).toBeNull();
    act(() => line!.release());
    expect((await offered()).dataset.step).toBe("voice");
    expect(screen.getByTestId("wake-setup-record").textContent).toContain("Record ordinary talk");
  });

  it("leaves when the box's next answer says that it is over", async () => {
    startDesktop();
    await offered();
    setupOver = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await waitFor(() => expect(screen.queryByTestId("wake-setup")).toBeNull());
  });

  it("a Dismiss that the box did not save is said, and can be pressed again", async () => {
    patchFails = true;
    startDesktop();
    await offered();
    press("wake-setup-dismiss");
    expect((await screen.findByTestId("wake-setup-not-saved")).textContent).toContain("That could not be saved. Try again.");
    expect(setupOver).toBe(false);
    patchFails = false;
    press("wake-setup-dismiss");
    await waitFor(() => expect(screen.queryByTestId("wake-setup")).toBeNull());
    expect(setupOver).toBe(true);
  });

  it("who listens is recorded at a later try when the box did not save it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    patchFails = true;
    setWakePage({ on: true });
    startDesktop(false);
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    act(() => switchWakeWord(false));
    expect(setupOver).toBe(false);
    patchFails = false;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(setupOver).toBe(true);
  });

  it("who listens at the start and stops while a notice is up is not asked after it", async () => {
    window.localStorage.setItem("clawbox-wake-word", "on");
    setWakePage({ on: true });
    const { rerender } = startDesktop(false);
    await waitFor(() => expect(setupOver).toBe(true));
    act(() => switchWakeWord(false));
    rerender(<><WakeWord /><WakeWordSetup clear onUp={noticesWait} /></>);
    await notOffered();
    cleanup();
    startDesktop();
    await notOffered();
    expect(status.samples).toEqual([]);
  });

  it("leaves a screen with nobody at it until the next start, and stays once it is touched", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    startDesktop();
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByTestId("wake-setup")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(NOTICE_AUTO_HIDE_MS));
    expect(screen.queryByTestId("wake-setup")).toBeNull();
    expect(setupOver).toBe(false);
    cleanup();
    startDesktop();
    await act(() => vi.advanceTimersByTimeAsync(1));
    fireEvent.pointerDown(screen.getByTestId("wake-setup"));
    await act(() => vi.advanceTimersByTimeAsync(NOTICE_AUTO_HIDE_MS * 2));
    expect(screen.getByTestId("wake-setup")).toBeTruthy();
  });
});
