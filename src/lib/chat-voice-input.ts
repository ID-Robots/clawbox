// -- Voice input state machine ---------------------------------------------
//
// The logic behind the microphone button in the mascot chat composer, kept out
// of the component so it can be tested without rendering a browser.
//
// The states are what the user is told, and every one of them is reachable
// from the UI: no state exists that the composer cannot render, and no
// transition happens that the composer cannot show. That matters most for
// `recording` — a microphone that is live while the interface looks idle is
// the one outcome this must never produce, so releasing the capture is tied to
// leaving the state rather than to any particular button.

import { sanitizeErrorPayload } from "./safe-error-text";

export type VoiceState =
  /** Nothing is happening; the mic button is offered. */
  | "idle"
  /** Permission has been asked for and not yet granted or refused. */
  | "requesting"
  /** The microphone is live and capturing. */
  | "recording"
  /** Capture is finished and the audio is at the box being transcribed. */
  | "transcribing"
  /** Something went wrong; `error` says what, and retry may be possible. */
  | "error";

export type VoiceError =
  /** The browser or the user refused the microphone. */
  | "permission"
  /** No capture device, or the browser has no MediaRecorder at all. */
  | "unsupported"
  /**
   * The page is not on a secure origin, so the browser removed the capture API
   * before the user could be asked for anything. Separate from `unsupported`
   * because the remedy is different: nothing about the browser is wrong and no
   * permission can be granted — the ADDRESS has to change.
   */
  | "insecure"
  /** The recording never captured any audio. */
  | "empty"
  /**
   * The hold-to-talk key was let go of too soon to be a message
   * (chat-hold-to-talk.ts). Nothing was uploaded; the line says how long to
   * hold it, because a key that did nothing visible reads as a broken key.
   */
  | "short"
  /**
   * The chat's connection was not there: it never came up for a recording that
   * was waiting to start (nothing was recorded), or it dropped during one (the
   * audio is kept, and `canRetry` offers it).
   */
  | "connection"
  /** The box or the proxy failed. Retryable — the audio still exists. */
  | "transcribe";

export type VoiceStatus = {
  state: VoiceState;
  error: VoiceError | null;
  /** Human-readable detail from the failing layer, when there is one. */
  message: string | null;
  /** Whether a failed attempt can be retried without recording again. */
  canRetry: boolean;
};

export const IDLE_STATUS: VoiceStatus = { state: "idle", error: null, message: null, canRetry: false };

/**
 * Turn a failed transcription response into something worth showing.
 *
 * The route already writes messages meant for a person, so the useful ones are
 * passed through. What must never reach the surface is the fallback: a raw
 * exception, a stack, or a URL with a token in it. When there is no vetted
 * message, the caller gets null and shows its own generic line.
 */
export function describeTranscribeFailure(payload: unknown): string | null {
  // The leak rules live in sanitizeErrorPayload so the chat attachment path
  // (TASK-380) enforces the identical whitelist rather than a second copy of
  // these regexes that can drift from this one.
  return sanitizeErrorPayload(payload);
}

/**
 * Pick the recording format.
 *
 * Chrome on the ClawBox produces WebM/Opus, which the ClawBox AI proxy accepts
 * as-is — verified against the live endpoint on 2026-08-21 — so the default
 * path re-encodes nothing. The list exists for the other browsers someone might
 * open the box's UI from: Safari has no WebM and answers with MP4/AAC. An empty
 * string means "let the browser choose", which is always valid.
 */
export const RECORDING_MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

export function pickRecordingMimeType(
  isSupported: (type: string) => boolean = (type) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type),
): string {
  for (const candidate of RECORDING_MIME_CANDIDATES) {
    try {
      if (isSupported(candidate)) return candidate;
    } catch {
      // A browser that throws from isTypeSupported is telling us it does not
      // know the type. Keep looking rather than failing the whole recording.
    }
  }
  return "";
}

/** The file extension that matches a recording's MIME type. */
export function recordingFileName(mimeType: string): string {
  if (mimeType.includes("mp4")) return "recording.mp4";
  if (mimeType.includes("ogg")) return "recording.ogg";
  return "recording.webm";
}

/** Whether the microphone can be used here at all, and if not, why not. */
export type CaptureAvailability = "ok" | "insecure" | "unsupported";

/**
 * Decide whether this page can capture audio, before anything is offered.
 *
 * Browsers gate `getUserMedia` on a secure context: on `http://<ip>/` or
 * `http://clawbox.local/` — the ordinary way a customer reaches their box on
 * the LAN — `navigator.mediaDevices` is not merely empty, it does not exist,
 * and no permission grant can make it appear. Reporting that as "this browser
 * cannot record audio" (TASK-470) sends the owner to check a browser that is
 * working perfectly.
 *
 * So the missing API is read together with the origin. Missing on an insecure
 * origin is the origin's doing and the fix is the address; missing on a secure
 * one is genuinely the browser's, and there the old message was right.
 */
export function classifyCaptureAvailability(env: {
  secureContext: boolean;
  hasMediaDevices: boolean;
  hasMediaRecorder: boolean;
}): CaptureAvailability {
  if (env.hasMediaDevices && env.hasMediaRecorder) return "ok";
  if (!env.secureContext) return "insecure";
  return "unsupported";
}

/**
 * `classifyCaptureAvailability` against the live browser.
 *
 * `window.isSecureContext` is the browser's own answer to the same question it
 * gates `getUserMedia` on, so localhost and the Remote Desktop tunnel are
 * counted as secure without this having to re-implement the rule.
 */
export function readCaptureAvailability(): CaptureAvailability {
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  return classifyCaptureAvailability({
    secureContext: window.isSecureContext === true,
    hasMediaDevices: typeof navigator.mediaDevices?.getUserMedia === "function",
    hasMediaRecorder: typeof MediaRecorder !== "undefined",
  });
}

/**
 * Classify why `getUserMedia` refused.
 *
 * The distinction is the user's next action: a permission problem is fixed in
 * the browser's site settings, while a missing device means plugging one in.
 * Telling them the wrong one wastes their time.
 */
export function classifyCaptureError(err: unknown): VoiceError {
  const name = err instanceof Error ? err.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") return "permission";
  return "unsupported";
}

/**
 * Elapsed recording time as `m:ss`.
 *
 * Shown next to a live indicator so a capture always says how long it has been
 * running — the difference between "it is recording" and "it has been
 * recording for four minutes and I forgot".
 */
export function formatRecordingClock(elapsedMs: number): string {
  const total = Math.max(0, Math.floor(elapsedMs / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/**
 * The longest a single capture may run.
 *
 * Nothing else bounds a recording: `MediaRecorder` buffers until it is stopped,
 * and the transcribe route only discovers an oversized blob (`MAX_AUDIO_BYTES`,
 * 8 MB) after the whole upload has already gone up — so a capture left running
 * costs the user the upload and then the words. A minute of Opus at the bitrate
 * MediaRecorder picks is well under a megabyte, so ten minutes lands around an
 * eighth of the cap: far enough under it that no browser's default bitrate can
 * reach the wall, and long enough that no real dictation is cut short.
 */
export const MAX_RECORDING_MS = 10 * 60 * 1000;

// -- A one-press recording ends itself ---------------------------------------
//
// Started with one press and nobody holding anything, a recording is sent once
// the person has spoken and then been quiet for SEND_AFTER_QUIET_MS, and thrown
// away when NO_SPEECH_MS pass without a word. The rule reads loudness alone
// (the RMS of short windows, 0..1) and is pure, so it is tested without a
// microphone.

/** How long the quiet after speech lasts before the recording is sent. */
export const SEND_AFTER_QUIET_MS = 2_000;
/** How long a recording waits for the first word. */
export const NO_SPEECH_MS = 10_000;
/** How often the microphone's loudness is read. */
export const LEVEL_EVERY_MS = 50;
/** How long the shelf's voice button waits for the chat to connect. */
export const LISTEN_PENDING_MS = 15_000;

/** The readings the room's own noise is judged from. */
const LEVEL_WINDOW_MS = 5_000;
/** Quieter than this (about -44 dBFS) is never speech. */
const MIN_SPEECH_LEVEL = 0.006;
/** Speech stands this far (8 dB) over the quietest moment before it or right after it: a fan's hum does not. */
const SPEECH_OVER_NOISE = 2.5;
/** Loud readings in a row that make speech (150 ms); a click or a knock is shorter. */
const MIN_LOUD_RUN = 3;
/** Speech goes on while the level stays over this much of its usual level: a hum that is left when it ends is softer. */
const GOES_ON_OVER_USUAL = 0.6;
/** And over this (about -28 dBFS) in any case: a loud first word does not make the quieter talk after it a hum. */
const GOES_ON_OVER = 0.04;
/** The readings of speech it takes to know its usual level (0.75 s), and the most it is judged from (10 s). */
const USUAL_MIN_READINGS = 15;
const USUAL_MAX_READINGS = 200;
/**
 * A word ends within this. The browser's noise suppression takes a second or
 * more to learn a room, and until then lets its noise through: set against a
 * quiet that came later than this, that slow fade would pass for a word.
 */
const WORD_END_MS = 300;
/** The first sound of a microphone comes in a burst or half-filled: no measure of the room, and no word unless it lasts longer. */
const MIC_OPENING_MS = 200;
/** Below this (-80 dBFS) a microphone that is still opening has delivered nothing. */
const NO_SIGNAL_LEVEL = 0.0001;
/** Readings further apart than this were missed (a hidden tab, a busy page): what was not heard is not silence. */
const MAX_READING_GAP_MS = 500;

export type SpeechVerdict = "listening" | "send" | "noSpeech";

/** Feed it the microphone's loudness as it comes; it says when the recording is over. */
export function createSpeechWatch(): (level: number, at: number) => SpeechVerdict {
  let readings: { level: number; at: number }[] = [];
  let quietSince: number | null = null;
  let roomFrom = Infinity;
  let spoke = false;
  // Speech can outlast the window, and with it the quiet it stood over: then it is
  // held against its own usual level, which one loud word hardly moves.
  let usual = 0;
  let heard = 0;
  return (level, at) => {
    const last = readings[readings.length - 1];
    if (quietSince === null || (last && at - last.at > MAX_READING_GAP_MS)) {
      readings = [];
      quietSince = at;
    }
    if (roomFrom === Infinity && level > NO_SIGNAL_LEVEL) roomFrom = at + MIC_OPENING_MS;
    readings.push({ level, at });
    readings = readings.filter((r) => at - r.at <= LEVEL_WINDOW_MS);
    // Judged over the whole window each time, so a first word spoken before
    // there was any quiet to compare it with still counts once it has ended.
    const goesOnOver = heard >= USUAL_MIN_READINGS ? Math.min(usual * GOES_ON_OVER_USUAL, GOES_ON_OVER) : Infinity;
    let run = 0;
    let before = Infinity;
    readings.forEach((reading, i) => {
      let floor = before;
      for (let j = i; j < readings.length && readings[j].at - reading.at <= WORD_END_MS; j++) floor = Math.min(floor, readings[j].level);
      if (reading.at >= roomFrom) before = Math.min(before, reading.level);
      run = reading.level > Math.min(goesOnOver, Math.max(MIN_SPEECH_LEVEL, floor * SPEECH_OVER_NOISE)) ? run + 1 : 0;
      if (run < MIN_LOUD_RUN || reading.at < roomFrom) return;
      spoke = true;
      if (reading.at <= (quietSince ?? at)) return;
      quietSince = reading.at;
      if (goesOnOver !== Infinity && reading.level <= goesOnOver) return;
      heard = Math.min(heard + 1, USUAL_MAX_READINGS);
      usual += (reading.level - usual) / heard;
    });
    // Loud right now, and too short yet to be a word or a knock: the next readings say.
    if (run > 0) return "listening";
    const quiet = at - quietSince;
    if (spoke) return quiet >= SEND_AFTER_QUIET_MS ? "send" : "listening";
    return quiet >= NO_SPEECH_MS ? "noSpeech" : "listening";
  };
}
