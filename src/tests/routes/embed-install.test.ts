import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { resetBackgroundTasksForTests } from "@/lib/background-tasks";

/**
 * /setup-api/embed/install — the memory-search model's own two verbs.
 *
 * The POST already existed for the Memory Shard wizard; what is pinned here is
 * what Settings → Local AI added: `{force}` (a box whose copy is truncated has
 * no other repair that is not a terminal job) and the DELETE that gives the
 * disk back — which has to stop the unit first, because llama-server holds the
 * weights open and unlinking underneath it frees nothing until it exits.
 */

let modelPath: string;
const owner = { value: true };
vi.mock("@/lib/owner-session", () => ({ hasPersonSession: async () => owner.value }));
/** /etc/clawbox/cloud-vm.env says CLAWBOX_CLOUD_VM=1 (TASK-3413). */
const cloudVm = { value: false };
vi.mock("@/lib/cloud-vm", () => ({ isCloudVm: async () => cloudVm.value }));
/** What the gate says about the 4B on this box (TASK-2411). */
const gate4b = { value: { available: false, quant: null as string | null, reason: "jetson" as string | null, detail: "Qwen3-Embedding-4B does not fit on a Jetson Orin Nano Super." as string | null } };
vi.mock("@/lib/local-embedding-model", () => ({
  gateLocalModel: async () => gate4b.value,
  installedLocalEmbeddingVariant: async () => {
    const file = path.join(path.dirname(modelPath), "Qwen3-Embedding-4B-Q8_0.gguf");
    return fs.existsSync(file) ? { quant: "Q8_0", file: path.basename(file), bytes: fs.statSync(file).size } : null;
  },
}));

// The appliance: install.sh's `embed_model` is what fetches the default slot
// there. Pinned, because the runner may itself be an x86 PC with a record
// naming CLAWBOX_ROOT — whose default slot is fetched without a root step
// (TASK-2418, src/tests/unit/embed-install-task-x86.test.ts).
vi.mock("@/lib/x64-integration", () => ({ hasX64Install: () => false, hasX64DesktopIntegration: () => false }));

const followed = vi.fn(async () => ({ ok: true as boolean, error: undefined as string | undefined }));
vi.mock("@/lib/root-step-follow", () => ({ followRootStep: (...a: unknown[]) => followed(...(a as [])) }));

const stopped = vi.fn(async () => {});
vi.mock("@/lib/local-ai-runtime", () => ({ stopLocalAiProvider: (...a: unknown[]) => stopped(...(a as [])) }));

vi.mock("@/lib/embed-server", () => ({
  getEmbedLaunchSpec: () => ({ modelPath }),
  getEmbedModelDir: () => path.dirname(modelPath),
  readActiveLocalEmbeddingModel: async () => ({ id: "qwen3-embedding-0.6b", quant: "Q8_0" }),

  getEmbedProvisioningStatus: async () => {
    const present = fs.existsSync(modelPath);
    return { installed: present, modelAvailable: present, binaryAvailable: true, modelBytes: present ? fs.statSync(modelPath).size : null };
  },
}));

async function load() {
  vi.resetModules();
  return import("@/app/setup-api/embed/install/route");
}

async function readStream(res: Response): Promise<Record<string, unknown>[]> {
  return (await res.text()).split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-embed-"));
  modelPath = path.join(dir, "qwen3-embedding.gguf");
  owner.value = true;
  cloudVm.value = false;
  gate4b.value = { available: false, quant: null, reason: "jetson", detail: "Qwen3-Embedding-4B does not fit on a Jetson Orin Nano Super." };
  followed.mockReset().mockResolvedValue({ ok: true, error: undefined });
  stopped.mockClear();
  resetBackgroundTasksForTests();
});

afterEach(() => {
  resetBackgroundTasksForTests();
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = (body?: unknown) => new Request("http://localhost/x", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});
/** Where "Download again" keeps the old copy: beside the models directory. */
const aside = () => path.join(path.dirname(path.dirname(modelPath)), `${path.basename(modelPath)}.previous`);

describe("POST", () => {
  it("does not spend a root unit on a model that is already here", async () => {
    fs.writeFileSync(modelPath, "weights");
    const { POST } = await load();
    const lines = await readStream(await POST(new Request("http://localhost/x", { method: "POST" })));

    expect(followed).not.toHaveBeenCalled();
    expect(lines.at(-1)).toMatchObject({ success: true });
  });

  it("runs the step again when the owner asked for it", async () => {
    fs.writeFileSync(modelPath, "truncated");
    const { POST } = await load();
    const res = await POST(new Request("http://localhost/x", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ force: true }),
    }));
    await readStream(res);

    expect(followed).toHaveBeenCalledWith("embed_model", expect.anything());
  });

  it("fetches when the model is absent", async () => {
    const { POST } = await load();
    await readStream(await POST(new Request("http://localhost/x", { method: "POST" })));
    expect(followed).toHaveBeenCalledWith("embed_model", expect.anything());
  });

  it("does not call a step that left no model a success", async () => {
    // install.sh's step exits 0 when the Hugging Face CLI is missing; the
    // stream used to close {success} over a box with no model.
    const { POST } = await load();
    const lines = await readStream(await POST(post()));
    expect(lines.at(-1)).toMatchObject({ error: expect.stringContaining("not on this box") });
    expect(lines.at(-1)?.success).toBeUndefined();
  });

  it("closes {success} once the step has put the model on the box, and names the task first", async () => {
    followed.mockImplementation(async () => {
      fs.writeFileSync(modelPath, "weights");
      return { ok: true, error: undefined };
    });
    const { POST } = await load();
    const lines = await readStream(await POST(post()));
    expect(lines[0]).toMatchObject({ taskId: expect.any(String), kind: "embed-model-download" });
    expect(lines.at(-1)).toMatchObject({ success: true, status: "The memory-search model is on this box." });
  });

  it("moves the old copy aside for Download again, and puts it back when the new one never arrives", async () => {
    fs.writeFileSync(modelPath, "truncated");
    let sawAside = false;
    followed.mockImplementation(async () => {
      // The step answers "already cached" for any file at the path: it must not see one.
      sawAside = !fs.existsSync(modelPath) && fs.existsSync(aside());
      return { ok: false, error: "Error: failed to download the memory-search model" };
    });
    const { POST } = await load();
    const lines = await readStream(await POST(post({ force: true })));

    expect(sawAside).toBe(true);
    expect(lines.at(-1)).toMatchObject({ error: "Error: failed to download the memory-search model" });
    expect(fs.readFileSync(modelPath, "utf-8")).toBe("truncated");
    expect(fs.existsSync(aside())).toBe(false);
    expect(stopped).not.toHaveBeenCalled();
  });

  it("replaces the copy on Download again, drops the old one and stops the embedder holding it", async () => {
    fs.writeFileSync(modelPath, "truncated");
    followed.mockImplementation(async () => {
      fs.writeFileSync(modelPath, "fresh weights");
      return { ok: true, error: undefined };
    });
    const { POST } = await load();
    const lines = await readStream(await POST(post({ force: true })));

    expect(lines.at(-1)).toMatchObject({ success: true });
    expect(fs.readFileSync(modelPath, "utf-8")).toBe("fresh weights");
    expect(fs.existsSync(aside())).toBe(false);
    expect(stopped).toHaveBeenCalledWith("embed");
  });

  it("puts back a copy a download that died left aside, before deciding anything", async () => {
    fs.writeFileSync(aside(), "the old copy");
    followed.mockImplementation(async () => ({ ok: true, error: undefined }));
    const { POST } = await load();
    const lines = await readStream(await POST(post()));
    expect(fs.readFileSync(modelPath, "utf-8")).toBe("the old copy");
    expect(lines.at(-1)).toMatchObject({ success: true });
  });

  it("runs on when the stream that started it goes, and a second POST follows the same download", async () => {
    let release!: () => void;
    followed.mockImplementation(() => new Promise((resolve) => {
      release = () => {
        fs.writeFileSync(modelPath, "weights");
        resolve({ ok: true, error: undefined });
      };
    }));
    const { POST, DELETE } = await load();
    const first = await POST(post());
    const reader = first.body!.getReader();
    const firstLine = JSON.parse(new TextDecoder().decode((await reader.read()).value).split("\n")[0]);
    await reader.cancel();
    await new Promise((r) => setImmediate(r));

    const busy = await DELETE(new Request("http://localhost/setup-api/embed/install", { method: "DELETE" }));
    expect(busy.status).toBe(409);
    expect(await busy.json()).toMatchObject({ code: "busy", taskId: firstLine.taskId });

    const second = await POST(post());
    await vi.waitFor(() => expect(followed).toHaveBeenCalled());
    release();
    const lines = await readStream(second);
    expect(lines[0].taskId).toBe(firstLine.taskId);
    expect(lines.at(-1)).toMatchObject({ success: true, taskId: firstLine.taskId });
    expect(followed).toHaveBeenCalledTimes(1);
  });
});

describe("which model (TASK-2411)", () => {
  it("refuses a model that is not in the catalog", async () => {
    const { POST } = await load();
    const res = await POST(post({ model: "qwen3-embedding-8b" }));
    expect(res.status).toBe(400);
    expect(followed).not.toHaveBeenCalled();
  });

  it("refuses to fetch the 4B where this box cannot run it, with the gate's reason", async () => {
    const { POST } = await load();
    const res = await POST(post({ model: "qwen3-embedding-4b" }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ kind: "local_model_unavailable", reason: "jetson" });
    expect(followed).not.toHaveBeenCalled();
  });

  it("answers at once for a 4B copy that is already here, without a root step", async () => {
    fs.writeFileSync(path.join(dir, "Qwen3-Embedding-4B-Q8_0.gguf"), "x");
    const { POST } = await load();
    const lines = await readStream(await POST(post({ model: "qwen3-embedding-4b" })));
    expect(lines.at(-1)).toMatchObject({ success: true });
    expect(followed).not.toHaveBeenCalled();
  });

  it("removes the 4B's files on ?model= without stopping the embedder that runs the 0.6B", async () => {
    fs.writeFileSync(path.join(dir, "Qwen3-Embedding-4B-Q8_0.gguf"), "x".repeat(10));
    fs.writeFileSync(path.join(dir, "Qwen3-Embedding-4B-Q4_K_M.gguf.part"), "x".repeat(5));
    fs.writeFileSync(modelPath, "0.6b");
    const { DELETE } = await load();
    const res = await DELETE(new Request("http://localhost/setup-api/embed/install?model=qwen3-embedding-4b", { method: "DELETE" }));
    expect(res.status).toBe(200);
    expect((await res.json()).freedBytes).toBe(15);
    expect(fs.existsSync(path.join(dir, "Qwen3-Embedding-4B-Q8_0.gguf"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "Qwen3-Embedding-4B-Q4_K_M.gguf.part"))).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(true);
    expect(stopped).not.toHaveBeenCalled();
  });

  it("refuses ?model= for an id that is not in the catalog", async () => {
    const { DELETE } = await load();
    const res = await DELETE(new Request("http://localhost/setup-api/embed/install?model=..%2Fconfig", { method: "DELETE" }));
    expect(res.status).toBe(400);
  });
});

describe("on a cloud VM (TASK-3413)", () => {
  const SENTENCE = "Local memory search needs the real ClawBox. Here, memory search runs in the cloud with ClawBox AI.";

  for (const [what, body] of [
    ["the model the box is set to (no body)", undefined],
    ["the 0.6B, Download again included", { model: "qwen3-embedding-0.6b", force: true }],
    ["the 4B", { model: "qwen3-embedding-4b" }],
  ] as const) {
    it(`refuses ${what} with the reason and the sentence, and starts nothing`, async () => {
      cloudVm.value = true;
      const { POST } = await load();
      const res = await POST(post(body));
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: SENTENCE, kind: "local_model_unavailable", reason: "cloud_vm" });
      // No background task, so no root step: nothing was fetched or written.
      const { liveBackgroundTask } = await import("@/lib/background-tasks");
      expect(liveBackgroundTask("embed-model")).toBeNull();
      expect(followed).not.toHaveBeenCalled();
      expect(fs.readdirSync(dir)).toEqual([]);
    });
  }

  it("still answers the owner and same-origin checks first", async () => {
    cloudVm.value = true;
    const { POST } = await load();
    owner.value = false;
    expect((await POST(post())).status).toBe(403);
    owner.value = true;
    const cross = new Request("http://localhost/x", { method: "POST", headers: { Origin: "http://evil.example" } });
    expect((await POST(cross)).status).toBe(403);
  });

  it("fetches as before on a physical box", async () => {
    cloudVm.value = false;
    const { POST } = await load();
    await readStream(await POST(post()));
    expect(followed).toHaveBeenCalledWith("embed_model", expect.anything());
  });

  it("still takes a copy back off the disk", async () => {
    cloudVm.value = true;
    fs.writeFileSync(modelPath, "weights");
    const { DELETE } = await load();
    const res = await DELETE(new Request("http://localhost/setup-api/embed/install", { method: "DELETE" }));
    expect(res.status).toBe(200);
    expect(fs.existsSync(modelPath)).toBe(false);
  });
});

describe("DELETE", () => {
  function del(headers: Record<string, string> = {}): Request {
    return new Request("http://localhost/setup-api/embed/install", { method: "DELETE", headers });
  }

  it("stops the engine before it unlinks, and says how much came back", async () => {
    fs.writeFileSync(modelPath, "x".repeat(4096));
    const { DELETE } = await load();
    const res = await DELETE(del());
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.freedBytes).toBe(4096);
    expect(body.installed).toBe(false);
    expect(stopped).toHaveBeenCalledWith("embed");
    expect(fs.existsSync(modelPath)).toBe(false);
  });

  it("drops a copy a dead Download again left aside, so it is not put back later", async () => {
    fs.writeFileSync(modelPath, "weights");
    fs.writeFileSync(aside(), "old");
    const { DELETE } = await load();
    expect((await DELETE(del())).status).toBe(200);
    expect(fs.existsSync(aside())).toBe(false);
  });

  it("drops a part an x86 PC's fetch left, so the next download does not resume it, and counts it", async () => {
    fs.writeFileSync(modelPath, "weights");
    const part = path.join(dir, "Qwen3-Embedding-0.6B-Q8_0.gguf.part");
    fs.writeFileSync(part, "half");
    const { DELETE } = await load();
    const res = await DELETE(del());
    expect(res.status).toBe(200);
    expect((await res.json()).freedBytes).toBe("weights".length + "half".length);
    expect(fs.existsSync(part)).toBe(false);
    expect(fs.existsSync(modelPath)).toBe(false);
  });

  it("removes a part that is all there is, and says so rather than 'not on this box'", async () => {
    const part = path.join(dir, "Qwen3-Embedding-0.6B-Q8_0.gguf.part");
    fs.writeFileSync(part, "half");
    const { DELETE } = await load();
    const res = await DELETE(del());
    expect(res.status).toBe(200);
    expect((await res.json()).freedBytes).toBe("half".length);
    expect(fs.existsSync(part)).toBe(false);
    // Nothing was running it: the embedder is left alone.
    expect(stopped).not.toHaveBeenCalled();
  });

  it("leaves a part alone while a download started meanwhile owns it", async () => {
    fs.writeFileSync(modelPath, "weights");
    const part = path.join(dir, "Qwen3-Embedding-0.6B-Q8_0.gguf.part");
    fs.writeFileSync(part, "half");
    const { DELETE } = await load();
    // The route's own registry, imported after its module reset.
    const { startBackgroundTask } = await import("@/lib/background-tasks");
    // The download starts from another tab while the embedder is being stopped.
    stopped.mockImplementationOnce(async () => {
      startBackgroundTask({
        kind: "embed-model-download", group: "embed-model", title: "t", label: "l", meta: {}, status: "s",
        run: () => new Promise(() => {}),
      });
    });
    const res = await DELETE(del());
    expect(res.status).toBe(409);
    expect(fs.existsSync(part)).toBe(true);
    expect(fs.existsSync(modelPath)).toBe(true);
  });

  it("answers 404 when there is nothing to remove, and touches the engine either way not at all", async () => {
    const { DELETE } = await load();
    const res = await DELETE(del());

    expect(res.status).toBe(404);
    expect((await res.json()).code).toBe("not_found");
    expect(stopped).not.toHaveBeenCalled();
  });

  it("refuses the MCP bearer and another site's page", async () => {
    fs.writeFileSync(modelPath, "weights");
    const { DELETE } = await load();

    owner.value = false;
    expect((await DELETE(del())).status).toBe(403);

    owner.value = true;
    expect((await DELETE(del({ Origin: "http://evil.example" }))).status).toBe(403);
    expect(fs.existsSync(modelPath)).toBe(true);
  });
});
