import { randomUUID } from "crypto";
import fs from "fs/promises";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR } from "@/lib/config-store";
import { parseWakeCheck, type WakeCheck } from "./wake-check";
import { WAKE_FEATURES, WAKE_RATE } from "./wake-detector";

/**
 * The wake phrase's files on the box, all under `data/wake-word`, which git and
 * the Files app leave alone and a factory reset empties.
 *
 *   melspectrogram.onnx, embedding_model.onnx   what every phrase needs
 *   word/<phrase>.onnx                          the phrase: put another file there for another one
 *   voice/<phrase>/<kind>-<time>.pcm            the owner's recordings, 16-bit mono at 16 kHz
 *   voice/<phrase>/check.json                   what was trained from them
 *
 * NONE OF THE MODELS COMES WITH CLAWBOX. openWakeWord's own are for
 * non-commercial use; `scripts/wake-word-trial.sh` puts them on a test box.
 * Without them there is no wake phrase, and Settings does not mention one.
 */

const ROOT = path.join(DATA_DIR, "wake-word");
const VOICE = path.join(ROOT, "voice");

export type WakeSampleKind = "phrase" | "other";
/** Of each kind; one more pushes the oldest out. */
export const WAKE_SAMPLES_MAX = 40;
/** Ten seconds; half a second is the least that can hold a phrase. */
export const WAKE_SAMPLE_MAX_BYTES = 10 * WAKE_RATE * 2;
const WAKE_SAMPLE_MIN_BYTES = WAKE_RATE;

export const WAKE_MODEL_FILES = ["mel", "embedding", "word"] as const;
export type WakeModelFile = (typeof WAKE_MODEL_FILES)[number];

export interface WakeStatus {
  /** What to say, from the word model's file name; null when the models are not on this box. */
  phrase: string | null;
  /** Changes with the files, so a browser may keep them until then. */
  version: string;
  /** Another one after every delete and for every phrase: a recording made before that is not taken after it. */
  voice: string;
  samples: { id: string; kind: WakeSampleKind }[];
  check: WakeCheck | null;
}

/** `hey_mycroft_v0.1.onnx` → `Hey Mycroft`. */
export function wakePhraseOf(file: string): string {
  const words = file.replace(/\.onnx$/i, "").replace(/[-_]v\d[\d.]*$/i, "").split(/[-_\s]+/).filter(Boolean);
  return words.map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
}

async function wordFile(): Promise<string | null> {
  const names = await fs.readdir(path.join(ROOT, "word")).catch(() => [] as string[]);
  return names.filter((name) => /^\w[\w. -]*\.onnx$/i.test(name) && wakePhraseOf(name)).sort()[0] ?? null;
}

async function modelPath(which: WakeModelFile): Promise<string | null> {
  if (which === "mel") return path.join(ROOT, "melspectrogram.onnx");
  if (which === "embedding") return path.join(ROOT, "embedding_model.onnx");
  const word = await wordFile();
  return word && path.join(ROOT, "word", word);
}

export async function readWakeModel(which: WakeModelFile): Promise<Buffer | null> {
  const file = await modelPath(which);
  return file ? fs.readFile(untraced(file)).catch(() => null) : null;
}

/** Recordings of one phrase are no use to another, so each has its own folder. */
async function voiceDir(): Promise<string | null> {
  const word = await wordFile();
  return word && path.join(VOICE, word.replace(/\.onnx$/i, ""));
}

/** An id is rebuilt from its parts, never used as it came. */
function sampleFile(id: string): string | null {
  const parts = /^(phrase|other)-(\d{1,15})$/.exec(id);
  return parts && `${parts[1] === "phrase" ? "phrase" : "other"}-${Number(parts[2])}.pcm`;
}

async function listSamples(dir: string): Promise<WakeStatus["samples"]> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  return names
    .map((name) => name.replace(/\.pcm$/, ""))
    .filter((id) => sampleFile(id))
    .sort((a, b) => Number(a.split("-")[1]) - Number(b.split("-")[1]))
    .map((id) => ({ id, kind: id.startsWith("phrase") ? "phrase" : "other" }));
}

/** A restart of the box counts as a delete, too: that recording is made again. */
let deletion = randomUUID();
const voiceOf = (word: string | null) => `${deletion}.${word ?? ""}`;

export async function readWakeStatus(): Promise<WakeStatus> {
  const word = await wordFile();
  const stats = await Promise.all(WAKE_MODEL_FILES.map(async (which) => {
    const file = await modelPath(which);
    return file ? fs.stat(untraced(file)).catch(() => null) : null;
  }));
  const dir = await voiceDir();
  if (!word || !dir || stats.some((stat) => !stat?.isFile())) return { phrase: null, version: "", voice: voiceOf(word), samples: [], check: null };
  const check = await fs.readFile(path.join(dir, "check.json"), "utf8").then((text) => parseWakeCheck(JSON.parse(text), WAKE_FEATURES)).catch(() => null);
  return {
    phrase: wakePhraseOf(word),
    version: stats.map((stat) => `${stat!.size}-${Math.round(stat!.mtimeMs)}`).join("."),
    voice: voiceOf(word),
    samples: await listSamples(dir),
    check,
  };
}

/** One change after the other: two browsers of the owner's may record, train or delete at once. */
let last: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const mine = last.then(change);
  last = mine.catch(() => {});
  return mine;
}

/** Whole or not at all, and nobody else's to read. Only ever in turn. */
async function writePrivate(dir: string, name: string, data: Uint8Array | string): Promise<void> {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const half = path.join(dir, `${name}.tmp`);
  await fs.writeFile(half, data, { mode: 0o600 });
  await fs.rename(half, path.join(dir, name));
}

export const addWakeSample = (kind: WakeSampleKind, pcm: Uint8Array, madeFor: string | null) => inTurn(async (): Promise<"added" | "bad_sample" | "deleted" | "not_installed"> => {
  if (madeFor !== voiceOf(await wordFile())) return "deleted";
  if (pcm.byteLength < WAKE_SAMPLE_MIN_BYTES || pcm.byteLength > WAKE_SAMPLE_MAX_BYTES || pcm.byteLength % 2) return "bad_sample";
  const dir = await voiceDir();
  if (!dir) return "not_installed";
  const mine = (await listSamples(dir)).filter((one) => one.kind === kind);
  const last = Number(mine.at(-1)?.id.split("-")[1] ?? 0);
  await writePrivate(dir, `${kind}-${Math.max(Date.now(), last + 1)}.pcm`, pcm);
  for (const { id } of mine.slice(0, Math.max(0, mine.length + 1 - WAKE_SAMPLES_MAX))) await fs.rm(path.join(dir, sampleFile(id)!), { force: true });
  return "added";
});

export async function readWakeSample(id: string): Promise<Buffer | null> {
  const [dir, file] = [await voiceDir(), sampleFile(id)];
  return dir && file ? fs.readFile(path.join(dir, file)).catch(() => null) : null;
}

/** `value.samples`: the ids of the recordings it was trained from. */
export const writeWakeCheck = (value: unknown) => inTurn(async (): Promise<"saved" | "bad_check" | "not_installed"> => {
  const check = parseWakeCheck(value, WAKE_FEATURES);
  if (!check) return "bad_check";
  const dir = await voiceDir();
  if (!dir) return "not_installed";
  // Deleted while this browser was learning from them: nothing of them comes back, new recordings or not.
  const { samples } = value as { samples?: unknown };
  const kept = new Set<unknown>((await listSamples(dir)).map(({ id }) => id));
  if (!Array.isArray(samples) || !samples.length || !samples.every((id) => kept.has(id))) return "bad_check";
  await writePrivate(dir, "check.json", JSON.stringify(check));
  return "saved";
});

/** Every recording and everything learned from them, of every phrase there ever was. */
export const deleteWakeVoice = () => inTurn(async () => {
  deletion = randomUUID();
  await fs.rm(VOICE, { recursive: true, force: true });
});
