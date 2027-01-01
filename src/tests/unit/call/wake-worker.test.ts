import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WakeWorkerAnswer, WakeWorkerRequest } from "@/lib/call/wake-worker";

/** What a model file holds here: "ok", "damaged" (it does not load), "broken" (it loads and does not run) or "nonsense" (it runs and answers no number). */
let files: Record<string, string | number>;
vi.mock("onnxruntime-web/wasm", () => ({
  env: { wasm: {} },
  Tensor: class {},
  InferenceSession: { create: async (bytes: Uint8Array) => {
    const held = new TextDecoder().decode(bytes);
    if (held === "damaged") throw new Error("protobuf parsing failed");
    return { inputNames: ["in"], outputNames: ["out"], run: async () => { if (held === "broken") throw new Error("shape"); return { out: { data: new Float32Array(1).fill(held === "nonsense" ? NaN : 0) } }; } };
  } },
}));
vi.mock("@/lib/call/wake-detector", () => ({ WAKE_FEATURES: 1_536, createWakeDetector: () => ({ push: async () => ({ hit: false }), skip() {} }) }));

const said: WakeWorkerAnswer[] = [];
const worker = { onmessage: null as ((event: { data: WakeWorkerRequest }) => Promise<void>) | null, postMessage: (answer: WakeWorkerAnswer) => { said.push(answer); } };
const asked: URLSearchParams[] = [];
beforeEach(async () => {
  files = { mel: "ok", embedding: "ok", word: "ok" };
  said.length = asked.length = 0;
  vi.stubGlobal("self", worker);
  vi.stubGlobal("fetch", async (url: string) => {
    const query = new URL(url, "https://box.example").searchParams;
    asked.push(query);
    const held = files[query.get("model")!];
    return typeof held === "number" ? new Response(null, { status: held }) : new Response(held);
  });
  await import("@/lib/call/wake-worker");
});
afterEach(() => { vi.unstubAllGlobals(); });
const load = () => worker.onmessage!({ data: { t: "load", phrase: "Hey Jarvis", version: "1" } });

it("says that it hears at the first sound, once, and not for a microphone that only brings silence", async () => {
  await load();
  const chunks = { onmessage: null as ((event: { data: Float32Array }) => Promise<void>) | null };
  await worker.onmessage!({ data: { t: "listen", chunks: chunks as unknown as MessagePort, check: null } });
  await chunks.onmessage!({ data: new Float32Array(1_280) });
  expect(said).toEqual([{ t: "loaded" }]);
  const sound = new Float32Array(1_280);
  sound[1_279] = -0.0001;
  await chunks.onmessage!({ data: sound });
  await chunks.onmessage!({ data: sound });
  expect(said).toEqual([{ t: "loaded" }, { t: "hearing" }]);
  expect(asked.map((query) => query.get("phrase"))).toEqual(["Hey Jarvis", "Hey Jarvis", "Hey Jarvis"]);
});

it.each(["mel", "embedding", "word"])("with %s missing, damaged, not running or answering nonsense it is not ready, and is once that is mended", async (which) => {
  for (const held of [404, "damaged", "broken", "nonsense"]) {
    files[which] = held;
    await load();
    expect(said.splice(0), String(held)).toEqual([{ t: "no_model" }]);
  }
  files[which] = "ok";
  await load();
  expect(said).toEqual([{ t: "loaded" }]);
});

it("does not call it a damaged file when the box does not answer", async () => {
  files.mel = 502;
  await load();
  expect(said).toEqual([{ t: "failed" }]);
});
