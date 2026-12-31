/**
 * "Is the owner speaking?", from nothing but the microphone's loudness: the
 * simple call engine's ears. Pure — a level and the time it was measured go
 * in, what changed comes out — so the timing rules are tested on synthetic
 * traces instead of on a room.
 *
 * The rule: speech is a level above `max(noise floor + 12 dB, -50 dBFS)` for
 * 200 ms; it is over after 700 ms below that; one utterance is at most 30 s;
 * less than 300 ms of voice is a door or a cough and is dropped. While the
 * assistant speaks the bar is 250 ms, so its own echo does not cut it off.
 *
 * An utterance is measured against the room as it was when it began: a long
 * even voice must not turn into the noise it is compared with. A fan switched
 * on during the call is one utterance of 30 s, and the room from then on.
 *
 * Measured by the CLOCK, not by counting samples: a browser slows a hidden
 * tab's timers down, and a counted 700 ms would then last half a minute.
 */

/** How often the level is read. */
export const VAD_FRAME_MS = 20;
export const VAD_START_MS = 200;
export const VAD_BARGE_IN_MS = 250;
export const VAD_END_MS = 700;
export const VAD_MIN_MS = 300;
export const VAD_MAX_MS = 30_000;
export const VAD_MARGIN_DB = 12;
export const VAD_ABSOLUTE_DB = -50;

/** A dip this short between two syllables does not break the run that starts an utterance. */
const ONSET_GAP_MS = 80;
/** The floor is the quietest moment of this long: speech dips to it, a fan IS it. */
const FLOOR_WINDOW_MS = 3_000;
const FLOOR_BUCKET_MS = 200;
/** Until this much has been heard there is no floor to compare with. */
const FLOOR_WARMUP_MS = 1_000;
/** A floor above this would ask the owner to shout. */
const FLOOR_MAX_DB = -38;
const SILENCE_DB = -100;

export function levelToDb(rms: number): number {
  return rms > 0 ? Math.max(SILENCE_DB, 20 * Math.log10(rms)) : SILENCE_DB;
}

export type VadEvent =
  /** The first loud frame: start recording now, or the first syllable is lost. */
  | { t: "onset" }
  /** It was speech after all. */
  | { t: "start" }
  /** It was not: throw the recording away. */
  | { t: "cancel" }
  /** The utterance is over and worth transcribing. */
  | { t: "end"; voicedMs: number; reason: "silence" | "max" };

export interface Vad {
  push(rms: number, at: number): VadEvent | null;
  /** How long the owner must speak before it counts: longer while the assistant is speaking. */
  setStartMs(ms: number): void;
  /** Forget the utterance in progress, keep what is known about the room. */
  reset(): void;
}

export function createVad(options: { startMs?: number } = {}): Vad {
  let startMs = options.startMs ?? VAD_START_MS;
  let phase: "quiet" | "onset" | "speech" = "quiet";
  let firstVoiceAt = 0;
  let lastVoiceAt = 0;
  let firstFrameAt: number | null = null;
  let buckets: { at: number; min: number }[] = [];
  /** The utterance's own threshold; null for one that began before the room was known, as in a noisy one. */
  let held: number | null = null;

  const noteFloor = (db: number, at: number) => {
    firstFrameAt ??= at;
    const last = buckets[buckets.length - 1];
    if (last && at - last.at < FLOOR_BUCKET_MS) last.min = Math.min(last.min, db);
    else buckets.push({ at, min: db });
    buckets = buckets.filter((b) => at - b.at <= FLOOR_WINDOW_MS);
  };

  const roomKnown = (at: number) => firstFrameAt !== null && at - firstFrameAt >= FLOOR_WARMUP_MS;
  const threshold = (at: number) => {
    if (!roomKnown(at)) return VAD_ABSOLUTE_DB;
    const floor = Math.min(FLOOR_MAX_DB, ...buckets.map((b) => b.min));
    return Math.max(floor + VAD_MARGIN_DB, VAD_ABSOLUTE_DB);
  };

  return {
    push(rms, at) {
      const db = levelToDb(rms);
      noteFloor(db, at);
      const bar = phase === "quiet" || held === null ? threshold(at) : held;
      const loud = db > bar;

      if (phase === "quiet") {
        if (!loud) return null;
        phase = "onset";
        held = roomKnown(at) ? bar : null;
        firstVoiceAt = at;
        lastVoiceAt = at;
        return { t: "onset" };
      }

      if (phase === "onset") {
        if (loud) {
          lastVoiceAt = at;
          if (at - firstVoiceAt < startMs) return null;
          phase = "speech";
          return { t: "start" };
        }
        if (at - lastVoiceAt <= ONSET_GAP_MS) return null;
        phase = "quiet";
        return { t: "cancel" };
      }

      if (loud) lastVoiceAt = at;
      const voicedMs = lastVoiceAt - firstVoiceAt;
      if (at - firstVoiceAt >= VAD_MAX_MS) {
        phase = "quiet";
        return { t: "end", voicedMs, reason: "max" };
      }
      if (at - lastVoiceAt < VAD_END_MS) return null;
      phase = "quiet";
      return voicedMs < VAD_MIN_MS ? { t: "cancel" } : { t: "end", voicedMs, reason: "silence" };
    },
    setStartMs(ms) { startMs = ms; },
    reset() { phase = "quiet"; },
  };
}

/** The provider of a live call writes the words down this long after they were said, at most. */
const WORDS_LATE_MS = 3_000;

/** "Is somebody speaking whose words are still to come?", for an engine whose provider hears the owner. */
export function createHearing(): { push(level: number, at: number): void; hears(at: number): boolean } {
  const vad = createVad();
  let begins = false;
  let speaks = false;
  let until = 0;
  return {
    push(level, at) {
      const heard = vad.push(level, at);
      if (!heard) return;
      begins = heard.t === "onset";
      if (begins) return;
      if (speaks) until = at + WORDS_LATE_MS;
      speaks = heard.t === "start";
    },
    hears: (at) => begins || speaks || at < until,
  };
}
