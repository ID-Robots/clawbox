// The screen recorder (TASK-2995): the browser's screen capture
// (getDisplayMedia) recorded by MediaRecorder and uploaded to the box in
// pieces WHILE it records.
//
// Its state lives HERE, at module level, and not in a window — the way
// session.ts keeps a finished screenshot — so a recording goes on with the
// Screenshot window closed or hidden, and the desktop's indicator (mounted
// with ScreenshotOverlay) shows its timer and stops it from anywhere.
//
// The microphone is held to chat-voice-input.ts's standard. It is asked for
// only when a recording with the switch on starts, AFTER the screen (the
// screen's prompt needs the click's user activation, which an await before it
// would lose). Every track — the share and the microphone — is stopped the
// moment the recording ends, fails or the page goes away, and a stream that
// arrives after the recording was given up is stopped as it arrives. With the
// switch off getUserMedia is never called and no audio codec is named, so the
// file has no audio track.
//
// Whatever way a recording ends — Stop, the browser's own "Stop sharing", a
// limit, an upload or recorder error — what was recorded is kept: the pieces
// already queued are sent and the box is asked to finish the file. When the
// page goes away the box is told with a keepalive request (the last few
// seconds the recorder still held are lost with the page), and an upload no
// finish ever reached is finalised by the box's own sweep.

import { classifyCaptureAvailability, classifyCaptureError, type CaptureAvailability } from "@/lib/chat-voice-input";
import { withDeadline } from "./fetch-deadline";
import { displayVideoConstraints, pickRecordingFormat, recorderOptions, type RecordingFormat } from "./recording-codec";
import {
  MAX_RECORDING_MS,
  MAX_RECORDING_PIECE_BYTES,
  RECORDINGS_API,
  RECORDING_SIZE_STOP_BYTES,
  RECORDING_TIMESLICE_MS,
  recordingFileName,
  recordingRemuxTimeoutMs,
} from "./recording-files";

export type RecorderPhase = "idle" | "starting" | "recording" | "saving";

/** Why a recording never started. Nothing was recorded and nothing is held. */
export type RecorderProblem = "insecure" | "unsupported" | "cancelled" | "micDenied" | "micMissing" | "startFailed" | "diskFull";

/** How a recording that did start came to an end. */
export type RecordingEnd = "stopped" | "limitLength" | "limitSize" | "diskFull" | "uploadFailed" | "recorderFailed";

export type RecorderNotice =
  | { id: number; kind: "problem"; problem: RecorderProblem }
  | {
      id: number;
      kind: "ended";
      end: RecordingEnd;
      /** The file it became; null when nothing was recorded or it could not be saved. */
      saved: { name: string; finalized: boolean } | null;
      saveFailed: boolean;
      /** Pieces recorded after it ended (Stop, a limit) never reached the box: the file ends early. */
      partial: boolean;
      /** The box did not answer the finish in time, or not readably: it may or may not have the file. */
      unconfirmed: boolean;
    };

export interface RecorderSnapshot {
  phase: RecorderPhase;
  /** `performance.now()` when the recorder started; null while not recording. */
  startedAt: number | null;
  /** Whether this recording carries the microphone. */
  microphone: boolean;
  /** What the owner should be told about the last recording, until dismissed. */
  notice: RecorderNotice | null;
}

export const IDLE_RECORDER: RecorderSnapshot = Object.freeze({ phase: "idle", startedAt: null, microphone: false, notice: null });

/** Pieces not yet sent may hold this much memory; past it the upload cannot keep up and the recording stops. */
const MAX_QUEUED_BYTES = 64 * 1024 * 1024;
const PIECE_ATTEMPTS = 3;
/**
 * One piece's request and its answer. A piece is at most 8 MiB, which needs
 * ~140 kB/s to arrive in time; a link that slow could not keep up with the
 * recording anyway. A piece past it is tried again: the box answers a repeat
 * of the piece it last took as a duplicate, never appending it twice.
 */
const PIECE_DEADLINE_MS = 60_000;
/** The finish waits as long as the box may take to finalise (recordingRemuxTimeoutMs) and this much more. */
const FINISH_SLACK_MS = 60_000;
/**
 * Opening the upload, a few hundred bytes each way. The screen (and the
 * microphone) are already held while it is asked: a stalled request lets them
 * go after this, as a refused one does.
 */
const START_DEADLINE_MS = 30_000;
/** A recorder that never says it stopped (it had already failed) is taken as stopped after this. */
const STOP_GRACE_MS = 5_000;
const UPLOAD_URL = `${RECORDINGS_API}/upload`;
const FINISH_URL = `${RECORDINGS_API}/finish`;

interface Session {
  microphone: boolean;
  format: RecordingFormat;
  display: MediaStream | null;
  mic: MediaStream | null;
  recorder: MediaRecorder | null;
  uploadId: string | null;
  seq: number;
  queue: Blob[];
  queuedBytes: number;
  recordedBytes: number;
  pumping: boolean;
  drainWaiters: Array<() => void>;
  failed: boolean;
  end: RecordingEnd | null;
  /** An upload failed after the recording had ended for another reason. */
  partial: boolean;
  concluded: boolean;
  /** Given up: by Cancel during the prompts, or the page going away. Nothing more is done for it. */
  abandoned: boolean;
  limitTimer: ReturnType<typeof setInterval> | null;
  stopTimer: ReturnType<typeof setTimeout> | null;
}

let snapshot: RecorderSnapshot = IDLE_RECORDER;
let session: Session | null = null;
let noticeSeq = 0;
let pageHideInstalled = false;
const listeners = new Set<() => void>();

function update(patch: Partial<RecorderSnapshot>): void {
  snapshot = { ...snapshot, ...patch };
  for (const listener of Array.from(listeners)) listener();
}

export function subscribeRecorder(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function recorderSnapshot(): RecorderSnapshot {
  return snapshot;
}

/**
 * Whether this page can record its screen, and if not why not — the voice
 * input's rule (`classifyCaptureAvailability`): over plain http from another
 * computer the page is no secure context and the browser removes the capture
 * API, which is the ADDRESS's doing (`insecure`), not the browser's.
 */
export function readRecordingAvailability(): CaptureAvailability {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  return classifyCaptureAvailability({
    secureContext: window.isSecureContext === true,
    hasMediaDevices: typeof navigator.mediaDevices?.getDisplayMedia === "function",
    hasMediaRecorder: typeof MediaRecorder !== "undefined",
  });
}

export function dismissRecorderNotice(id: number): void {
  if (snapshot.notice?.id === id) update({ notice: null });
}

function tell(notice: Omit<Extract<RecorderNotice, { kind: "problem" }>, "id"> | Omit<Extract<RecorderNotice, { kind: "ended" }>, "id">): void {
  noticeSeq += 1;
  update({ phase: "idle", startedAt: null, notice: { ...notice, id: noticeSeq } as RecorderNotice });
}

function stopTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      /* already stopped */
    }
  }
}

function releaseTracks(s: Session): void {
  stopTracks(s.display);
  stopTracks(s.mic);
}

function live(s: Session): boolean {
  return session === s && !s.abandoned;
}

function clearTimers(s: Session): void {
  if (s.limitTimer) clearInterval(s.limitTimer);
  if (s.stopTimer) clearTimeout(s.stopTimer);
  s.limitTimer = null;
  s.stopTimer = null;
}

function detach(recorder: MediaRecorder | null): void {
  if (!recorder) return;
  recorder.ondataavailable = null;
  recorder.onstop = null;
  recorder.onerror = null;
}

function sendFinish(id: string, keepalive: boolean): Promise<Response | undefined> {
  return fetch(`${FINISH_URL}?id=${encodeURIComponent(id)}`, { method: "POST", keepalive }).catch(() => undefined);
}

class DeadlinePassed extends Error {
  constructor() {
    super("deadline passed");
  }
}

/**
 * `work` — a request and the reading of its answer — given `ms`. Past it the
 * request is aborted and this rejects with DeadlinePassed, whether or not the
 * request heeds the abort: a stalled connection never holds a recording in
 * "Saving…".
 */
function requestWithin<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  return withDeadline(work(controller.signal), ms, () => {
    controller.abort();
    return new DeadlinePassed();
  });
}

/** Lets go of a recording that is not recording yet: every track stopped, an opened upload removed, no notice. */
function giveUp(s: Session, keepalive = false): void {
  if (session !== s) return;
  s.abandoned = true;
  session = null;
  clearTimers(s);
  releaseTracks(s);
  if (s.uploadId) void sendFinish(s.uploadId, keepalive);
  update({ phase: "idle", startedAt: null });
}

function failStart(s: Session, problem: RecorderProblem): void {
  releaseTracks(s);
  if (s.uploadId) void sendFinish(s.uploadId, false);
  if (session === s) session = null;
  s.abandoned = true;
  tell({ kind: "problem", problem });
}

/** The page is going away: everything is let go of, and the box is told to keep what it has. */
function onPageHide(): void {
  const s = session;
  if (!s) return;
  if (!s.recorder) {
    giveUp(s, true);
    return;
  }
  s.abandoned = true;
  session = null;
  clearTimers(s);
  detach(s.recorder);
  try {
    if (s.recorder.state !== "inactive") s.recorder.stop();
  } catch {
    /* already stopping */
  }
  releaseTracks(s);
  s.queue = [];
  if (s.uploadId) void sendFinish(s.uploadId, true);
  update({ phase: "idle", startedAt: null });
}

function installPageHide(): void {
  if (pageHideInstalled || typeof window === "undefined") return;
  pageHideInstalled = true;
  window.addEventListener("pagehide", onPageHide);
}

/**
 * Starts a recording. Call it straight from the click: the screen is asked for
 * before anything else, so the browser still sees the click's user
 * activation. A problem (no secure context, no recorder, a refused
 * microphone…) ends in `notice`.
 */
export function startScreenRecording(options: { microphone: boolean }): void {
  if (snapshot.phase !== "idle") return;
  const availability = readRecordingAvailability();
  if (availability !== "ok") {
    tell({ kind: "problem", problem: availability });
    return;
  }
  const format = pickRecordingFormat(options.microphone);
  if (!format) {
    tell({ kind: "problem", problem: "unsupported" });
    return;
  }
  installPageHide();
  let displayAsk: Promise<MediaStream>;
  try {
    // FIRST, synchronously, inside the click. Never `audio: true`: the sound
    // is the microphone's or nothing (no tab or system audio).
    displayAsk = navigator.mediaDevices.getDisplayMedia({
      video: displayVideoConstraints(format.candidate),
      audio: false,
      selfBrowserSurface: "include",
      surfaceSwitching: "exclude",
      systemAudio: "exclude",
      monitorTypeSurfaces: "include",
    } as DisplayMediaStreamOptions);
  } catch {
    tell({ kind: "problem", problem: "unsupported" });
    return;
  }
  const s: Session = {
    microphone: options.microphone,
    format,
    display: null,
    mic: null,
    recorder: null,
    uploadId: null,
    seq: 0,
    queue: [],
    queuedBytes: 0,
    recordedBytes: 0,
    pumping: false,
    drainWaiters: [],
    failed: false,
    end: null,
    partial: false,
    concluded: false,
    abandoned: false,
    limitTimer: null,
    stopTimer: null,
  };
  session = s;
  update({ phase: "starting", startedAt: null, microphone: options.microphone, notice: null });
  void begin(s, displayAsk);
}

/** Stops the recording under way (what was recorded is kept), or calls off one still being started. */
export function stopScreenRecording(): void {
  const s = session;
  if (!s) return;
  if (!s.recorder) giveUp(s);
  else endRecording(s, "stopped");
}

class UploadRefused extends Error {
  constructor(public readonly code: string | null) {
    super(code ?? "refused");
  }
}

async function openUpload(s: Session): Promise<string> {
  const { response, body } = await requestWithin(START_DEADLINE_MS, async (signal) => {
    const response = await fetch(RECORDINGS_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: recordingFileName(new Date(), s.format.candidate.container),
        container: s.format.candidate.container,
        audio: s.format.audio,
      }),
      signal,
    });
    return { response, body: (await response.json().catch(() => null)) as { id?: unknown; code?: unknown } | null };
  });
  if (!response.ok || typeof body?.id !== "string") throw new UploadRefused(typeof body?.code === "string" ? body.code : null);
  return body.id;
}

async function begin(s: Session, displayAsk: Promise<MediaStream>): Promise<void> {
  let display: MediaStream;
  try {
    display = await displayAsk;
  } catch (err) {
    if (!live(s)) return;
    const name = err instanceof Error ? err.name : "";
    failStart(s, name === "NotAllowedError" || name === "AbortError" ? "cancelled" : "unsupported");
    return;
  }
  // Called off while the browser's prompt was open: the share it brought is ended as it arrives.
  if (!live(s)) {
    stopTracks(display);
    return;
  }
  s.display = display;
  const video = display.getVideoTracks()[0];
  if (!video || video.readyState === "ended") {
    failStart(s, "cancelled");
    return;
  }
  // The browser's own "Stop sharing" ends the recording like Stop does.
  video.addEventListener("ended", () => endRecording(s, "stopped"));

  if (s.microphone) {
    let mic: MediaStream;
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      if (!live(s)) return;
      // No screen share is left open behind a refused microphone.
      failStart(s, classifyCaptureError(err) === "permission" ? "micDenied" : "micMissing");
      return;
    }
    if (!live(s)) {
      stopTracks(mic);
      return;
    }
    s.mic = mic;
    if (mic.getAudioTracks().length === 0) {
      failStart(s, "micMissing");
      return;
    }
  }

  let uploadId: string;
  try {
    uploadId = await openUpload(s);
  } catch (err) {
    if (!live(s)) return;
    failStart(s, err instanceof UploadRefused && err.code === "disk_full" ? "diskFull" : "startFailed");
    return;
  }
  if (!live(s)) {
    void sendFinish(uploadId, false);
    return;
  }
  s.uploadId = uploadId;
  // The microphone may have gone (unplugged, its permission revoked) while the
  // upload was opened; the screen alone would still record, without the sound
  // the owner switched on.
  if (s.mic && !s.mic.getAudioTracks().some((track) => track.readyState === "live")) {
    failStart(s, "micMissing");
    return;
  }

  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(new MediaStream([video, ...(s.mic?.getAudioTracks() ?? [])]), recorderOptions(s.format));
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) enqueue(s, event.data);
    };
    recorder.onstop = () => {
      void conclude(s);
    };
    recorder.onerror = () => endRecording(s, "recorderFailed");
    recorder.start(RECORDING_TIMESLICE_MS);
  } catch {
    failStart(s, "unsupported");
    return;
  }
  s.recorder = recorder;
  const startedAt = performance.now();
  s.limitTimer = setInterval(() => {
    if (performance.now() - startedAt >= MAX_RECORDING_MS) endRecording(s, "limitLength");
  }, 1000);
  update({ phase: "recording", startedAt });
}

/** Every way a started recording ends. The tracks are stopped NOW; what was recorded is then saved. */
function endRecording(s: Session, reason: RecordingEnd): void {
  if (!live(s) || s.end) return;
  if (!s.recorder) {
    giveUp(s);
    return;
  }
  s.end = reason;
  clearTimers(s);
  try {
    // Queues the last piece, then `stop`, which finishes the file.
    if (s.recorder.state !== "inactive") s.recorder.stop();
  } catch {
    /* already stopping */
  }
  releaseTracks(s);
  update({ phase: "saving" });
  s.stopTimer = setTimeout(() => void conclude(s), STOP_GRACE_MS);
}

function enqueue(s: Session, blob: Blob): void {
  if (s.abandoned) return;
  // Not sent, but recorded: what the box took is weighed against it at the finish.
  if (s.failed) {
    s.recordedBytes += blob.size;
    return;
  }
  // In pieces under the proxy's cut.
  for (let at = 0; at < blob.size; at += MAX_RECORDING_PIECE_BYTES) {
    s.queue.push(blob.slice(at, Math.min(blob.size, at + MAX_RECORDING_PIECE_BYTES)));
  }
  s.queuedBytes += blob.size;
  s.recordedBytes += blob.size;
  if (s.recordedBytes >= RECORDING_SIZE_STOP_BYTES) endRecording(s, "limitSize");
  else if (s.queuedBytes > MAX_QUEUED_BYTES) endRecording(s, "uploadFailed");
  void pump(s);
}

/** One piece, retried where a retry can help. */
async function sendPiece(s: Session, piece: Blob): Promise<"ok" | RecordingEnd> {
  for (let attempt = 1; ; attempt++) {
    // Never for a recording given up meanwhile: the page may have gone away while a retry waited.
    if (s.abandoned) return "uploadFailed";
    let answer: { ok: boolean; status: number; code: string | null };
    try {
      answer = await requestWithin(PIECE_DEADLINE_MS, async (signal) => {
        const response = await fetch(`${UPLOAD_URL}?id=${encodeURIComponent(s.uploadId ?? "")}&seq=${s.seq}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: piece,
          signal,
        });
        if (response.ok) return { ok: true, status: response.status, code: null };
        const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
        return { ok: false, status: response.status, code: typeof body?.code === "string" ? body.code : null };
      });
    } catch {
      // No answer, or none in time: like a dropped connection.
      answer = { ok: false, status: 0, code: null };
    }
    if (answer.ok) return "ok";
    const { status, code } = answer;
    if (code === "disk_full") return "diskFull";
    if (code === "too_large") return "limitSize";
    if (code === "too_long") return "limitLength";
    // A dropped connection or a server error may pass; a refusal will not.
    if (s.abandoned || attempt >= PIECE_ATTEMPTS || (status !== 0 && status < 500)) return "uploadFailed";
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
}

/** Sends the queue in order, one piece at a time. */
async function pump(s: Session): Promise<void> {
  if (s.pumping) return;
  s.pumping = true;
  try {
    while (s.queue.length > 0 && !s.failed && !s.abandoned) {
      const piece = s.queue[0];
      const outcome = await sendPiece(s, piece);
      if (s.abandoned) break;
      if (outcome === "ok") {
        s.queue.shift();
        s.queuedBytes -= piece.size;
        s.seq += 1;
        continue;
      }
      s.failed = true;
      s.queue = [];
      s.queuedBytes = 0;
      // Ended already (Stop, a limit): that reason stands, and the owner is told the file ends early —
      // unless the end was the upload falling behind, whose own notice already says so.
      if (s.end && s.end !== "uploadFailed") s.partial = true;
      endRecording(s, outcome);
    }
  } finally {
    s.pumping = false;
    for (const resolve of s.drainWaiters.splice(0)) resolve();
  }
}

function drained(s: Session): Promise<void> {
  if (!s.pumping && (s.queue.length === 0 || s.failed || s.abandoned)) return Promise.resolve();
  const waiting = new Promise<void>((resolve) => s.drainWaiters.push(resolve));
  if (!s.pumping) void pump(s);
  return waiting;
}

/** After the recorder's last piece: the queue sent, the box asked to finish the file, the owner told. */
async function conclude(s: Session): Promise<void> {
  if (s.concluded || s.abandoned || session !== s) return;
  s.concluded = true;
  clearTimers(s);
  detach(s.recorder);
  if (!s.end) {
    // The recorder stopped by itself.
    s.end = "recorderFailed";
    update({ phase: "saving" });
  }
  releaseTracks(s);
  await drained(s);
  if (s.abandoned) return;
  let saved: { name: string; finalized: boolean } | null = null;
  let saveFailed = false;
  let unconfirmed = false;
  if (s.uploadId) {
    const id = s.uploadId;
    type FinishBody = { name?: unknown; finalized?: unknown; empty?: unknown; received?: unknown } | null;
    let answer: { ok: boolean; status: number; body: FinishBody } | null = null;
    try {
      answer = await requestWithin(recordingRemuxTimeoutMs(s.recordedBytes) + FINISH_SLACK_MS, async (signal) => {
        const response = await fetch(`${FINISH_URL}?id=${encodeURIComponent(id)}`, { method: "POST", signal });
        return { ok: response.ok, status: response.status, body: (await response.json().catch(() => null)) as FinishBody };
      });
    } catch {
      // No answer in time, or the connection dropped: the box may still be
      // finishing the file, or may have finished it already.
      unconfirmed = true;
    }
    if (answer) {
      const body = answer.body;
      // The box no longer knows the upload: its sweep files one nothing touched
      // for two minutes (a piece that stalled through its retries), so the file
      // may well be in the folder.
      if (answer.status === 404) unconfirmed = true;
      else if (!answer.ok) saveFailed = true;
      // Nothing recorded only when the box says so — and not when pieces were lost on the way.
      else if (body?.empty === true) saveFailed = s.failed;
      else if (typeof body?.name === "string") {
        saved = { name: body.name, finalized: body.finalized === true };
        // The box says how much it took: all that was recorded, and the file
        // does not end early — a piece whose every answer was lost arrived.
        if (typeof body.received === "number" && body.received >= s.recordedBytes) s.partial = false;
      }
      // A success the answer of which could not be read: the file may well be there.
      else unconfirmed = true;
    }
  }
  if (session !== s || s.abandoned) return;
  session = null;
  tell({ kind: "ended", end: s.end ?? "stopped", saved, saveFailed, partial: s.partial, unconfirmed });
}
