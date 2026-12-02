// The screen recorder's codec table (TASK-2995): which video codec, container
// and bitrate the browser's MediaRecorder is asked for, and how large a
// capture is asked of getDisplayMedia. Pure data and one pick function, shared
// by the recorder (recorder.ts) and its tests.
//
// MEASURED (2026-12-03): a 30 s recording of a moving 1920x1080 desktop (a
// window dragged round, a long file list scrolled) through the real app, per
// candidate, on a Jetson Orin Nano (its own Chromium 153 with the launcher's
// software GL — no hardware encoder Chrome can use, so every candidate is a
// software encoder on its 6 cores) and on x64 (Google Chrome 158). Frames are
// counted in the finalised file; the numbers are in docs/agents/desktop.md.
//
//   VP9 in WebM   the ONLY codec that holds 1080p at 30 fps on the Jetson:
//                 99.6 % of the frames, no gap over 52 ms, ~1.5 cores over
//                 the idle desktop, the desktop's own frames undisturbed; on
//                 x64 98-99 % at ~1.4 cores. 4 Mbps: text and a busy wallpaper
//                 stay sharp while a window is dragged; 2.5 Mbps looked the same
//                 on that desktop, 4 is kept as headroom for busier screens.
//   H.264 in MP4  the cheapest on x64 (~1 core, ~1 Mbps whatever the target),
//                 but only ~20 fps (67 % of the frames) at 1080p on the Jetson
//                 — a slideshow — and 30 fps there only at 720p. Second, for a
//                 browser that records no VP9 (Safari). On Linux Chrome records
//                 no AAC, so the microphone is Opus and the box makes it AAC.
//   VP8 in WebM   the most CPU on x64 (2-4 cores, frames dropped as the
//                 bitrate rose) and gaps up to 235 ms on the Jetson. Last.
//
// The first candidate the browser says it can record is used. Without the
// microphone no audio codec is named at all, so the file has no audio track.

export type RecordingContainer = "webm" | "mp4";
/** The audio codec in a recording; `none` when the microphone was off. */
export type RecordingAudio = "opus" | "aac" | "none";

export interface RecordingAudioCodec {
  /** The `codecs=` entry, e.g. `opus`, `mp4a.40.2`. */
  codec: string;
  audio: Exclude<RecordingAudio, "none">;
}

export interface RecordingCandidate {
  /** A stable name for logs and tests. */
  id: string;
  container: RecordingContainer;
  /** The video stream's `codecs=` entry, e.g. `avc1.640028`, `vp8`. */
  videoCodec: string;
  /** The audio codecs this container may carry, best first, tried in order when the microphone is on. */
  audioCodecs: readonly RecordingAudioCodec[];
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  /** A keyframe at least this often (ms): it is where a seek lands. */
  keyFrameIntervalMs: number;
  /** The capture is scaled down to fit inside these, keeping its shape; never up. */
  maxWidth: number;
  maxHeight: number;
  frameRate: number;
}

const OPUS: RecordingAudioCodec = { codec: "opus", audio: "opus" };
const AAC: RecordingAudioCodec = { codec: "mp4a.40.2", audio: "aac" };

/** Best first, by measurement — see the head of this file. */
export const RECORDING_CANDIDATES: readonly RecordingCandidate[] = [
  {
    id: "vp9-webm",
    container: "webm",
    videoCodec: "vp9",
    audioCodecs: [OPUS],
    videoBitsPerSecond: 4_000_000,
    audioBitsPerSecond: 128_000,
    keyFrameIntervalMs: 2_000,
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 30,
  },
  {
    id: "h264-mp4",
    container: "mp4",
    videoCodec: "avc1.640028",
    audioCodecs: [AAC, OPUS],
    videoBitsPerSecond: 6_000_000,
    audioBitsPerSecond: 128_000,
    keyFrameIntervalMs: 2_000,
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 30,
  },
  {
    id: "vp8-webm",
    container: "webm",
    videoCodec: "vp8",
    audioCodecs: [OPUS],
    videoBitsPerSecond: 4_000_000,
    audioBitsPerSecond: 128_000,
    keyFrameIntervalMs: 2_000,
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 30,
  },
];

/** What the recorder records with: one candidate, its full MIME type and the audio it carries. */
export interface RecordingFormat {
  candidate: RecordingCandidate;
  mimeType: string;
  audio: RecordingAudio;
}

export function recordingMimeType(container: RecordingContainer, codecs: readonly string[]): string {
  return `video/${container};codecs=${codecs.join(",")}`;
}

function browserSupports(type: string): boolean {
  return typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(type);
}

/**
 * The first candidate the browser can record, with the microphone's codec when
 * `withAudio` (the first of the candidate's own list the browser takes), or
 * null when it can record none of them. `isSupported` is the browser's
 * `MediaRecorder.isTypeSupported` unless a test passes its own; one that
 * throws counts as "no" for that type.
 */
export function pickRecordingFormat(
  withAudio: boolean,
  isSupported: (type: string) => boolean = browserSupports,
  candidates: readonly RecordingCandidate[] = RECORDING_CANDIDATES,
): RecordingFormat | null {
  const supports = (type: string) => {
    try {
      return isSupported(type) === true;
    } catch {
      return false;
    }
  };
  for (const candidate of candidates) {
    if (!withAudio) {
      const mimeType = recordingMimeType(candidate.container, [candidate.videoCodec]);
      if (supports(mimeType)) return { candidate, mimeType, audio: "none" };
      continue;
    }
    for (const audio of candidate.audioCodecs) {
      const mimeType = recordingMimeType(candidate.container, [candidate.videoCodec, audio.codec]);
      if (supports(mimeType)) return { candidate, mimeType, audio: audio.audio };
    }
  }
  return null;
}

/**
 * The video constraints for getDisplayMedia: at most the candidate's size and
 * frame rate. Only `max` and `ideal` — getDisplayMedia refuses `min` and
 * `exact` outright.
 */
export function displayVideoConstraints(candidate: RecordingCandidate): MediaTrackConstraints {
  return {
    width: { max: candidate.maxWidth },
    height: { max: candidate.maxHeight },
    frameRate: { ideal: candidate.frameRate, max: candidate.frameRate },
  };
}

/** The MediaRecorder options for a format; the keyframe interval is Chrome's (126+) and ignored elsewhere. */
export function recorderOptions(format: RecordingFormat): MediaRecorderOptions & { videoKeyFrameIntervalDuration?: number } {
  return {
    mimeType: format.mimeType,
    videoBitsPerSecond: format.candidate.videoBitsPerSecond,
    ...(format.audio === "none" ? {} : { audioBitsPerSecond: format.candidate.audioBitsPerSecond }),
    videoKeyFrameIntervalDuration: format.candidate.keyFrameIntervalMs,
  };
}
