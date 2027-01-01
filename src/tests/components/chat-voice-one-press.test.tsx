import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import ChatPopup from "@/components/ChatPopup";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { claimCallLine } from "@/lib/call/call-state";
import { HOLD_TO_TALK_KEY } from "@/lib/chat-hold-to-talk";
import { LEVEL_EVERY_MS, LISTEN_PENDING_MS, NO_SPEECH_MS, SEND_AFTER_QUIET_MS } from "@/lib/chat-voice-input";

/**
 * TASK-3967: a spoken message with ONE press, from the desktop.
 *
 * The real desktop with the real chat: the shelf's voice button opens the chat
 * and the recording starts by itself once it is connected, sends itself after
 * speech and a pause, and is thrown away when nobody spoke. What it must never
 * do is the other half: two recordings, a microphone left open behind a closed
 * or disconnected chat, or one that opens minutes after the press.
 */

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const sentTexts: string[] = [];
/** The conversation each of them went to. */
const sentTo: (string | undefined)[] = [];
let transcribeCalls = 0;
/** A transcription waits for this, once. */
let transcript: Promise<void> | null = null;
let canTranscribe = true;
let capabilityReads = 0;
/** Whether the fake gateway answers a new socket. */
let resetRefused = false;
/** Set: the box answers a restart only once this resolves. */
let resetAnswer: Promise<void> | null = null;
let gatewayUp = true;
/** How loud the microphone is, 0..1, from each moment on. */
let loudness: { from: number; level: number }[] = [];
const setLevel = (level: number) => { loudness.push({ from: Date.now(), level }); };
const levelAt = (at: number) => loudness.findLast((l) => l.from <= at)?.level ?? 0.001;
let openTracks = 0;
let streams = 0;
/** The loudness timer, called once more between a recording's end and the render that clears it. */
let lateTick: (() => void) | null = null;

class FakeGatewayWs {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static last: FakeGatewayWs | null = null;

  readyState = FakeGatewayWs.OPEN;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;

  constructor(public url: string) {
    FakeGatewayWs.last = this;
    if (gatewayUp) this.challenge();
  }

  challenge() {
    setTimeout(() => this.emit({ type: "event", event: "connect.challenge", payload: { nonce: "test-nonce" } }), 0);
  }

  send(raw: string) {
    const frame = JSON.parse(raw) as { type?: string; id?: string; method?: string; params?: { message?: string; sessionKey?: string } };
    if (frame.type !== "req") return;
    if (frame.method === "chat.send" && frame.params?.message) { sentTexts.push(frame.params.message); sentTo.push(frame.params.sessionKey); }
    const payload = frame.method === "connect"
      ? { snapshot: { sessionDefaults: { mainSessionKey: "agent:main:main" } } }
      : frame.method === "chat.history"
      ? { messages: [{ role: "assistant", content: [{ type: "text", text: "hello" }], timestamp: 1787260000000 }] }
      : {};
    if (frame.method === "sessions.reset" && resetAnswer) {
      void resetAnswer.then(() => this.emit(resetRefused ? { type: "res", id: frame.id, ok: false, error: { code: "UNAVAILABLE", message: "refused" } } : { type: "res", id: frame.id, ok: true, payload }));
      return;
    }
    if (frame.method === "sessions.reset" && resetRefused) { setTimeout(() => this.emit({ type: "res", id: frame.id, ok: false, error: { code: "UNAVAILABLE", message: "refused" } }), 0); return; }
    setTimeout(() => this.emit({ type: "res", id: frame.id, ok: true, payload }), 0);
  }

  drop() { this.readyState = FakeGatewayWs.CLOSED; this.onclose?.({ code: 1006, reason: "" } as CloseEvent); }
  close() { this.readyState = FakeGatewayWs.CLOSED; }
  addEventListener() {}
  removeEventListener() {}
  private emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent); }
}

class FakeMediaRecorder {
  static instances: FakeMediaRecorder[] = [];
  static isTypeSupported = () => true;
  /** Set: the end is told this much later, as a browser may. */
  static endsAfter: Promise<void> | null = null;
  state: "inactive" | "recording" = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { FakeMediaRecorder.instances.push(this); }
  start() { this.state = "recording"; }
  stop() {
    this.state = "inactive";
    if (FakeMediaRecorder.endsAfter) void FakeMediaRecorder.endsAfter.then(() => this.ended());
    else this.ended();
  }
  private ended() {
    this.ondataavailable?.({ data: new Blob([new Uint8Array([1])], { type: this.mimeType }) });
    this.onstop?.();
    lateTick?.();
  }
}

class FakeAudioContext {
  /** What the device runs at, given when no rate is asked for. */
  static deviceRate = 48_000;
  /** What the browser refuses: a rate of the page's choosing, or any context at all. */
  static refuses: "rate" | "all" | null = null;
  state = "running";
  sampleRate: number;
  constructor(options?: AudioContextOptions) {
    if (FakeAudioContext.refuses === "all" || (FakeAudioContext.refuses === "rate" && options?.sampleRate)) throw new Error("not supported");
    this.sampleRate = options?.sampleRate ?? FakeAudioContext.deviceRate;
  }
  /** What the microphone heard last, as an analyser hands it over: newest at the end. */
  createAnalyser() {
    const node = this.createDelay();
    return Object.assign(node, {
      fftSize: 2048,
      getFloatTimeDomainData: (out: Float32Array) => {
        const now = Date.now() - node.lag() * 1_000;
        for (let i = 0; i < out.length; i++) out[i] = levelAt(now - (out.length - i) * 1_000 / this.sampleRate);
      },
    });
  }
  /** Every node hands on what reached it, later by its own delay. */
  createDelay() {
    let from = () => 0;
    const node = {
      delayTime: { value: 0 },
      lag: () => from() + node.delayTime.value,
      connect: (to: { hear: (lag: () => number) => void }) => to.hear(node.lag),
      hear: (lag: () => number) => { from = lag; },
    };
    return node;
  }
  createMediaStreamSource() { return this.createDelay(); }
  async resume() {}
  async close() {}
}

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/setup-api/desktop/state")) return answer({ user: "clawbox", state: null });
    // A desktop that has been used: a fresh one opens the chat by itself, once.
    if (url.includes("/setup-api/preferences")) return answer({ wp_id: "default" });
    if (url.includes("/setup-api/users/me")) return answer({ username: "clawbox", isOwner: true, multiUser: false });
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (url.includes("/setup-api/chat/capabilities")) {
      capabilityReads += 1;
      return answer({ harness: "openclaw", facts: { hasClawaiToken: canTranscribe, hermesSupportsImages: false } });
    }
    if (url.includes("/setup-api/chat/model")) return answer({ options: [], activeOptionId: "" });
    if (url.includes("/setup-api/gateway/ws-config")) return answer({ token: "t", wsUrl: "ws://localhost/gw" });
    if (url.includes("/setup-api/chat/transcribe")) { transcribeCalls += 1; await transcript; return answer({ ok: true, text: "turn on the lamp" }); }
    return answer({});
  }));
}

function installMicrophone() {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getUserMedia: async () => {
        openTracks += 1;
        streams += 1;
        let live = true;
        return { getTracks: () => [{ stop: () => { if (live) { live = false; openTracks -= 1; } } }] };
      },
    },
  });
}

/** The desktop, chat closed, its voice button drawn. */
async function desktop() {
  render(<ChromeDesktop />);
  return screen.findByTestId("shelf-voice-button", undefined, { timeout: 15_000 });
}
const listening = () => screen.findByTestId("voice-stop", undefined, { timeout: 15_000 });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** From here the clock is the test's: the desktop mounted on the real one. */
const holdTime = () => vi.useFakeTimers({ shouldAdvanceTime: true });
function tickLate() {
  const every = window.setInterval.bind(window);
  vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => {
    if (ms === LEVEL_EVERY_MS) lateTick = fn;
    return every(fn, ms);
  }) as typeof setInterval);
}
async function speak(ms: number) { setLevel(0.1); await advance(ms); setLevel(0.001); }
/** Press the shelf's button and wait for the recording, on the test's clock. */
async function pressAndListen() {
  const button = await desktop();
  holdTime();
  fireEvent.click(button);
  await listening();
  await advance(300);
  return button;
}

beforeEach(() => {
  sentTexts.length = 0;
  sentTo.length = 0;
  FakeMediaRecorder.instances.length = 0;
  FakeMediaRecorder.endsAfter = null;
  FakeGatewayWs.last = null;
  transcribeCalls = 0;
  transcript = null;
  canTranscribe = true;
  capabilityReads = 0;
  gatewayUp = true;
  resetRefused = false;
  resetAnswer = null;
  loudness = [];
  openTracks = 0;
  streams = 0;
  FakeAudioContext.deviceRate = 48_000;
  FakeAudioContext.refuses = null;
  lateTick = null;
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
  Object.defineProperty(window, "innerWidth", { value: 1280, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
  vi.stubGlobal("WebSocket", FakeGatewayWs as unknown as typeof WebSocket);
  vi.stubGlobal("MediaRecorder", FakeMediaRecorder as unknown as typeof MediaRecorder);
  vi.stubGlobal("AudioContext", FakeAudioContext as unknown as typeof AudioContext);
  installFetch();
  installMicrophone();
});

afterEach(() => {
  // The spies first: one laid over the test clock's setInterval would put that dead
  // clock's own back over the real one, and no interval would run in the tests after it.
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetHarnessCache();
  _resetSessionUserForTest();
});

describe("the shelf's voice button", () => {
  it("opens the closed chat with one press and records once it is connected", async () => {
    gatewayUp = false;
    const button = await desktop();
    expect(screen.queryByTestId("chat-composer")).toBeNull();

    fireEvent.click(button);

    expect(await screen.findByTestId("chat-composer")).toBeInTheDocument();
    // The texts may still be loading: this is the file's first look at them.
    await waitFor(() => expect(screen.getByTestId("voice-status")).toHaveTextContent("Opening the chat"));
    expect(streams).toBe(0);
    await waitFor(() => expect(FakeGatewayWs.last).not.toBeNull());
    FakeGatewayWs.last!.challenge();
    await listening();
    expect(FakeMediaRecorder.instances).toHaveLength(1);
    expect(screen.getByTestId("voice-clock")).toBeInTheDocument();
  });

  it("starts one recording for a double press", async () => {
    const button = await desktop();
    fireEvent.click(button, { detail: 1 });
    fireEvent.click(button, { detail: 2 });
    fireEvent.click(button);
    await listening();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(streams).toBe(1);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
  });

  it("sends at once when it is pressed again while recording", async () => {
    const button = await pressAndListen();
    await speak(500);
    fireEvent.click(button);
    await waitFor(() => expect(sentTexts).toContain("turn on the lamp"));
    expect(openTracks).toBe(0);
  });

  it("is not drawn where the box cannot transcribe", async () => {
    canTranscribe = false;
    render(<ChromeDesktop />);
    await screen.findByTestId("shelf-power-button", undefined, { timeout: 15_000 });
    await waitFor(() => expect(capabilityReads).toBeGreaterThan(0));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByTestId("shelf-voice-button")).toBeNull();
  });

  it("opens the chat with the tunnel dialog on an address without microphone access", async () => {
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
    vi.stubGlobal("isSecureContext", false);
    fireEvent.click(await desktop());
    expect(await screen.findByTestId("voice-tunnel-dialog")).toBeInTheDocument();
    expect(FakeMediaRecorder.instances).toHaveLength(0);
  });
});

describe("a recording started with one press", () => {
  it("sends itself once, after speech and a pause, and not in a pause between sentences", async () => {
    await pressAndListen();
    await speak(1_000);
    await advance(SEND_AFTER_QUIET_MS - 700);
    await speak(1_000);
    expect(transcribeCalls).toBe(0);
    await advance(SEND_AFTER_QUIET_MS + 200);
    await waitFor(() => expect(sentTexts.filter((s) => s === "turn on the lamp")).toHaveLength(1));
    expect(transcribeCalls).toBe(1);
    expect(openTracks).toBe(0);
  });

  it("sends its words when the loudness is read once more after its end", async () => {
    const button = await desktop();
    holdTime();
    tickLate();
    fireEvent.click(button);
    await listening();
    await advance(300);
    await speak(1_000);
    await advance(SEND_AFTER_QUIET_MS + 200);
    expect(lateTick).not.toBeNull();
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(transcribeCalls).toBe(1);
  });

  it.each([[48_000, null], [96_000, null], [96_000, "rate"], [192_000, "rate"]] as const)("ends in a hidden tab too, where timers run once a second (device at %i Hz, browser refuses: %s)", async (rate, refuses) => {
    FakeAudioContext.deviceRate = rate;
    FakeAudioContext.refuses = refuses;
    const button = await desktop();
    holdTime();
    const every = window.setInterval.bind(window);
    vi.spyOn(globalThis, "setInterval").mockImplementation(((fn: () => void, ms?: number) => every(fn, Math.max(1_000, ms ?? 0))) as typeof setInterval);
    fireEvent.click(button);
    await listening();
    await advance(1_000);
    await speak(1_500);
    await advance(SEND_AFTER_QUIET_MS + 1_500);
    expect(transcribeCalls).toBe(1);
    expect(openTracks).toBe(0);
  });

  it("still ends itself where the browser takes a microphone only at its own rate", async () => {
    FakeAudioContext.refuses = "rate";
    await pressAndListen();
    await speak(1_000);
    await advance(SEND_AFTER_QUIET_MS + 200);
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
  });

  it("waits for Stop where the browser gives no loudness at all", async () => {
    FakeAudioContext.refuses = "all";
    await pressAndListen();
    await advance(NO_SPEECH_MS + SEND_AFTER_QUIET_MS);
    fireEvent.click(screen.getByTestId("voice-stop"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
  });

  it("sends nothing when nobody speaks, and says so", async () => {
    await pressAndListen();
    await advance(NO_SPEECH_MS - 1_000);
    expect(screen.getByTestId("voice-stop")).toBeInTheDocument();
    await advance(1_500);
    expect(await screen.findByText(/Nothing was heard/)).toBeInTheDocument();
    expect(transcribeCalls).toBe(0);
    expect(openTracks).toBe(0);
  });

  it("keeps a voice too quiet to notice for Retry, and uploads it only then", async () => {
    await pressAndListen();
    setLevel(0.004);
    await advance(NO_SPEECH_MS + 500);
    expect(await screen.findByText(/Nothing was heard/)).toBeInTheDocument();
    expect(openTracks).toBe(0);
    expect(transcribeCalls).toBe(0);
    fireEvent.click(screen.getByTestId("voice-retry"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(transcribeCalls).toBe(1);
  });

  it("leaves a held key to its release: silence never ends it", async () => {
    fireEvent.click(await desktop());
    await listening();
    fireEvent.click(screen.getByTestId("voice-cancel"));
    await screen.findByTestId("voice-record");
    holdTime();
    // Its release comes long after the quiet that would have sent it: a late
    // reading must not throw the words away.
    tickLate();
    fireEvent.keyDown(window, { key: HOLD_TO_TALK_KEY });
    await listening();
    await speak(1_000);
    await advance(NO_SPEECH_MS + SEND_AFTER_QUIET_MS);
    expect(screen.getByTestId("voice-stop")).toHaveAttribute("data-held", "key");
    expect(transcribeCalls).toBe(0);
    fireEvent.keyUp(window, { key: HOLD_TO_TALK_KEY });
    await waitFor(() => expect(sentTexts).toContain("turn on the lamp"));
  });
});

describe("a spoken message stays in the conversation it was said in", () => {
  const MAIN = "agent:main:main";
  const newTab = async () => {
    await waitFor(() => expect(screen.getByTestId("chat-new-tab")).toBeEnabled(), { timeout: 10_000 });
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(screen.getAllByTestId("chat-tab")).toHaveLength(2));
    expect(screen.getAllByTestId("chat-tab")[0]).toHaveAttribute("aria-selected", "false");
  };
  const openMain = () => fireEvent.click(screen.getAllByTestId("chat-tab")[0]);

  it("does not send itself from another tab, only once its own is back", async () => {
    await pressAndListen();
    await speak(1_000);
    await newTab();
    await advance(SEND_AFTER_QUIET_MS + 1_000);
    expect(transcribeCalls).toBe(0);
    expect(screen.getByTestId("voice-status")).not.toHaveTextContent("sends when you pause");
    openMain();
    await advance(SEND_AFTER_QUIET_MS + 500);
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(sentTo).toEqual([MAIN]);
  });

  it("goes to another tab when Send is pressed there", async () => {
    await pressAndListen();
    await speak(1_000);
    await newTab();
    fireEvent.click(screen.getByTestId("voice-stop"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(sentTo[0]).not.toBe(MAIN);
  });

  it("waits for its own tab when that was left before the words were ready", async () => {
    let ready = () => {};
    transcript = new Promise((resolve) => { ready = resolve; });
    await pressAndListen();
    await speak(1_000);
    await advance(SEND_AFTER_QUIET_MS + 200);
    expect(transcribeCalls).toBe(1);
    await newTab();
    await act(async () => { ready(); });
    await advance(500);
    expect(sentTexts).toEqual([]);
    openMain();
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(sentTo).toEqual([MAIN]);
  });

  it("pushes no waiting message out of its own tab's full line", async () => {
    let ready = () => {};
    transcript = new Promise((resolve) => { ready = resolve; });
    await pressAndListen();
    await speak(1_000);
    await advance(SEND_AFTER_QUIET_MS + 200);
    expect(transcribeCalls).toBe(1);
    const composer = screen.getByTestId("chat-popup").querySelector("textarea")!;
    // The first one runs, and twenty wait behind it.
    for (let i = 0; i <= 20; i++) {
      fireEvent.change(composer, { target: { value: `typed ${i}` } });
      fireEvent.keyDown(composer, { key: "Enter" });
      await advance(20);
    }
    expect(screen.getByText("typed 1")).toBeInTheDocument();
    await newTab();
    await act(async () => { ready(); });
    expect(await screen.findByTestId("voice-retry")).toBeInTheDocument();
    openMain();
    expect(await screen.findByText("typed 1")).toBeInTheDocument();
    // Retried with that line on screen, it is refused there too.
    fireEvent.click(screen.getByTestId("voice-retry"));
    await waitFor(() => expect(transcribeCalls).toBe(2));
    expect(await screen.findByTestId("voice-retry")).toBeInTheDocument();
    expect(screen.getByText("typed 1")).toBeInTheDocument();
    expect(sentTexts).toEqual(["typed 0"]);
  });

  it("is retried into its conversation's own window", async () => {
    const button = await desktop();
    fireEvent.click(button);
    await listening();
    fireEvent.click(screen.getByTestId("voice-cancel"));
    await newTab();
    fireEvent.click(await screen.findByTestId("voice-record"));
    await listening();
    await act(async () => { FakeGatewayWs.last!.drop(); });
    await screen.findByTestId("voice-retry");
    await waitFor(() => expect(screen.getByTestId("chat-open-in-window")).toBeEnabled(), { timeout: 10_000 });
    fireEvent.click(screen.getByTestId("chat-open-in-window"));
    await waitFor(() => expect(screen.getAllByTestId("chat-popup")).toHaveLength(2));
    fireEvent.click(screen.getByTestId("voice-retry"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]), { timeout: 10_000 });
    expect(sentTo[0]).not.toBe(MAIN);
    expect(screen.queryByTestId("voice-retry")).toBeNull();
    expect(transcribeCalls).toBe(1);
  });
});

describe("the microphone never outlives the chat", () => {
  it("is released when the chat closes, and nothing is sent", async () => {
    await pressAndListen();
    await speak(500);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(openTracks).toBe(0));
    await advance(NO_SPEECH_MS + LISTEN_PENDING_MS);
    expect(transcribeCalls).toBe(0);
    expect(streams).toBe(1);
  });

  it("is released when the connection drops, with what was said kept for Retry", async () => {
    await pressAndListen();
    await speak(500);
    gatewayUp = false;
    await act(async () => { FakeGatewayWs.last!.drop(); });
    expect(openTracks).toBe(0);
    expect(await screen.findByText(/No connection to the chat/)).toBeInTheDocument();
    expect(screen.getByTestId("voice-retry")).toBeInTheDocument();
    expect(transcribeCalls).toBe(0);
  });

  it("keeps those words for Retry when the button is pressed during a call", async () => {
    const button = await pressAndListen();
    await speak(500);
    gatewayUp = false;
    await act(async () => { FakeGatewayWs.last!.drop(); });
    await screen.findByTestId("voice-retry");
    let line: ReturnType<typeof claimCallLine> = null;
    act(() => { line = claimCallLine(); });
    try {
      fireEvent.click(button);
      await advance(300);
      expect(screen.getByTestId("voice-retry")).toBeInTheDocument();
      expect(screen.queryByTestId("voice-cancel")).toBeNull();
      expect(streams).toBe(1);
    } finally {
      act(() => line?.release());
    }
  });

  it("keeps those words for Retry when a held key is let go after the drop", async () => {
    fireEvent.click(await desktop());
    await listening();
    fireEvent.click(screen.getByTestId("voice-cancel"));
    await screen.findByTestId("voice-record");
    holdTime();
    fireEvent.keyDown(window, { key: HOLD_TO_TALK_KEY });
    await listening();
    await speak(1_000);
    gatewayUp = false;
    await act(async () => { FakeGatewayWs.last!.drop(); });
    fireEvent.keyUp(window, { key: HOLD_TO_TALK_KEY });
    expect(await screen.findByTestId("voice-retry")).toBeInTheDocument();
    expect(transcribeCalls).toBe(0);
  });

  it.each(["runs out", "is cancelled"])("keeps those words for Retry when a press before the reconnect %s", async (end) => {
    const button = await pressAndListen();
    await speak(500);
    gatewayUp = false;
    await act(async () => { FakeGatewayWs.last!.drop(); });
    await screen.findByTestId("voice-retry");
    fireEvent.click(button);
    const cancel = await screen.findByTestId("voice-cancel");
    if (end === "is cancelled") fireEvent.click(cancel);
    else await advance(LISTEN_PENDING_MS + 100);
    expect(await screen.findByTestId("voice-retry")).toBeInTheDocument();
  });

  it("keeps those words for Retry when the connection drops again while the microphone opens", async () => {
    const button = await pressAndListen();
    await speak(500);
    await act(async () => { FakeGatewayWs.last!.drop(); });
    await screen.findByTestId("voice-retry");
    navigator.mediaDevices.getUserMedia = vi.fn(() => new Promise<MediaStream>(() => {}));
    fireEvent.click(button);
    await waitFor(() => expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalled(), { timeout: 10_000 });
    gatewayUp = false;
    await act(async () => { FakeGatewayWs.last!.drop(); });
    expect(await screen.findByTestId("voice-retry")).toBeInTheDocument();
  });

  it("ends a recording on a restart, and sends nothing of it", async () => {
    await pressAndListen();
    await speak(1_000);
    fireEvent.click(screen.getByTestId("chat-tab-restart"));
    await advance(SEND_AFTER_QUIET_MS + 1_000);
    expect(openTracks).toBe(0);
    expect(transcribeCalls).toBe(0);
    expect(sentTexts).toEqual([]);
    expect(screen.queryByTestId("voice-status")).toBeNull();
  });

  it("keeps those words for Retry when the restart is refused", async () => {
    resetRefused = true;
    await pressAndListen();
    await speak(1_000);
    fireEvent.click(screen.getByTestId("chat-tab-restart"));
    await screen.findByText(/Could not start a new chat/);
    expect(openTracks).toBe(0);
    fireEvent.click(screen.getByTestId("voice-retry"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
  });

  it("never lets words said before a restart land in the fresh conversation", async () => {
    let ready = () => {};
    transcript = new Promise((resolve) => { ready = resolve; });
    await pressAndListen();
    await speak(1_000);
    await advance(SEND_AFTER_QUIET_MS + 200);
    expect(transcribeCalls).toBe(1);
    fireEvent.click(screen.getByTestId("chat-tab-restart"));
    await advance(500);
    await act(async () => { ready(); });
    await advance(500);
    expect(sentTexts).toEqual([]);
    expect(screen.queryByTestId("voice-status")).toBeNull();
  });

  it.each([false, true])("offers no Retry until the restart is answered (refused: %s)", async (refused) => {
    let settle = () => {};
    resetAnswer = new Promise((resolve) => { settle = resolve; });
    resetRefused = refused;
    await pressAndListen();
    await speak(1_000);
    fireEvent.click(screen.getByTestId("chat-tab-restart"));
    await advance(300);
    expect(openTracks).toBe(0);
    expect(screen.queryByTestId("voice-retry")).toBeNull();
    await act(async () => { settle(); });
    await advance(300);
    expect(screen.queryAllByTestId("voice-retry")).toHaveLength(refused ? 1 : 0);
    expect(transcribeCalls).toBe(0);
  });

  it.each([false, true])("treats a recording that ends after the restart was answered the same (refused: %s)", async (refused) => {
    let end = () => {};
    FakeMediaRecorder.endsAfter = new Promise((resolve) => { end = resolve; });
    resetRefused = refused;
    await pressAndListen();
    await speak(1_000);
    fireEvent.click(screen.getByTestId("chat-tab-restart"));
    await advance(500);
    await act(async () => { end(); });
    await advance(300);
    expect(openTracks).toBe(0);
    expect(transcribeCalls).toBe(0);
    expect(screen.queryAllByTestId("voice-retry")).toHaveLength(refused ? 1 : 0);
  });

  it.each(["is refused", "cannot be recorded", "does not start", "fails", "is empty", "is too short"])("keeps those words for Retry when the next microphone %s", async (how) => {
    await pressAndListen();
    await speak(500);
    await act(async () => { FakeGatewayWs.last!.drop(); });
    await screen.findByTestId("voice-retry");
    await waitFor(() => expect(screen.getByTestId("voice-record")).toBeEnabled(), { timeout: 10_000 });
    if (how === "is refused") navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("no", "NotAllowedError"); };
    if (how === "cannot be recorded") vi.stubGlobal("MediaRecorder", Object.assign(function () { throw new Error("no"); }, { isTypeSupported: () => true }));
    if (how === "does not start") vi.spyOn(FakeMediaRecorder.prototype, "start").mockImplementation(() => { throw new Error("no"); });
    if (how === "is too short") {
      // However long the test takes, the key was down for no time at all.
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
      fireEvent.keyDown(window, { key: HOLD_TO_TALK_KEY });
      await listening();
      fireEvent.keyUp(window, { key: HOLD_TO_TALK_KEY });
      clock.mockRestore();
    } else fireEvent.click(screen.getByTestId("voice-record"));
    if (how === "fails" || how === "is empty") {
      await listening();
      const recorder = FakeMediaRecorder.instances.at(-1)!;
      if (how === "fails") await act(async () => { recorder.onerror!(); });
      else { recorder.ondataavailable = null; fireEvent.click(screen.getByTestId("voice-stop")); }
    }
    fireEvent.click(await screen.findByTestId("voice-retry"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(openTracks).toBe(0);
  });

  it("retries those words in the conversation they were said in", async () => {
    await pressAndListen();
    await speak(500);
    await act(async () => { FakeGatewayWs.last!.drop(); });
    await screen.findByTestId("voice-retry");
    await waitFor(() => expect(screen.getByTestId("chat-new-tab")).toBeEnabled(), { timeout: 10_000 });
    fireEvent.click(screen.getByTestId("chat-new-tab"));
    await waitFor(() => expect(screen.getAllByTestId("chat-tab")).toHaveLength(2));
    expect(screen.getAllByTestId("chat-tab")[0]).toHaveAttribute("aria-selected", "false");
    fireEvent.click(screen.getByTestId("voice-retry"));
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]), { timeout: 10_000 });
    expect(sentTo).toEqual(["agent:main:main"]);
  });

  it("ends the recording in another chat window, which still sends its words", async () => {
    render(<ChatPopup isOpen onClose={() => {}} windowSession="agent:main:clawbox-abcdefabcdef" windowTitle="Lisbon trip" />);
    const other = await screen.findByTestId("chat-popup");
    await waitFor(() => expect(within(other).getByTestId("voice-record")).toBeEnabled());
    fireEvent.click(within(other).getByTestId("voice-record"));
    await within(other).findByTestId("voice-stop");
    fireEvent.click(await desktop());
    await waitFor(() => expect(streams).toBe(2), { timeout: 15_000 });
    await waitFor(() => expect(sentTexts).toEqual(["turn on the lamp"]));
    expect(within(other).queryByTestId("voice-stop")).toBeNull();
    expect(transcribeCalls).toBe(1);
    expect(openTracks).toBe(1);
  });

  it("gives up a start in another chat window that still waits for permission", async () => {
    const open = navigator.mediaDevices.getUserMedia;
    let allow = () => {};
    const asked = new Promise<void>((resolve) => { allow = resolve; });
    navigator.mediaDevices.getUserMedia = async (c) => { navigator.mediaDevices.getUserMedia = open; await asked; return open(c); };
    render(<ChatPopup isOpen onClose={() => {}} windowSession="agent:main:clawbox-abcdefabcdef" windowTitle="Lisbon trip" />);
    const other = await screen.findByTestId("chat-popup");
    await waitFor(() => expect(within(other).getByTestId("voice-record")).toBeEnabled());
    fireEvent.click(within(other).getByTestId("voice-record"));
    fireEvent.click(await desktop());
    await listening();
    await act(async () => { allow(); await new Promise((r) => setTimeout(r, 50)); });
    expect(streams).toBe(2);
    expect(openTracks).toBe(1);
    expect(FakeMediaRecorder.instances).toHaveLength(1);
  });

  it("keeps words for Retry when another chat window takes the microphone during the request", async () => {
    render(<ChatPopup isOpen onClose={() => {}} windowSession="agent:main:clawbox-abcdefabcdef" windowTitle="Lisbon trip" />);
    const other = await screen.findByTestId("chat-popup");
    await waitFor(() => expect(within(other).getByTestId("voice-record")).toBeEnabled());
    const socket = FakeGatewayWs.last!;
    const button = await desktop();
    fireEvent.click(within(other).getByTestId("voice-record"));
    await within(other).findByTestId("voice-stop");
    await act(async () => { socket.drop(); });
    await within(other).findByTestId("voice-retry");
    await waitFor(() => expect(within(other).getByTestId("voice-record")).toBeEnabled(), { timeout: 10_000 });
    const open = navigator.mediaDevices.getUserMedia;
    navigator.mediaDevices.getUserMedia = () => { navigator.mediaDevices.getUserMedia = open; return new Promise<MediaStream>(() => {}); };
    fireEvent.click(within(other).getByTestId("voice-record"));
    fireEvent.click(button);
    await waitFor(() => expect(streams).toBe(2), { timeout: 15_000 });
    expect(await within(other).findByTestId("voice-retry")).toBeInTheDocument();
  });

  it("sends no held words when another chat window starts recording", async () => {
    render(<ChatPopup isOpen onClose={() => {}} windowSession="agent:main:clawbox-abcdefabcdef" windowTitle="Lisbon trip" />);
    const other = await screen.findByTestId("chat-popup");
    await waitFor(() => expect(within(other).getByTestId("voice-record")).toBeEnabled());
    fireEvent.click(await desktop());
    await listening();
    fireEvent.click(screen.getByTestId("voice-cancel"));
    await waitFor(() => expect(screen.queryByTestId("voice-cancel")).toBeNull());
    fireEvent.keyDown(window, { key: HOLD_TO_TALK_KEY });
    await listening();
    fireEvent.click(within(other).getByTestId("voice-record"));
    await within(other).findByTestId("voice-stop");
    fireEvent.keyUp(window, { key: HOLD_TO_TALK_KEY });
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(transcribeCalls).toBe(0);
    expect(openTracks).toBe(1);
  });

  it("never opens for a press the chat did not connect to in time", async () => {
    gatewayUp = false;
    const button = await desktop();
    holdTime();
    fireEvent.click(button);
    await screen.findByTestId("voice-status");
    await advance(LISTEN_PENDING_MS + 100);
    expect(screen.getByText(/No connection to the chat/)).toBeInTheDocument();
    gatewayUp = true;
    FakeGatewayWs.last?.challenge();
    await advance(5_000);
    expect(streams).toBe(0);
  });

  it("never opens for a press whose chat was closed again before it connected", async () => {
    gatewayUp = false;
    fireEvent.click(await desktop());
    await screen.findByTestId("voice-status");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    gatewayUp = true;
    FakeGatewayWs.last?.challenge();
    await act(async () => { await new Promise((r) => setTimeout(r, 300)); });
    expect(streams).toBe(0);
  });
});
