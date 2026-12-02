// The screen recorder's codec table (TASK-2995): which video codec, container
// and bitrate the browser's MediaRecorder is asked for, and how large a
// capture is asked of getDisplayMedia. Pure data and one pick function, shared
// by the recorder (recorder.ts) and its tests.
//
// PROVISIONAL VALUES. The order, the bitrates and the capture limits below are
// a first guess, NOT a measurement: they were chosen to work, not to be best.
// What fits a Jetson (no hardware encoder Chrome can use, so every candidate
// is a software encoder on its CPU) and an x64 box is decided by measuring a
// real recording on each, and that tuning changes THIS TABLE ONLY — every
// other part of the path (the upload, the container check, the finalising
// remux, playback) already works for both families listed here:
//
//   H.264 in MP4    (Chrome 126+; on Linux Chrome records no AAC, so the
//                    microphone is Opus and the box turns it into AAC)
//   VP8 / VP9 in WebM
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

/** Best first. Provisional — see the head of this file. */
export const RECORDING_CANDIDATES: readonly RecordingCandidate[] = [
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
    videoBitsPerSecond: 6_000_000,
    audioBitsPerSecond: 128_000,
    keyFrameIntervalMs: 2_000,
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 30,
  },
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
