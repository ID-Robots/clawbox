import { scoreWakeCheck, trainWakeCheck, type WakeCheck, type WakeSample } from "./wake-check";

/**
 * "Did somebody say the phrase?", 80 ms of sound at a time: openWakeWord's
 * pipeline (github.com/dscripka/openWakeWord, code Apache 2.0) without its
 * Python. Sound becomes a mel spectrogram, 76 frames of that become one
 * embedding, and the word model scores the last 16 embeddings (1.28 s).
 *
 * Pure: the three models are functions handed in (`wake-worker.ts` runs them
 * with onnxruntime-web), so the order of things is tested without a model.
 *
 * THE MODELS REST WHILE THE ROOM IS QUIET. The embedding is nearly all of the
 * cost (10 of 12 ms per 80 ms on a Jetson Orin Nano), so a chunk below the
 * room's own noise only waits in a short queue. The first loud one runs the
 * queue through, and the score is the one it would have been all along.
 */

export const WAKE_RATE = 16_000;
/** 80 ms: the step the models were trained with. */
export const WAKE_CHUNK = 1_280;

/** The sound before a chunk that its first mel frames reach back into. */
const MEL_CONTEXT = 480;
const MEL_BINS = 32;
const MEL_FRAMES = 76;
const EMBEDDING = 96;
const WORD_EMBEDDINGS = 16;
/** One window of the word model, and of the personal check. */
export const WAKE_FEATURES = WORD_EMBEDDINGS * EMBEDDING;

/** With the chunk that ends the pause, a full window: 10 for the first embedding, 15 more for the rest. */
const QUEUE = 24;
/** A chunk this far above the quietest of the last three seconds is somebody, or something. */
const GATE_MARGIN_DB = 5;
const GATE_SILENCE_DB = -65;
const FLOOR_CHUNKS = 38;
/** The score peaks up to half a second after the last syllable. */
const GATE_HOLD_CHUNKS = 10;

/** What the phrases' models were made for. */
export const WAKE_THRESHOLD = 0.5;
/** With a personal check a weak score is enough to ask it: an accent, or a loud room. Below this the word model heard nothing. */
const WAKE_THRESHOLD_CHECKED = 0.02;

export interface WakeModels {
  /** 1,760 samples in the range of 16-bit sound → 8 frames of 32. */
  mel(samples: Float32Array): Promise<Float32Array>;
  /** 76 frames of 32 → 96. */
  embed(mel: Float32Array): Promise<Float32Array>;
  /** 16 embeddings → 0…1. */
  word(features: Float32Array): Promise<number>;
}

export interface WakeFrame {
  /** The word model's own score; 0 while the room is quiet. */
  score: number;
  /** The personal check's answer, when there is one and it was asked. */
  checked: number | null;
  /** This is the phrase. */
  hit: boolean;
  /** What was scored, for training; null while the room is quiet. */
  features: Float32Array | null;
}

const QUIET: WakeFrame = Object.freeze({ score: 0, checked: null, hit: false, features: null });

/** Chunks as the 16-bit sound a recording is kept in. */
export function toPcm(chunks: readonly Float32Array[]): ArrayBuffer {
  const pcm = new Int16Array(chunks.length * WAKE_CHUNK);
  chunks.forEach((chunk, c) => chunk.forEach((x, i) => { pcm[c * WAKE_CHUNK + i] = Math.max(-1, Math.min(1, x)) * 32_767; }));
  return pcm.buffer;
}

function levelDb(chunk: Float32Array): number {
  let sum = 0;
  for (const x of chunk) sum += x * x;
  return 10 * Math.log10(sum / chunk.length + 1e-12);
}

export function createWakeDetector(models: WakeModels, options: { check?: WakeCheck | null; gate?: boolean } = {}) {
  const check = options.check ?? null;
  const gated = options.gate ?? true;
  let queue: Float32Array[] = [];
  let levels: number[] = [];
  let hold = 0;
  let tail = new Float32Array(MEL_CONTEXT);
  let mel = new Float32Array(0);
  let features = new Float32Array(0);

  const isLoud = (chunk: Float32Array): boolean => {
    const db = levelDb(chunk);
    levels = [...levels.slice(1 - FLOOR_CHUNKS), db];
    if (db > Math.max(GATE_SILENCE_DB, Math.min(...levels) + GATE_MARGIN_DB)) hold = GATE_HOLD_CHUNKS;
    else if (hold > 0) hold -= 1;
    return !gated || hold > 0;
  };

  /** One chunk through the first two models. */
  const ingest = async (chunk: Float32Array) => {
    const samples = new Float32Array(MEL_CONTEXT + WAKE_CHUNK);
    samples.set(tail);
    samples.set(chunk, MEL_CONTEXT);
    tail = samples.slice(WAKE_CHUNK);
    const frames = await models.mel(samples.map((x) => x * 32_767));
    const joined = new Float32Array(mel.length + frames.length);
    joined.set(mel);
    // The scale the embedding model was trained on.
    joined.set(frames.map((x) => x / 10 + 2), mel.length);
    mel = joined.slice(-MEL_FRAMES * MEL_BINS);
    if (mel.length < MEL_FRAMES * MEL_BINS) return;
    const embedding = await models.embed(mel);
    const window = new Float32Array(features.length + EMBEDDING);
    window.set(features);
    window.set(embedding, features.length);
    features = window.slice(-WAKE_FEATURES);
  };

  return {
    /** What comes next is not next to what was heard: sound in between was let go. The room's noise is still the room's. */
    skip() {
      queue = [];
      tail = new Float32Array(MEL_CONTEXT);
      mel = features = new Float32Array(0);
    },
    /** Chunks go in one after the other: wait for the answer before the next. */
    async push(chunk: Float32Array): Promise<WakeFrame> {
      queue.push(chunk);
      if (!isLoud(chunk)) {
        // Overflowing means a pause: what the models hold is not next to what comes.
        if (queue.length > QUEUE) {
          tail = queue[0].slice(-MEL_CONTEXT);
          queue = queue.slice(1);
          mel = features = new Float32Array(0);
        }
        return QUIET;
      }
      const waiting = queue;
      queue = [];
      for (const one of waiting) await ingest(one);
      if (features.length < WAKE_FEATURES) return QUIET;
      const score = await models.word(features);
      const checked = check && score >= WAKE_THRESHOLD_CHECKED ? scoreWakeCheck(check, features) : null;
      return { score, checked, hit: check ? checked !== null && checked >= check.threshold : score >= WAKE_THRESHOLD, features };
    },
  };
}

const TRAIN_FRAMES = 5;
const TRAIN_RECORDINGS = 5;

/** Every window of a recording that was scored. */
async function featuresOf(models: WakeModels, pcm: ArrayBuffer): Promise<WakeSample[]> {
  const samples = Float32Array.from(new Int16Array(pcm), (x) => x / 32_768);
  const detector = createWakeDetector(models, { gate: false });
  const found: WakeSample[] = [];
  for (let at = 0; at + WAKE_CHUNK <= samples.length; at += WAKE_CHUNK) {
    const { features, score } = await detector.push(samples.slice(at, at + WAKE_CHUNK));
    if (features) found.push({ features, score });
  }
  return found;
}

/** The owner's recordings (16-bit sound) → their check; null when too few of them hold the phrase. */
export async function trainFromRecordings(models: WakeModels, phrase: ArrayBuffer[], other: ArrayBuffer[]): Promise<WakeCheck | null> {
  const yes: WakeSample[] = [];
  let usable = 0;
  for (const pcm of phrase) {
    // A recording in which the word model hears nothing of the phrase teaches nothing.
    const best = (await featuresOf(models, pcm)).filter((one) => one.score >= WAKE_THRESHOLD_CHECKED).sort((a, b) => b.score - a.score).slice(0, TRAIN_FRAMES);
    if (best.length) usable += 1;
    yes.push(...best);
  }
  const no: WakeSample[] = [];
  for (const pcm of other) no.push(...await featuresOf(models, pcm));
  return usable >= TRAIN_RECORDINGS && no.length ? trainWakeCheck(yes, no) : null;
}
