import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * GET /setup-api/embed/status on a cloud VM (TASK-3413): it says, in fields a
 * program reads, that no model on the box is offered there and why — and on a
 * physical box that it is, with the rest of the answer as before.
 */

const h = vi.hoisted(() => ({ cloudVm: false }));
vi.mock("@/lib/cloud-vm", () => ({ isCloudVm: async () => h.cloudVm }));
vi.mock("@/lib/embed-server", () => ({
  EMBED_UNIT: "clawbox-embed.service",
  getEmbedProvisioningStatus: async () => ({ installed: false, binaryAvailable: false, modelAvailable: false, modelBytes: null }),
  readActiveLocalEmbeddingModel: async () => ({ id: "qwen3-embedding-0.6b", quant: "Q8_0" }),
}));
vi.mock("@/lib/local-models", () => ({ readUnitState: async () => ({ present: false, active: false, failed: false }) }));
// The rows the gate draws: the real gate over this box's facts.
vi.mock("@/lib/local-embedding-model", async () => {
  const { gateLocalEmbeddingModel } = await import("@/lib/local-embedding-gating");
  return {
    localEmbeddingModelOptions: async () => (["qwen3-embedding-0.6b", "qwen3-embedding-4b"] as const).map((id) => ({
      id,
      ...gateLocalEmbeddingModel(id, { arch: "x64", jetson: false, gpu: null, cloudVm: h.cloudVm }),
    })),
  };
});

const SENTENCE = "Local memory search needs the real ClawBox. Here, memory search runs in the cloud with ClawBox AI.";

beforeEach(() => { h.cloudVm = false; });

async function status(): Promise<Record<string, unknown>> {
  const { GET } = await import("@/app/setup-api/embed/status/route");
  return (await GET()).json();
}

describe("GET /setup-api/embed/status", () => {
  it("says no model on the box is offered on a cloud VM, and why", async () => {
    h.cloudVm = true;
    const body = await status();
    expect(body).toMatchObject({ localOffered: false, reason: "cloud_vm", detail: SENTENCE, installed: false });
    expect(body.models).toEqual([
      expect.objectContaining({ id: "qwen3-embedding-0.6b", available: false, reason: "cloud_vm", detail: SENTENCE }),
      expect.objectContaining({ id: "qwen3-embedding-4b", available: false, reason: "cloud_vm", detail: SENTENCE }),
    ]);
  });

  it("offers it on a physical box, as before", async () => {
    const body = await status();
    expect(body).toMatchObject({ supported: true, localOffered: true, reason: null, detail: null, modelId: "qwen3-embedding-0.6b" });
    expect((body.models as { id: string; available: boolean }[]).find((m) => m.id === "qwen3-embedding-0.6b")?.available).toBe(true);
  });
});
