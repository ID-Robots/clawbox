import { createHash, randomUUID } from "crypto";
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
/** Set for good: the desktop no longer offers to set the voice up (`WakeWordSetup.tsx`), on any browser and after an update. */
export const WAKE_SETUP_KEY = "call_wake_setup_over";

const MODELS = path.join(CONFIG_ROOT, "config", "wake-word");
/** The files as they are shipped. A damaged one may still load, run and answer nonsense. */
export const WAKE_MODEL_SHA256: Record<string, string> = {
  "hey_jarvis.onnx": "0e025e969884bee57f1ad355dd0d1858803f147b890f0d2472489fec4a00fabf",
  "hey_mycroft.onnx": "0411e72f52914400deb23d1816f3ca567f54ef7ef2d82b31cad8872866816ecd",
  "hey_rhasspy.onnx": "1327d76deff084b6abb94b3d3e7c65d665b82c82e6c148a9bf251f0a89b76387",
  "melspectrogram.onnx": "e67e26ab4af7b0b87381a6a780ed64740ab7a390aa8e200499494cdc2bab5f7c",
  "speech_embedding.onnx": "2eccd562a5c4b291f7245071f67b9a4adfec2969551ce55337b902c023b4d1c6",
};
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
  /** Changes with the phrase's model files, so a browser may keep them until then; null when one of them is missing or damaged. */
  version: string | null;
  /** Each phrase has its own, and another one after every delete of its recordings: a recording made before that is not taken after it. */
  voice: string;
  samples: { id: string; kind: WakeSampleKind }[];
  check: WakeCheck | null;
  /** In the answer about the owner's own phrase: the desktop may offer to set the voice up. */
  setup?: boolean;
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

const modelFile = (phrase: WakePhrase, which: WakeModelFile) =>
  `${which === "mel" ? "melspectrogram" : which === "embedding" ? "speech_embedding" : fileOf(phrase)}.onnx`;

/** Null for a file that is missing, and for one that is not as it was shipped. */
export async function readWakeModel(phrase: WakePhrase, which: WakeModelFile): Promise<Buffer | null> {
  const file = modelFile(phrase, which);
  const bytes = await fs.readFile(path.join(MODELS, file)).catch(() => null);
  return bytes && createHash("sha256").update(bytes).digest("hex") === WAKE_MODEL_SHA256[file] ? bytes : null;
}

/** The size and time each file had when it was last found whole: a page that listens asks every minute, and only a changed file is read again for it. */
const whole = new Map<string, string>();
async function modelVersion(phrase: WakePhrase, which: WakeModelFile, afresh: boolean): Promise<string | null> {
  const file = modelFile(phrase, which);
  const stat = await fs.stat(path.join(MODELS, file)).catch(() => null);
  if (!stat) return null;
  const version = `${stat.size}-${Math.round(stat.mtimeMs)}`;
  if (!afresh && whole.get(file) === version) return version;
  if (!(await readWakeModel(phrase, which))) return null;
  whole.set(file, version);
  return version;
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

/** The last delete of each phrase. A restart of the box counts as one, too: that recording is made again. */
const deletions = new Map<WakePhrase, string>(WAKE_PHRASES.map((phrase) => [phrase, randomUUID()]));
const voiceOf = (phrase: WakePhrase) => `${deletions.get(phrase)}.${phrase}`;

const readCheck = (dir: string) =>
  fs.readFile(path.join(dir, "check.json"), "utf8").then((text) => parseWakeCheck(JSON.parse(text), WAKE_FEATURES)).catch(() => null);

/** Not once the owner has dismissed it or listens, and not where a voice is or was trained, for whichever phrase. */
export async function offersWakeSetup(): Promise<boolean> {
  if (await get(WAKE_SETUP_KEY)) return false;
  return (await Promise.all(WAKE_PHRASES.map(async (phrase) => readCheck(await voiceDir(phrase))))).every((check) => !check);
}
export const endWakeSetup = () => set(WAKE_SETUP_KEY, true);

/** `afresh`: the models are read and hashed again, whatever their size and time say. */
export async function readWakeStatus(phrase: WakePhrase, afresh = false): Promise<WakeStatus> {
  const versions = await Promise.all(WAKE_MODEL_FILES.map((which) => modelVersion(phrase, which, afresh)));
  const dir = await voiceDir(phrase);
  return {
    phrase,
    version: versions.includes(null) ? null : versions.join("."),
    voice: voiceOf(phrase),
    samples: await listSamples(dir),
    check: await readCheck(dir),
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
  // The training is saved either way, and stands for it while it is there.
  await endWakeSetup().catch(() => {});
  return true;
});

/** Every recording of this phrase and everything learned from them. Those of the other phrases stay. */
export const deleteWakeVoice = (phrase: WakePhrase) => inTurn(async () => {
  deletions.set(phrase, randomUUID());
  // From before the box kept it: a voice that was trained is not offered again.
  if (await readCheck(await voiceDir(phrase))) await endWakeSetup().catch(() => {});
  for (const dir of await voiceDirs(phrase)) await fs.rm(untraced(dir), { recursive: true, force: true });
});
