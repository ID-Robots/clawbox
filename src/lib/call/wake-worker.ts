import * as ort from "onnxruntime-web/wasm";
import type { WakeCheck } from "./wake-check";
import { createWakeDetector, toPcm, trainFromRecordings, WAKE_FEATURES, type WakeModels } from "./wake-detector";
import type { WakePhrase } from "./wake-phrases";

/**
 * The models, away from the page's own thread (`onnxruntime-web`, on the CPU,
 * one thread: no page here is cross-origin isolated, and one is enough). Its
 * script is the only place where WebAssembly may run: next.config.ts.
 *
 * Sound comes in from the microphone and stays here. What leaves is "that was
 * the phrase", with the three seconds it was heard in, which the page keeps in
 * memory in case the owner says it was a mistake.
 */

export type WakeWorkerRequest =
  | { t: "load"; phrase: WakePhrase; version: string }
  | { t: "listen"; chunks: MessagePort; check: WakeCheck | null }
  | { t: "train"; phrase: ArrayBuffer[]; other: ArrayBuffer[] };
export type WakeWorkerAnswer =
  /** All three have answered once. */
  | { t: "loaded" }
  /** One of them is missing on the box, or is not a model that runs. */
  | { t: "no_model" }
  /** Sound arrives. Said once. */
  | { t: "hearing" }
  | { t: "heard"; pcm: ArrayBuffer }
  | { t: "trained"; check: WakeCheck | null }
  | { t: "failed" };

/** What is kept of the sound that set it off. */
const CLIP_CHUNKS = 40;
/** Behind by more than this, the oldest sound is let go: late is as good as missed. */
const BACKLOG_CHUNKS = 50;

const worker = self as unknown as { onmessage: ((event: MessageEvent<WakeWorkerRequest>) => Promise<void>) | null; postMessage(answer: WakeWorkerAnswer, transfer?: Transferable[]): void };

/** Null where one is missing. A box that does not answer throws: that is over by itself. */
async function fetchModels(phrase: WakePhrase, version: string): Promise<Uint8Array[] | null> {
  const files: Uint8Array[] = [];
  for (const which of ["mel", "embedding", "word"]) {
    const res = await fetch(`/setup-api/call/wake-word?${new URLSearchParams({ model: which, phrase, v: version })}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`model ${res.status}`);
    files.push(new Uint8Array(await res.arrayBuffer()));
  }
  return files;
}

async function startModels(files: Uint8Array[]): Promise<WakeModels> {
  ort.env.wasm.numThreads = 1;
  const start = async (file: Uint8Array) => {
    const session = await ort.InferenceSession.create(file, { executionProviders: ["wasm"] });
    return async (data: Float32Array, dims: number[]) => {
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", data, dims) });
      return out[session.outputNames[0]].data as Float32Array;
    };
  };
  const [mel, embed, word] = [await start(files[0]), await start(files[1]), await start(files[2])];
  const models: WakeModels = {
    mel: (samples) => mel(samples, [1, samples.length]),
    embed: (frames) => embed(frames, [1, 76, 32, 1]),
    word: async (features) => (await word(features, [1, 16, 96]))[0],
  };
  // A damaged one may load and fail at the first sound, when the page already says that it listens: it throws, or what it answers is no number.
  const first = [...await models.mel(new Float32Array(1_760)), ...await models.embed(new Float32Array(76 * 32)), await models.word(new Float32Array(WAKE_FEATURES))];
  if (!first.every(Number.isFinite)) throw new Error("not a number");
  return models;
}

function listen(models: WakeModels, { chunks, check }: Extract<WakeWorkerRequest, { t: "listen" }>) {
  const detector = createWakeDetector(models, { check });
  const waiting: Float32Array[] = [];
  const recent: Float32Array[] = [];
  let busy = false;
  let hearing = false;
  let heard = false;
  let skipped = false;
  chunks.onmessage = async (event: MessageEvent<Float32Array>) => {
    // A microphone that is still waking up, or is muted, brings nothing but zeros.
    if (!hearing && event.data.some((x) => x !== 0)) {
      hearing = true;
      worker.postMessage({ t: "hearing" });
    }
    waiting.push(event.data);
    if (waiting.length > BACKLOG_CHUNKS) {
      waiting.shift();
      skipped = true;
    }
    if (busy || heard) return;
    busy = true;
    try {
      for (let chunk = waiting.shift(); chunk && !heard; chunk = waiting.shift()) {
        if (skipped) {
          skipped = false;
          detector.skip();
          recent.length = 0;
        }
        recent.push(chunk);
        if (recent.length > CLIP_CHUNKS) recent.shift();
        // Once per phrase: the page takes the microphone away and asks again when it wants to.
        heard = (await detector.push(chunk)).hit;
      }
      if (heard) {
        const pcm = toPcm(recent);
        worker.postMessage({ t: "heard", pcm }, [pcm]);
      }
    } catch {
      heard = true;
      worker.postMessage({ t: "failed" });
    }
    busy = false;
  };
}

let models: WakeModels | null = null;
worker.onmessage = async ({ data }) => {
  try {
    if (data.t === "load") {
      const files = await fetchModels(data.phrase, data.version);
      models = files && await startModels(files).catch(() => null);
      worker.postMessage({ t: models ? "loaded" : "no_model" });
    } else if (models && data.t === "listen") {
      listen(models, data);
    } else if (models && data.t === "train") {
      worker.postMessage({ t: "trained", check: await trainFromRecordings(models, data.phrase, data.other) });
    }
  } catch {
    worker.postMessage({ t: "failed" });
  }
};
