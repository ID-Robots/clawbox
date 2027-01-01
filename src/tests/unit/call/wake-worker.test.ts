import { afterEach, expect, it, vi } from "vitest";
import type { WakeWorkerAnswer, WakeWorkerRequest } from "@/lib/call/wake-worker";

vi.mock("onnxruntime-web/wasm", () => ({ env: { wasm: {} }, InferenceSession: { create: async () => ({}) } }));
vi.mock("@/lib/call/wake-detector", () => ({ createWakeDetector: () => ({ push: async () => ({ hit: false }), skip() {} }) }));

afterEach(() => { vi.unstubAllGlobals(); });

it("says that it hears at the first sound, once, and not for a microphone that only brings silence", async () => {
  const said: WakeWorkerAnswer[] = [];
  const worker = { onmessage: null as ((event: { data: WakeWorkerRequest }) => Promise<void>) | null, postMessage: (answer: WakeWorkerAnswer) => { said.push(answer); } };
  vi.stubGlobal("self", worker);
  vi.stubGlobal("fetch", async () => new Response(new Uint8Array(8)));
  await import("@/lib/call/wake-worker");
  await worker.onmessage!({ data: { t: "load", version: "1" } });
  const chunks = { onmessage: null as ((event: { data: Float32Array }) => Promise<void>) | null };
  await worker.onmessage!({ data: { t: "listen", chunks: chunks as unknown as MessagePort, check: null } });
  await chunks.onmessage!({ data: new Float32Array(1_280) });
  expect(said).toEqual([{ t: "loaded" }]);
  const sound = new Float32Array(1_280);
  sound[1_279] = -0.0001;
  await chunks.onmessage!({ data: sound });
  await chunks.onmessage!({ data: sound });
  expect(said).toEqual([{ t: "loaded" }, { t: "hearing" }]);
});
