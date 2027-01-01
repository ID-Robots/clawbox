import { randomUUID } from "crypto";
import fs from "fs/promises";
import path, { untraced } from "@/lib/runtime-path";
import { CONFIG_ROOT, DATA_DIR, get, set } from "@/lib/config-store";
import { parseWakeCheck, type WakeCheck } from "./wake-check";
import { WAKE_FEATURES, WAKE_RATE } from "./wake-detector";
import { isWakePhrase, WAKE_PHRASES, type WakePhrase } from "./wake-phrases";

/**
 * The wake phrase's files on the box. The models come with ClawBox, in
 * `config/wake-word` (its CREDITS.md says what they were made from):
 *
 *   melspectrogram.onnx, speech_embedding.onnx   what every phrase needs
 *   <phrase>.onnx                                one for each phrase
 *
 * The owner's recordings are in `data/wake-word`, which git and the Files app
 * leave alone and a factory reset empties:
 *
 *   voice/<phrase>/<kind>-<time>.pcm             16-bit mono at 16 kHz
 *   voice/<phrase>/check.json                    what was trained from them
 *
 * A box that was set up by hand, before the models came with ClawBox, has
 * openWakeWord's in `data/wake-word` and its recordings in
 * `voice/hey_mycroft_v0.1`. The recordings are used where they are, with what
 * was trained from them: measured, it fits the models here. Of its models only
 * the name counts, which is the phrase it had.
 */

/** The owner's choice, in the box's own store. */
export const WAKE_PHRASE_KEY = "call_wake_phrase";

const MODELS = path.join(CONFIG_ROOT, "config", "wake-word");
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
  /** What to say: the owner's choice, or the phrase that was asked about. */
  phrase: WakePhrase;
  /** Changes with the phrase's model files, so a browser may keep them until then; null when one of them is missing. */
  version: string | null;
  /** Another one after every delete and for every phrase: a recording made before that is not taken after it. */
  voice: string;
  samples: { id: string; kind: WakeSampleKind }[];
  check: WakeCheck | null;
}

/** `hey_mycroft` or `hey_mycroft_v0.1` → `Hey Mycroft`. */
function wakePhraseOf(file: string): string {
  const words = file.replace(/\.onnx$/i, "").replace(/[-_]v\d[\d.]*$/i, "").split(/[-_\s]+/).filter(Boolean);
  return words.map((word) => word[0].toUpperCase() + word.slice(1)).join(" ");
}
/** `Hey Mycroft` → `hey_mycroft`. */
const fileOf = (phrase: WakePhrase) => phrase.toLowerCase().replaceAll(" ", "_");

export async function readWakePhrase(): Promise<WakePhrase> {
  const saved = await get(WAKE_PHRASE_KEY);
  if (isWakePhrase(saved)) return saved;
  const byHand = await fs.readdir(path.join(ROOT, "word")).catch(() => [] as string[]);
  return byHand.sort().map(wakePhraseOf).find(isWakePhrase) ?? WAKE_PHRASES[0];
}

export async function writeWakePhrase(phrase: WakePhrase): Promise<void> {
  await set(WAKE_PHRASE_KEY, phrase);
}

const modelPath = (phrase: WakePhrase, which: WakeModelFile) =>
  path.join(MODELS, `${which === "mel" ? "melspectrogram" : which === "embedding" ? "speech_embedding" : fileOf(phrase)}.onnx`);

export async function readWakeModel(phrase: WakePhrase, which: WakeModelFile): Promise<Buffer | null> {
  return fs.readFile(modelPath(phrase, which)).catch(() => null);
}

/** Recordings of one phrase are no use to another, so each has its own folder, and keeps the one it had. */
async function voiceDirs(phrase: WakePhrase): Promise<string[]> {
  const names = await fs.readdir(VOICE).catch(() => [] as string[]);
  return names.filter((name) => wakePhraseOf(name) === phrase).sort().map((name) => path.join(VOICE, name));
}
const voiceDir = async (phrase: WakePhrase) => (await voiceDirs(phrase)).at(-1) ?? path.join(VOICE, fileOf(phrase));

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
const voiceOf = (phrase: WakePhrase) => `${deletion}.${phrase}`;

export async function readWakeStatus(phrase: WakePhrase): Promise<WakeStatus> {
  const stats = await Promise.all(WAKE_MODEL_FILES.map((which) => fs.stat(modelPath(phrase, which)).catch(() => null)));
  const dir = await voiceDir(phrase);
  const check = await fs.readFile(path.join(dir, "check.json"), "utf8").then((text) => parseWakeCheck(JSON.parse(text), WAKE_FEATURES)).catch(() => null);
  return {
    phrase,
    version: stats.every((stat) => stat?.isFile()) ? stats.map((stat) => `${stat!.size}-${Math.round(stat!.mtimeMs)}`).join(".") : null,
    voice: voiceOf(phrase),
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

/** `voice`: of the status the recording began with. It names the phrase, too. */
export const addWakeSample = (kind: WakeSampleKind, pcm: Uint8Array, voice: string | null) => inTurn(async (): Promise<WakePhrase | "bad_sample" | "deleted"> => {
  const phrase = WAKE_PHRASES.find((one) => voiceOf(one) === voice);
  if (!phrase) return "deleted";
  if (pcm.byteLength < WAKE_SAMPLE_MIN_BYTES || pcm.byteLength > WAKE_SAMPLE_MAX_BYTES || pcm.byteLength % 2) return "bad_sample";
  const dir = await voiceDir(phrase);
  const mine = (await listSamples(dir)).filter((one) => one.kind === kind);
  const last = Number(mine.at(-1)?.id.split("-")[1] ?? 0);
  await writePrivate(dir, `${kind}-${Math.max(Date.now(), last + 1)}.pcm`, pcm);
  for (const { id } of mine.slice(0, Math.max(0, mine.length + 1 - WAKE_SAMPLES_MAX))) await fs.rm(path.join(dir, sampleFile(id)!), { force: true });
  return phrase;
});

export async function readWakeSample(phrase: WakePhrase, id: string): Promise<Buffer | null> {
  const file = sampleFile(id);
  return file ? fs.readFile(path.join(await voiceDir(phrase), file)).catch(() => null) : null;
}

/** `value.samples`: the ids of the recordings it was trained from. */
export const writeWakeCheck = (phrase: WakePhrase, value: unknown) => inTurn(async (): Promise<boolean> => {
  const check = parseWakeCheck(value, WAKE_FEATURES);
  if (!check) return false;
  const dir = await voiceDir(phrase);
  // Deleted while this browser was learning from them: nothing of them comes back, new recordings or not.
  const { samples } = value as { samples?: unknown };
  const kept = new Set<unknown>((await listSamples(dir)).map(({ id }) => id));
  if (!Array.isArray(samples) || !samples.length || !samples.every((id) => kept.has(id))) return false;
  await writePrivate(dir, "check.json", JSON.stringify(check));
  return true;
});

/** Every recording of this phrase and everything learned from them. Those of the other phrases stay. */
export const deleteWakeVoice = (phrase: WakePhrase) => inTurn(async () => {
  deletion = randomUUID();
  for (const dir of await voiceDirs(phrase)) await fs.rm(untraced(dir), { recursive: true, force: true });
});
