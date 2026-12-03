/**
 * The Screenshot app's screen recorder (TASK-2995), with the browser's capture
 * and MediaRecorder faked and the recordings routes stubbed.
 *
 * The microphone contract, after src/lib/chat-voice-input.ts: with the switch
 * OFF getUserMedia is never called, getDisplayMedia is asked for no audio and
 * the recorder for no audio codec; ON, the microphone is asked for only after
 * the screen and recorded with it. Every track is stopped the moment the
 * recording ends — Stop, the browser's "Stop sharing", an upload error, a
 * limit, the page going away — and a stream that arrives after the recording
 * was given up is stopped as it arrives. The screen is asked for inside the
 * click, before anything is awaited.
 *
 * The desktop's overlay is the real one, so its indicator is under test too:
 * it shows the timer and Stop with the Screenshot window unmounted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";

vi.mock("@/components/screenshot/capture", () => ({
  captureScreen: vi.fn(() => new Promise(() => {})),
  currentCaptureScale: () => 1,
}));
vi.mock("@/components/ScreenshotEditor", () => ({ default: () => null }));
vi.mock("@/components/screenshot/display-capture", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/screenshot/display-capture")>()),
  displayCaptureSupported: () => false,
  prepareDisplayCapture: () => {},
}));
vi.mock("@/lib/i18n", async () => {
  const { screenshotEn } = await import("@/lib/screenshot-translations");
  return {
    useT: () => ({
      t: (key: string, params?: Record<string, string | number>) => {
        let text = screenshotEn[key] ?? key;
        for (const [name, value] of Object.entries(params ?? {})) text = text.replaceAll(`{${name}}`, String(value));
        return text;
      },
      locale: "en",
    }),
  };
});

// ── The browser, faked ──────────────────────────────────────────────────────

class FakeTrack {
  readyState: "live" | "ended" = "live";
  stopped = false;
  private listeners = new Map<string, Array<() => void>>();
  constructor(public readonly kind: "video" | "audio") {}
  stop() {
    this.stopped = true;
    this.readyState = "ended";
  }
  addEventListener(type: string, listener: () => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  removeEventListener() {}
  /** The browser's own "Stop sharing": the track ends without anyone calling stop(). */
  endByBrowser() {
    this.readyState = "ended";
    for (const listener of this.listeners.get("ended") ?? []) listener();
  }
}

class FakeStream {
  constructor(public readonly tracks: FakeTrack[]) {}
  getTracks() {
    return this.tracks;
  }
  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }
  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
}

const WEBM_HEAD = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3]);

class FakeRecorder {
  static instances: FakeRecorder[] = [];
  static isTypeSupported = (type: string) => !type.includes("mp4a");
  state: "inactive" | "recording" = "inactive";
  timeslice: number | undefined;
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(
    public readonly stream: FakeStream,
    public readonly options: MediaRecorderOptions,
  ) {
    FakeRecorder.instances.push(this);
  }
  start(timeslice?: number) {
    this.state = "recording";
    this.timeslice = timeslice;
  }
  /** One timeslice's worth, as the recorder hands it over. */
  emit(bytes: Uint8Array = WEBM_HEAD) {
    this.ondataavailable?.({ data: new Blob([bytes as BlobPart]) });
  }
  stop() {
    if (this.state === "inactive") return;
    this.state = "inactive";
    // The last piece, then `stop`, in a later task — as the browser does it.
    setTimeout(() => {
      this.ondataavailable?.({ data: new Blob([new Uint8Array([9, 9])]) });
      this.onstop?.();
    }, 0);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function domError(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

/** Every capture call and request, in order. */
let log: string[];
let display: ReturnType<typeof deferred<FakeStream>>;
let mic: ReturnType<typeof deferred<FakeStream>>;
let videoTrack: FakeTrack;
let micTrack: FakeTrack;
let getDisplayMedia: ReturnType<typeof vi.fn>;
let getUserMedia: ReturnType<typeof vi.fn>;

/** `secure: false` is plain http from another computer: the browser removes the capture API. */
function installCapture({ secure = true }: { secure?: boolean } = {}) {
  display = deferred<FakeStream>();
  mic = deferred<FakeStream>();
  videoTrack = new FakeTrack("video");
  micTrack = new FakeTrack("audio");
  getDisplayMedia = vi.fn((options: unknown) => {
    log.push(`getDisplayMedia ${JSON.stringify(options)}`);
    return display.promise;
  });
  getUserMedia = vi.fn((options: unknown) => {
    log.push(`getUserMedia ${JSON.stringify(options)}`);
    return mic.promise;
  });
  Object.defineProperty(window, "isSecureContext", { value: secure, configurable: true });
  Object.defineProperty(navigator, "mediaDevices", { value: secure ? { getDisplayMedia, getUserMedia } : undefined, configurable: true });
  FakeRecorder.instances = [];
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("MediaStream", FakeStream);
}

// ── The routes, stubbed ─────────────────────────────────────────────────────

const UPLOAD_ID = "0123456789abcdef0123456789abcdef";
const SAVED = "Recording_2026-12-02_10-00-00.webm";

let pieceAnswer: { status: number; code?: string };
/** The box never answers a piece (a stalled connection). */
let piecesHang: boolean;
/** The box TAKES each piece (once, as its retry check does) but its answers never arrive. */
let piecesTakenUnanswered: boolean;
let takenSeqs: Set<number>;
/** What the box took: it saves a file at the finish only when this is more than nothing. */
let acceptedBytes: number;
let finishAnswer: "answer" | "hang" | "unreadable" | "gone" | "dropped";
let startGate: Promise<void> | null;
let listGate: Promise<void> | null;
let listFails: boolean;
let listReads: number;
let pieces: Array<{ seq: number; size: number }>;
let finishes: Array<{ id: string; keepalive: boolean }>;
let starts: Array<Record<string, unknown>>;
let deletes: string[];
let recordings: Array<{ name: string; size: number; modified: number }>;
let settings: Map<string, unknown>;

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(String(input), "http://box");
  const method = (init?.method ?? "GET").toUpperCase();
  log.push(`${method} ${url.pathname}`);
  if (url.pathname === "/setup-api/preferences") {
    if (method === "POST") {
      for (const [name, value] of Object.entries(JSON.parse(String(init?.body)) as Record<string, unknown>)) settings.set(name, value);
      return json({ ok: true });
    }
    const names = url.searchParams.get("keys")?.split(",") ?? [];
    return json(Object.fromEntries(names.filter((n) => settings.has(n)).map((n) => [n, settings.get(n)])));
  }
  if (url.pathname === "/setup-api/screenshots") return json({ files: [] });
  if (url.pathname === "/setup-api/screenshots/recordings") {
    if (method === "POST") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      starts.push(body);
      if (startGate) await startGate;
      return json({ ok: true, id: UPLOAD_ID, name: body.name }, 201);
    }
    if (method === "DELETE") {
      const name = url.searchParams.get("name") ?? "";
      deletes.push(name);
      recordings = recordings.filter((entry) => entry.name !== name);
      return json({ ok: true });
    }
    listReads += 1;
    // The list as it was when it was asked for, however late the answer.
    const files = [...recordings];
    if (listGate) await listGate;
    return listFails ? json({ error: "unavailable" }, 503) : json({ files });
  }
  if (url.pathname === "/setup-api/screenshots/recordings/upload") {
    const size = (init?.body as Blob).size;
    pieces.push({ seq: Number(url.searchParams.get("seq")), size });
    if (piecesHang) return new Promise<Response>(() => {});
    if (piecesTakenUnanswered) {
      const seq = Number(url.searchParams.get("seq"));
      if (!takenSeqs.has(seq)) acceptedBytes += size;
      takenSeqs.add(seq);
      return new Promise<Response>(() => {});
    }
    if (pieceAnswer.status !== 200) return json({ error: "refused", code: pieceAnswer.code }, pieceAnswer.status);
    acceptedBytes += size;
    return json({ ok: true });
  }
  if (url.pathname === "/setup-api/screenshots/recordings/finish") {
    finishes.push({ id: url.searchParams.get("id") ?? "", keepalive: init?.keepalive === true });
    if (finishAnswer === "hang") return new Promise<Response>(() => {});
    // The connection dropped: the box may have finished the file all the same.
    if (finishAnswer === "dropped") throw new TypeError("Failed to fetch");
    // The box's sweep filed the upload already: it no longer knows the id.
    if (finishAnswer === "gone") return json({ error: "That recording upload does not exist (any more).", code: "unknown_upload" }, 404);
    if (finishAnswer === "unreadable") {
      return { ok: true, status: 200, json: async () => Promise.reject(new SyntaxError("Unexpected end of JSON input")) } as unknown as Response;
    }
    // As the box does it: an upload that took nothing is removed, not saved.
    return acceptedBytes > 0 ? json({ ok: true, name: SAVED, finalized: true, size: acceptedBytes, modified: 1, received: acceptedBytes }) : json({ ok: true, empty: true });
  }
  return json({}, 404);
});

// ── Mounting ────────────────────────────────────────────────────────────────

/** The desktop's overlay and the app window, on modules fresh for each case (the recorder is module state). */
async function mount() {
  const [{ default: ScreenshotApp }, { default: ScreenshotOverlay }, recorder] = await Promise.all([
    import("@/components/ScreenshotApp"),
    import("@/components/ScreenshotOverlay"),
    import("@/lib/screenshot/recorder"),
  ]);
  const overlay = render(<ScreenshotOverlay />);
  const app = render(<ScreenshotApp />);
  await screen.findByTestId("screenshot-recordings-empty");
  return { app, overlay, recorder };
}

const recordButton = () => screen.getByTestId("screenshot-record");
const micSwitch = () => screen.getByRole("switch", { name: "Microphone" });
const lastRecorder = () => FakeRecorder.instances[FakeRecorder.instances.length - 1];

async function turnMicOn() {
  fireEvent.click(micSwitch());
  expect(micSwitch()).toHaveAttribute("aria-checked", "true");
}

/** Click Record and answer the prompts; resolves once the recorder runs. */
async function startRecording({ withMic }: { withMic: boolean }) {
  fireEvent.click(recordButton());
  await act(async () => display.resolve(new FakeStream([videoTrack])));
  if (withMic) {
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await act(async () => mic.resolve(new FakeStream([micTrack])));
  }
  await waitFor(() => expect(recordButton()).toHaveAttribute("data-phase", "recording"));
  return lastRecorder();
}

async function settled() {
  await waitFor(() => expect(recordButton()).toHaveAttribute("data-phase", "idle"));
}

beforeEach(() => {
  vi.resetModules();
  log = [];
  pieceAnswer = { status: 200 };
  piecesHang = false;
  piecesTakenUnanswered = false;
  takenSeqs = new Set();
  acceptedBytes = 0;
  finishAnswer = "answer";
  startGate = null;
  listGate = null;
  listFails = false;
  listReads = 0;
  pieces = [];
  finishes = [];
  starts = [];
  deletes = [];
  recordings = [];
  settings = new Map();
  fetchStub.mockClear();
  vi.stubGlobal("fetch", fetchStub);
  installCapture();
});

afterEach(() => {
  // A case's recorder (fresh modules each case) must not answer the next case's page events.
  window.dispatchEvent(new Event("pagehide"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Timers that run on their own and can also be jumped ahead: for the minutes a deadline is. */
function fakeTimers() {
  vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
}

const notice = () => screen.getByTestId("screenshot-record-notice");

describe("Microphone off (the default)", () => {
  it("asks for the screen INSIDE the click, with no audio, never opens the microphone, and records no audio track", async () => {
    await mount();
    expect(micSwitch()).toHaveAttribute("aria-checked", "false");

    fireEvent.click(recordButton());
    // Synchronously, before anything was awaited: the browser only asks while it sees the click.
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    expect(log.filter((line) => !line.startsWith("GET"))[0]).toMatch(/^getDisplayMedia/);
    const options = getDisplayMedia.mock.calls[0][0] as { audio: unknown; video: Record<string, unknown> };
    expect(options.audio).toBe(false);
    expect(options.video).toEqual({ width: { max: 1920 }, height: { max: 1080 }, frameRate: { ideal: 30, max: 30 } });
    expect(recordButton()).toHaveAttribute("data-phase", "starting");

    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(recordButton()).toHaveAttribute("data-phase", "recording"));
    const recorder = lastRecorder();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(recorder.stream.getTracks()).toEqual([videoTrack]);
    expect(recorder.options.mimeType).not.toMatch(/opus|mp4a/);
    expect(recorder.options).not.toHaveProperty("audioBitsPerSecond");
    expect(recorder.timeslice).toBeGreaterThan(0);
    expect(starts[0]).toMatchObject({ audio: "none" });
  });

  it("uploads the pieces in order while recording, and keeps the file at Stop", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    act(() => recorder.emit());
    act(() => recorder.emit(new Uint8Array([4, 5, 6])));
    await waitFor(() => expect(pieces.map((p) => p.seq)).toEqual([0, 1]));

    fireEvent.click(recordButton());
    // The share is let go of at once, before anything is saved.
    expect(videoTrack.stopped).toBe(true);
    await settled();
    expect(pieces.map((p) => p.seq)).toEqual([0, 1, 2]);
    expect(finishes).toEqual([{ id: UPLOAD_ID, keepalive: false }]);
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent(`Saved to the Recordings folder as ${SAVED}.`);
  });
});

describe("Microphone on", () => {
  it("is remembered, and the microphone is asked for only AFTER the screen, then recorded with it", async () => {
    await mount();
    await turnMicOn();
    await waitFor(() => expect(settings.get("ui_screenshot_settings")).toMatchObject({ microphone: true }));

    fireEvent.click(recordButton());
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
    expect((getDisplayMedia.mock.calls[0][0] as { audio: unknown }).audio).toBe(false);
    expect(getUserMedia).not.toHaveBeenCalled();
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalledWith({ audio: true }));
    await act(async () => mic.resolve(new FakeStream([micTrack])));
    await waitFor(() => expect(recordButton()).toHaveAttribute("data-phase", "recording"));

    const recorder = lastRecorder();
    expect(recorder.stream.getTracks()).toEqual([videoTrack, micTrack]);
    expect(recorder.options.mimeType).toMatch(/opus/);
    expect(starts[0]).toMatchObject({ audio: "opus" });
    expect(micSwitch()).toBeDisabled();
  });

  it("says clearly when the microphone is refused, and leaves no screen share open", async () => {
    await mount();
    await turnMicOn();
    fireEvent.click(recordButton());
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await act(async () => mic.reject(domError("NotAllowedError")));
    await settled();
    expect(videoTrack.stopped).toBe(true);
    expect(starts).toEqual([]);
    expect(FakeRecorder.instances).toEqual([]);
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent("The microphone was not allowed, so nothing was recorded.");
  });

  it("says so when there is no microphone", async () => {
    await mount();
    await turnMicOn();
    fireEvent.click(recordButton());
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await act(async () => mic.reject(domError("NotFoundError")));
    await settled();
    expect(videoTrack.stopped).toBe(true);
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent("No microphone was found, so nothing was recorded.");
  });

  it("a microphone that goes while the upload is opened — nothing is recorded without it", async () => {
    const gate = deferred<void>();
    startGate = gate.promise;
    await mount();
    await turnMicOn();
    fireEvent.click(recordButton());
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await act(async () => mic.resolve(new FakeStream([micTrack])));
    await waitFor(() => expect(starts).toHaveLength(1));
    act(() => micTrack.endByBrowser());
    await act(async () => gate.resolve());
    await settled();
    expect(FakeRecorder.instances).toEqual([]);
    expect(videoTrack.stopped).toBe(true);
    // The upload opened for it is removed.
    expect(finishes).toEqual([{ id: UPLOAD_ID, keepalive: false }]);
    expect(notice()).toHaveTextContent("No microphone was found, so nothing was recorded.");
  });

  it("an upload start the box never answers — the screen and the microphone are let go of", async () => {
    fakeTimers();
    startGate = new Promise<void>(() => {});
    await mount();
    await turnMicOn();
    fireEvent.click(recordButton());
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    await act(async () => mic.resolve(new FakeStream([micTrack])));
    await waitFor(() => expect(starts).toHaveLength(1));
    expect(videoTrack.stopped).toBe(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000 + 1_000);
    });
    await settled();
    expect(FakeRecorder.instances).toEqual([]);
    expect(videoTrack.stopped).toBe(true);
    expect(micTrack.stopped).toBe(true);
    expect(notice()).toHaveTextContent("The ClawBox could not start the recording.");
  });
});

describe("every track is released on every way out", () => {
  it("Stop", async () => {
    await mount();
    await turnMicOn();
    const recorder = await startRecording({ withMic: true });
    fireEvent.click(recordButton());
    expect(videoTrack.stopped).toBe(true);
    expect(micTrack.stopped).toBe(true);
    expect(recorder.state).toBe("inactive");
    await settled();
    expect(finishes).toHaveLength(1);
  });

  it("the browser's own Stop sharing — and what was recorded is kept", async () => {
    await mount();
    await turnMicOn();
    const recorder = await startRecording({ withMic: true });
    act(() => recorder.emit());
    act(() => videoTrack.endByBrowser());
    expect(micTrack.stopped).toBe(true);
    expect(recorder.state).toBe("inactive");
    await settled();
    expect(finishes).toHaveLength(1);
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent(`Saved to the Recordings folder as ${SAVED}.`);
  });

  it("an upload error — the recording stops and keeps what arrived", async () => {
    await mount();
    await turnMicOn();
    const recorder = await startRecording({ withMic: true });
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    pieceAnswer = { status: 409, code: "out_of_sequence" };
    act(() => recorder.emit(new Uint8Array([4, 5, 6])));
    await waitFor(() => expect(micTrack.stopped).toBe(true));
    expect(videoTrack.stopped).toBe(true);
    await settled();
    // Piece 1 refused, and nothing after it sent; the box saves piece 0.
    expect(pieces.map((p) => p.seq)).toEqual([0, 1]);
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent(
      `The recording could not be sent to the ClawBox, so it stopped. Saved to the Recordings folder as ${SAVED}.`,
    );
  });

  it("an upload error on the first piece — nothing reached the box, and no file is claimed", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    pieceAnswer = { status: 409, code: "out_of_sequence" };
    act(() => recorder.emit());
    await waitFor(() => expect(videoTrack.stopped).toBe(true));
    await settled();
    expect(pieces.map((p) => p.seq)).toEqual([0]);
    expect(acceptedBytes).toBe(0);
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent("The recording could not be sent to the ClawBox, so it stopped. The recording could not be saved.");
    expect(notice()).not.toHaveTextContent("Saved to the Recordings folder");
    expect(notice()).not.toHaveTextContent("Nothing was recorded.");
  });

  it("an upload that fails after Stop — what arrived is saved, and the notice says the file ends early", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    pieceAnswer = { status: 409, code: "out_of_sequence" };
    // Piece 1 is on its way when Stop is pressed, and refused after it.
    recorder.emit(new Uint8Array([4, 5, 6]));
    fireEvent.click(recordButton());
    await settled();
    expect(pieces.map((p) => p.seq)).toEqual([0, 1]);
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent(
      `Saved to the Recordings folder as ${SAVED}. Part of the recording could not be sent to the ClawBox, so the file ends early.`,
    );
    expect(notice()).not.toHaveTextContent("so it stopped");
  });

  it("a piece the box never answers — Stop still comes back to idle, with what arrived saved", async () => {
    fakeTimers();
    await mount();
    const recorder = await startRecording({ withMic: false });
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    piecesHang = true;
    act(() => recorder.emit(new Uint8Array([4, 5, 6])));
    fireEvent.click(recordButton());
    expect(recordButton()).toHaveAttribute("data-phase", "saving");
    // Three tries of a minute each, and the waits between them.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000 + 5_000);
    });
    await settled();
    expect(pieces.map((p) => p.seq)).toEqual([0, 1, 1, 1]);
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent(
      `Saved to the Recordings folder as ${SAVED}. Part of the recording could not be sent to the ClawBox, so the file ends early.`,
    );
  });

  it("a last piece the box took but whose answers were all lost — saved whole, not said to end early", async () => {
    fakeTimers();
    await mount();
    const recorder = await startRecording({ withMic: false });
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    piecesTakenUnanswered = true;
    // Stop: the recorder's last piece is taken by the box, every answer to it lost.
    fireEvent.click(recordButton());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3 * 60_000 + 5_000);
    });
    await settled();
    expect(pieces.map((p) => p.seq)).toEqual([0, 1, 1, 1]);
    expect(acceptedBytes).toBe(WEBM_HEAD.byteLength + 2);
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent(`Saved to the Recordings folder as ${SAVED}.`);
    expect(notice()).not.toHaveTextContent("ends early");
  });

  it("a finish the box never answers — back to idle, saying the save could not be confirmed", async () => {
    fakeTimers();
    await mount();
    const recorder = await startRecording({ withMic: false });
    finishAnswer = "hang";
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    fireEvent.click(recordButton());
    await waitFor(() => expect(finishes).toHaveLength(1));
    expect(recordButton()).toHaveAttribute("data-phase", "saving");
    // The box's own ceiling for finishing a few bytes (a minute), and a minute more.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
    });
    await settled();
    expect(notice()).toHaveTextContent("The ClawBox did not confirm that the recording was saved. Look for it in the Recordings folder.");
  });

  it("a finish whose connection dropped is unconfirmed, not failed", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    finishAnswer = "dropped";
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    fireEvent.click(recordButton());
    await settled();
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent("The ClawBox did not confirm that the recording was saved. Look for it in the Recordings folder.");
    expect(notice()).not.toHaveTextContent("The recording could not be saved.");
  });

  it("a finish for an upload the box no longer knows (its sweep filed it) is unconfirmed, not failed", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    finishAnswer = "gone";
    act(() => recorder.emit());
    fireEvent.click(recordButton());
    await settled();
    expect(notice()).toHaveTextContent("The ClawBox did not confirm that the recording was saved. Look for it in the Recordings folder.");
    expect(notice()).not.toHaveTextContent("The recording could not be saved.");
  });

  it("an upload that falls behind and then fails — one sentence about it, not two", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    pieceAnswer = { status: 409, code: "out_of_sequence" };
    // More than the 64 MiB that may wait unsent: the recording ends there, and the next piece is refused.
    act(() => recorder.emit(new Uint8Array(65 * 1024 * 1024)));
    await settled();
    expect(notice()).toHaveTextContent(`The recording could not be sent to the ClawBox, so it stopped. Saved to the Recordings folder as ${SAVED}.`);
    expect(notice()).not.toHaveTextContent("Part of the recording");
  });

  it("a finish whose answer cannot be read is not 'nothing was recorded'", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    finishAnswer = "unreadable";
    act(() => recorder.emit());
    fireEvent.click(recordButton());
    await settled();
    expect(finishes).toHaveLength(1);
    expect(notice()).toHaveTextContent("The ClawBox did not confirm that the recording was saved. Look for it in the Recordings folder.");
    expect(notice()).not.toHaveTextContent("Nothing was recorded.");
  });

  it("the page going away while a piece waits to be tried again — nothing more is sent", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    pieceAnswer = { status: 503 };
    act(() => recorder.emit());
    await waitFor(() => expect(pieces).toHaveLength(1));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    // The retry's wait (a second) passes.
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(pieces).toHaveLength(1);
  });

  it("a limit the box enforces (length) — stopped, said, kept", async () => {
    await mount();
    await turnMicOn();
    const recorder = await startRecording({ withMic: true });
    pieceAnswer = { status: 413, code: "too_long" };
    act(() => recorder.emit());
    await waitFor(() => expect(micTrack.stopped).toBe(true));
    await settled();
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent("The recording reached its 60-minute limit and stopped.");
  });

  it("a full disk — stopped, said, kept", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    pieceAnswer = { status: 507, code: "disk_full" };
    act(() => recorder.emit());
    await waitFor(() => expect(videoTrack.stopped).toBe(true));
    await settled();
    expect(finishes).toHaveLength(1);
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent("The ClawBox is running out of disk space, so the recording stopped.");
  });

  it("a full disk after the first piece — what arrived is saved, said once, without 'ends early'", async () => {
    await mount();
    const recorder = await startRecording({ withMic: false });
    act(() => recorder.emit());
    await waitFor(() => expect(acceptedBytes).toBe(WEBM_HEAD.byteLength));
    pieceAnswer = { status: 507, code: "disk_full" };
    act(() => recorder.emit(new Uint8Array([4, 5, 6])));
    await settled();
    expect(notice()).toHaveTextContent(
      `The ClawBox is running out of disk space, so the recording stopped. Saved to the Recordings folder as ${SAVED}.`,
    );
    expect(notice()).not.toHaveTextContent("ends early");
  });

  it("the recorder's own length limit", async () => {
    let now = 1_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    await mount();
    await turnMicOn();
    const recorder = await startRecording({ withMic: true });
    now += 60 * 60 * 1000;
    // The limit is checked once a second.
    await waitFor(() => expect(micTrack.stopped).toBe(true), { timeout: 3000 });
    expect(videoTrack.stopped).toBe(true);
    expect(recorder.state).toBe("inactive");
    await settled();
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent("The recording reached its 60-minute limit and stopped.");
  });

  it("the page going away — every track stopped, the box told with a keepalive finish", async () => {
    await mount();
    await turnMicOn();
    const recorder = await startRecording({ withMic: true });
    act(() => recorder.emit());
    await waitFor(() => expect(pieces).toHaveLength(1));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(videoTrack.stopped).toBe(true);
    expect(micTrack.stopped).toBe(true);
    expect(recorder.state).toBe("inactive");
    expect(finishes).toEqual([{ id: UPLOAD_ID, keepalive: true }]);
    await settled();
    // Nothing more is sent for it: the page is gone.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(pieces).toHaveLength(1);
    expect(finishes).toHaveLength(1);
  });

  it("a screen that arrives after the recording was called off is stopped as it arrives", async () => {
    await mount();
    await turnMicOn();
    fireEvent.click(recordButton());
    expect(recordButton()).toHaveTextContent("Cancel");
    fireEvent.click(recordButton());
    await settled();
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    expect(videoTrack.stopped).toBe(true);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(starts).toEqual([]);
  });

  it("a microphone that arrives after the page went away is stopped as it arrives", async () => {
    await mount();
    await turnMicOn();
    fireEvent.click(recordButton());
    await act(async () => display.resolve(new FakeStream([videoTrack])));
    await waitFor(() => expect(getUserMedia).toHaveBeenCalled());
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(videoTrack.stopped).toBe(true);
    await act(async () => mic.resolve(new FakeStream([micTrack])));
    expect(micTrack.stopped).toBe(true);
    expect(starts).toEqual([]);
    expect(FakeRecorder.instances).toEqual([]);
  });
});

describe("no screen capture here", () => {
  it("over plain http from another computer, Record stays and says why and what to do", async () => {
    installCapture({ secure: false });
    await mount();
    expect(recordButton()).toBeVisible();
    const note = screen.getByTestId("screenshot-record-unavailable");
    expect(note).toHaveTextContent("Screen recording needs a secure (HTTPS) connection, which this address doesn't have.");
    expect(note).toHaveTextContent("Remote Access tunnel");
    expect(recordButton()).toHaveAttribute("aria-describedby", note.id);
    fireEvent.click(recordButton());
    expect(getDisplayMedia).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(recordButton()).toHaveAttribute("data-phase", "idle");
    // Said once, by the note, not again as a notice.
    expect(screen.queryByTestId("screenshot-record-notice")).toBeNull();
  });

  it("a cancelled share prompt is said as such, and nothing is held", async () => {
    await mount();
    fireEvent.click(recordButton());
    await act(async () => display.reject(domError("NotAllowedError")));
    await settled();
    expect(screen.getByTestId("screenshot-record-notice")).toHaveTextContent("The screen recording was cancelled.");
    expect(starts).toEqual([]);
  });
});

describe("the indicator", () => {
  it("shows the timer and Stop with the Screenshot window closed, and Stop there ends the recording", async () => {
    const { app } = await mount();
    await startRecording({ withMic: false });
    // The window is closed; the recording goes on, and the desktop shows it.
    app.unmount();
    const indicator = screen.getByTestId("recording-indicator");
    expect(within(indicator).getByRole("timer")).toHaveTextContent(/^\d+:\d\d$/);
    const toasts: string[] = [];
    window.addEventListener("clawbox:toast", (event) => toasts.push((event as CustomEvent<{ message: string }>).detail.message));

    fireEvent.click(within(indicator).getByTestId("recording-indicator-stop"));
    expect(videoTrack.stopped).toBe(true);
    expect(screen.getByTestId("recording-indicator")).toHaveTextContent("Saving the recording…");
    await waitFor(() => expect(screen.queryByTestId("recording-indicator")).toBeNull());
    expect(finishes).toHaveLength(1);
    expect(toasts).toEqual([`Saved to the Recordings folder as ${SAVED}.`]);
  });

  it("is not there while nothing records", async () => {
    await mount();
    expect(screen.queryByTestId("recording-indicator")).toBeNull();
  });

  it("stays, with its Stop, while a screenshot's region is being selected", async () => {
    const { app } = await mount();
    await startRecording({ withMic: false });
    app.unmount();
    const { quickCaptureRequest, requestCapture } = await import("@/lib/screenshot/session");
    act(() => requestCapture(quickCaptureRequest("region")));
    await screen.findByTestId("screenshot-region-overlay");
    const indicator = screen.getByTestId("recording-indicator");
    fireEvent.click(within(indicator).getByTestId("recording-indicator-stop"));
    expect(videoTrack.stopped).toBe(true);
    // The selection is still the owner's to finish or cancel.
    expect(screen.getByTestId("screenshot-region-overlay")).toBeInTheDocument();
    await waitFor(() => expect(finishes).toHaveLength(1));
  });
});

describe("recent recordings", () => {
  it("plays one through the range-serving route, downloads and deletes it", async () => {
    recordings = [{ name: SAVED, size: 2048, modified: 1_700_000_000_000 }];
    const [{ default: ScreenshotApp }] = await Promise.all([import("@/components/ScreenshotApp")]);
    render(<ScreenshotApp />);
    const list = await screen.findByTestId("screenshot-recordings");
    fireEvent.click(within(list).getByRole("button", { name: `Play ${SAVED}` }));
    const video = screen.getByTestId("screenshot-recording-player").querySelector("video")!;
    expect(video.getAttribute("src")).toBe(`/setup-api/screenshots/recordings/file?name=${SAVED}&v=1700000000000`);
    expect(video).toHaveAttribute("controls");
    expect(within(list).getByRole("link", { name: `Download ${SAVED}` })).toHaveAttribute(
      "href",
      `/setup-api/screenshots/recordings/file?name=${SAVED}&download=1`,
    );
    fireEvent.click(within(list).getByRole("button", { name: `Delete ${SAVED}` }));
    fireEvent.click(screen.getByTestId("screenshot-recording-delete-confirm"));
    await waitFor(() => expect(deletes).toEqual([SAVED]));
    await waitFor(() => expect(screen.queryByTestId("screenshot-recording-player")).toBeNull());
  });

  const refresh = () => within(screen.getByTestId("screenshot-recordings-section")).getByRole("button", { name: "Refresh" });

  it("a read that was under way when a recording was deleted does not bring it back", async () => {
    recordings = [{ name: SAVED, size: 2048, modified: 1_700_000_000_000 }];
    const [{ default: ScreenshotApp }] = await Promise.all([import("@/components/ScreenshotApp")]);
    render(<ScreenshotApp />);
    const list = await screen.findByTestId("screenshot-recordings");
    const gate = deferred<void>();
    listGate = gate.promise;
    fireEvent.click(refresh());
    await waitFor(() => expect(listReads).toBe(2));
    fireEvent.click(within(list).getByRole("button", { name: `Delete ${SAVED}` }));
    fireEvent.click(screen.getByTestId("screenshot-recording-delete-confirm"));
    await screen.findByTestId("screenshot-recordings-empty");
    // The read answers now, with the list as it was before the delete.
    await act(async () => gate.resolve());
    expect(screen.queryByTestId("screenshot-recordings")).toBeNull();
    expect(screen.getByTestId("screenshot-recordings-empty")).toBeInTheDocument();
  });

  it("a refresh that fails says so above the rows it keeps, until one succeeds", async () => {
    recordings = [{ name: SAVED, size: 2048, modified: 1_700_000_000_000 }];
    const [{ default: ScreenshotApp }] = await Promise.all([import("@/components/ScreenshotApp")]);
    render(<ScreenshotApp />);
    await screen.findByTestId("screenshot-recordings");
    listFails = true;
    fireEvent.click(refresh());
    expect(await screen.findByTestId("screenshot-recordings-error")).toHaveTextContent("The recordings could not be loaded.");
    expect(screen.getByTestId("screenshot-recordings")).toBeInTheDocument();
    listFails = false;
    fireEvent.click(refresh());
    await waitFor(() => expect(screen.queryByTestId("screenshot-recordings-error")).toBeNull());
    expect(screen.getByTestId("screenshot-recordings")).toBeInTheDocument();
  });
});
