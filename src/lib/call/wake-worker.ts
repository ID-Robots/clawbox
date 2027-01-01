import * as ort from "onnxruntime-web/wasm";
import type { WakeCheck } from "./wake-check";
import { createWakeDetector, toPcm, trainFromRecordings, type WakeModels } from "./wake-detector";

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
  | { t: "load"; version: string }
  | { t: "listen"; chunks: MessagePort; check: WakeCheck | null }
  | { t: "train"; phrase: ArrayBuffer[]; other: ArrayBuffer[] };
export type WakeWorkerAnswer =
  | { t: "loaded" }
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

async function loadModels(version: string): Promise<WakeModels> {
  ort.env.wasm.numThreads = 1;
  const load = async (which: string) => {
    const res = await fetch(`/setup-api/call/wake-word?model=${which}&v=${encodeURIComponent(version)}`);
    if (!res.ok) throw new Error(`model ${res.status}`);
    const session = await ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ["wasm"] });
    return async (data: Float32Array, dims: number[]) => {
      const out = await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", data, dims) });
      return out[session.outputNames[0]].data as Float32Array;
    };
  };
  const [mel, embed, word] = [await load("mel"), await load("embedding"), await load("word")];
  return {
    mel: (samples) => mel(samples, [1, samples.length]),
    embed: (frames) => embed(frames, [1, 76, 32, 1]),
    word: async (features) => (await word(features, [1, 16, 96]))[0],
  };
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
      models = await loadModels(data.version);
      worker.postMessage({ t: "loaded" });
    } else if (models && data.t === "listen") {
      listen(models, data);
    } else if (models && data.t === "train") {
      worker.postMessage({ t: "trained", check: await trainFromRecordings(models, data.phrase, data.other) });
    }
  } catch {
    worker.postMessage({ t: "failed" });
  }
};
