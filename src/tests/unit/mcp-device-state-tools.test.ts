/**
 * TASK-899 — three reads the on-box agent had no tool for:
 * `memory_shard_status`, `local_ai_status` and `clawbox_ai_usage`.
 *
 * All three are registered on every box, both editions, and answer every state
 * the device can be in — off, unlinked, not installed, refused by the portal —
 * as an ANSWER rather than an error, because that is exactly the box the agent
 * needs them on and an error there only feeds Hermes' circuit breaker. They
 * only read: installing an engine and changing the plan stay the owner's. The
 * Memory Shard tools that DO start work — passes, folders, the provider — are
 * covered in mcp-memory-shard-tools.test.ts; here the status says which pass
 * the assistant may start itself and which waits for the owner's yes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { apiGet, apiTry } = vi.hoisted(() => ({ apiGet: vi.fn(), apiTry: vi.fn() }));
// The install edition the memory tools read, set by the test that needs another one.
const { installed } = vi.hoisted(() => ({ installed: { edition: "openclaw" as "openclaw" | "hermes" | "dual" } }));
vi.mock("../../../mcp/lib/edition", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../mcp/lib/edition")>(),
  installEdition: () => installed.edition,
}));

vi.mock("../../../mcp/lib/api", async () => ({
  apiGet: (...a: unknown[]) => apiGet(...a),
  apiPost: vi.fn(),
  apiTry: (...a: unknown[]) => apiTry(...a),
  API_BASE: "http://127.0.0.1:80",
  CLAWBOX_ROOT: "/home/clawbox/clawbox",
}));

import { captureRegistrar } from "../helpers/mcp-registrar";
import { registerMemoryTools } from "../../../mcp/tools/memory";
import { registerLocalAiTools } from "../../../mcp/tools/local-ai";
import { registerAiTools } from "../../../mcp/tools/ai";
import type { McpContext } from "../../../mcp/lib/context";
import { BANNED_DESCRIPTION_RE, MAX_DESCRIPTION_CHARS } from "../../../mcp/lib/register";

function harness(edition: "openclaw" | "hermes") {
  const h = captureRegistrar(edition);
  registerMemoryTools(h.reg);
  registerLocalAiTools(h.reg);
  registerAiTools(h.reg, { canGenerateImages: true, providers: [] } as unknown as McpContext);
  return h;
}

beforeEach(() => {
  apiGet.mockReset();
  apiTry.mockReset();
});

describe("registration", () => {
  it("offers all three on both editions, read-only, inside the contract", () => {
    for (const edition of ["openclaw", "hermes"] as const) {
      const h = harness(edition);
      for (const name of ["memory_shard_status", "local_ai_status", "clawbox_ai_usage"]) {
        const tool = h.get(name);
        expect(tool.opts.readOnly).toBe(true);
        expect(tool.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
        expect(tool.description).not.toMatch(BANNED_DESCRIPTION_RE);
      }
    }
  });

  it("points at memory_shard_search only where it is registered", () => {
    expect(harness("hermes").get("memory_shard_status").description).toMatch(/memory_shard_search/);
    expect(harness("openclaw").get("memory_shard_status").description).not.toMatch(/memory_shard_search/);
  });

  it("offers no tool that installs an engine or changes the plan", () => {
    for (const edition of ["openclaw", "hermes"] as const) {
      const names = harness(edition).names();
      expect(names.some((n) => /install|plan|credit/.test(n))).toBe(false);
    }
  });
});

const MEMORY = {
  available: true,
  provider: "local",
  model: "embeddinggemma",
  location: "local",
  health: "healthy",
  semanticAvailable: true,
  indexIdentity: "valid",
  enabled: true,
  setupComplete: true,
  planGate: { satisfied: true, plan: "pro", message: "" },
  sourceCount: 2,
  files: 120,
  chunks: 3400,
  pendingFiles: 0,
  failedItems: 1,
  dirty: false,
  error: "",
  errorCode: "",
  run: { status: "succeeded", mode: "incremental", trigger: "schedule", startedAtMs: 1, finishedAtMs: Date.UTC(2026, 8, 18, 3, 12), durationMs: 5, errorCode: "", progress: null },
  schedule: { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 },
  nextRunAtMs: Date.UTC(2026, 8, 19, 3, 0),
};

describe("memory_shard_status", () => {
  it("reports the index, the last pass and the schedule, and which passes are the assistant's to start", async () => {
    apiGet.mockResolvedValue(MEMORY);
    const out = await harness("openclaw").call("memory_shard_status", {});
    expect(out.isError).toBe(false);
    if (out.isError) return;
    expect(apiGet).toHaveBeenCalledWith("/setup-api/clawkeep/memory", expect.objectContaining({ timeoutMs: 30_000 }));
    const s = JSON.parse(out.text) as Record<string, unknown>;
    expect(s).toMatchObject({
      switched_on: true,
      health: "healthy",
      searchable: true,
      folders: 2,
      files_indexed: 120,
      chunks: 3400,
      files_failed: 1,
      indexing: { last_pass: "succeeded", finished: "2026-09-18 03:12 UTC" },
      schedule: "every day at 03:00 (box time)",
      next_scheduled_pass: "2026-09-19 03:00 UTC",
    });
    expect(String(s.guidance)).toMatch(/You may run incremental indexing passes on your own/);
    expect(String(s.guidance)).toMatch(/A full re-embed, a provider change and a reset need the owner's go/);
    expect(String(s.guidance)).toMatch(/confirm: true/);
    expect(String(s.guidance)).not.toMatch(/memory_shard_search/);
  });

  it("says in plain words why the last pass failed, beside its code", async () => {
    // TASK-2431: a pass the stall watchdog ended. The code alone ("stalled")
    // left the assistant to guess what had happened to it.
    apiGet.mockResolvedValue({
      ...MEMORY,
      run: {
        ...MEMORY.run, status: "failed", mode: "full",
        error: "Indexing made no progress for a long time and was stopped. Run it again.", errorCode: "stalled",
      },
    });
    const out = await harness("hermes").call("memory_shard_status", {});
    expect(out.isError).toBe(false);
    if (out.isError) return;
    expect((JSON.parse(out.text) as Record<string, unknown>).indexing).toMatchObject({
      last_pass: "failed",
      mode: "full",
      problem: "stalled",
      problem_text: "Indexing made no progress for a long time and was stopped. Run it again.",
    });
  });

  it("gives a running pass's progress as files, chunks and a percentage", async () => {
    apiGet.mockResolvedValue({
      ...MEMORY,
      run: { status: "running", mode: "full", startedAtMs: Date.UTC(2026, 8, 18, 9, 0), progress: { filesDone: 30, filesTotal: 120, chunks: 800 } },
    });
    const out = await harness("hermes").call("memory_shard_status", {});
    if (out.isError) throw new Error("expected a status");
    const s = JSON.parse(out.text) as { indexing: Record<string, unknown>; guidance: string };
    expect(s.indexing).toMatchObject({ now: "running", mode: "full", progress: "30 of 120 files (25%); 800 chunks in the index so far" });
    expect(s.guidance).toMatch(/do not check again in a loop/);
    expect(s.guidance).toMatch(/memory_shard_search/);
  });

  it("says a pass is still scanning rather than claiming 0%", async () => {
    apiGet.mockResolvedValue({ ...MEMORY, run: { status: "running", progress: { filesDone: 0, filesTotal: 0, chunks: 0 } } });
    const out = await harness("openclaw").call("memory_shard_status", {});
    if (out.isError) throw new Error("expected a status");
    expect(out.text).toMatch(/still scanning the folders/);
    expect(out.text).not.toMatch(/0%/);
  });

  it("answers a switched-off box as an answer, with the owner's switch", async () => {
    apiGet.mockResolvedValue({ ...MEMORY, enabled: false, run: { status: "idle" } });
    const out = await harness("hermes").call("memory_shard_status", {});
    expect(out.isError).toBe(false);
    if (out.isError) return;
    expect(out.text).toMatch(/switched OFF/);
    expect(out.text).not.toMatch(/Search the indexed documents/);
    // The index route refuses a pass while it is off, so no Reindex advice.
    expect(out.text).not.toMatch(/Reindex/);
  });

  it("points at memory_shard_search only while its embeddings are there, whatever the plan", async () => {
    // Enabled with an index but no embedding model: a search fails at the
    // embedder (503), so the tool says not to call it rather than inviting it.
    apiGet.mockResolvedValue({ ...MEMORY, semanticAvailable: false, health: "degraded" });
    const noModel = await harness("hermes").call("memory_shard_status", {});
    if (noModel.isError) throw new Error("expected a status");
    const s = JSON.parse(noModel.text) as { searchable: unknown; guidance: string };
    expect(s.searchable).toBe(false);
    expect(s.guidance).not.toMatch(/Search the indexed documents/);
    expect(s.guidance).toMatch(/memory_shard_search cannot answer yet/);

    // A lapsed plan does not stop the search route, so it does not stop the hint.
    apiGet.mockResolvedValue({ ...MEMORY, planGate: { satisfied: false, plan: "free", message: "" } });
    const lapsed = await harness("hermes").call("memory_shard_status", {});
    if (lapsed.isError) throw new Error("expected a status");
    expect(lapsed.text).toMatch(/paid ClawBox AI plan/);
    expect(lapsed.text).toMatch(/Search the indexed documents with memory_shard_search/);

    // An older device that does not say either way gets no promise.
    const older: Partial<typeof MEMORY> = { ...MEMORY };
    delete older.semanticAvailable;
    apiGet.mockResolvedValue(older);
    const unknown = await harness("hermes").call("memory_shard_status", {});
    if (unknown.isError) throw new Error("expected a status");
    expect(unknown.text).not.toMatch(/memory_shard_search/);
  });

  it("does not point Hermes on a dual box at memory_shard_search, whose route answers only where there is no OpenClaw", async () => {
    installed.edition = "dual";
    try {
      const dual = harness("hermes");
      expect(dual.get("memory_shard_status").description).not.toMatch(/memory_shard_search/);
      for (const semanticAvailable of [true, false]) {
        apiGet.mockResolvedValue({ ...MEMORY, semanticAvailable });
        const out = await dual.call("memory_shard_status", {});
        if (out.isError) throw new Error("expected a status");
        const s = JSON.parse(out.text) as { searchable: unknown; guidance: string };
        expect(s.searchable).toBe(semanticAvailable);
        expect(s.guidance).not.toMatch(/memory_shard_search/);
      }
    } finally {
      installed.edition = "openclaw";
    }
  });
});

describe("local_ai_status", () => {
  const INVENTORY = {
    models: [
      { id: "llamacpp", name: "Gemma 4", kind: "llm", installed: true, enabled: true, running: "running", diskBytes: 3 * 1024 ** 3, memoryBytes: 2 * 1024 ** 3, control: "user-unit", detail: "Answering on this box" },
      { id: "kokoro", name: "Kokoro", kind: "tts", installed: false, enabled: null, running: "not-installed", diskBytes: null, memoryBytes: null, control: "none", detail: "Not installed" },
      { id: "whisper", name: "Whisper", kind: "stt", installed: true, enabled: true, running: "idle", diskBytes: 150 * 1024 ** 2, memoryBytes: null, control: "user-unit", detail: "Ready" },
      { id: "embeddings", name: "Memory search", kind: "embedding", installed: true, enabled: true, running: "on-demand", diskBytes: 300 * 1024 ** 2, memoryBytes: null, control: "user-unit", detail: "Local" },
    ],
    unavailable: [],
  };

  it("lists every engine and which voice and transcription the box uses", async () => {
    apiGet.mockResolvedValue(INVENTORY);
    apiTry.mockImplementation(async (path: string) => {
      if (path === "/setup-api/tts") return { choice: "auto", activeEngine: "cloud", language: "en" };
      if (path === "/setup-api/stt") return { primary: "local", chain: ["local", "cloud"] };
      return null;
    });
    const out = await harness("openclaw").call("local_ai_status", { engine: "all" });
    expect(out.isError).toBe(false);
    if (out.isError) return;
    const s = JSON.parse(out.text) as { engines: Record<string, unknown>[]; voice: Record<string, unknown>; transcription: Record<string, unknown>; guidance: string };
    expect(s.engines.map((e) => e.id)).toEqual(["llamacpp", "kokoro", "whisper", "embeddings"]);
    expect(s.engines[0]).toMatchObject({ does: "answers chat on the box", installed: true, state: "running", disk_mb: 3072, memory_mb: 2048 });
    expect(s.voice).toMatchObject({ chosen: "auto", speaking_with: "the ClawBox cloud voice" });
    expect(s.transcription).toMatchObject({ first_choice: "on the box (Whisper)", tried_in_order: ["local", "cloud"] });
    expect(s.guidance).toMatch(/Not installed here: Kokoro/);
    expect(s.guidance).toMatch(/Settings → Local AI/);
  });

  it("names the owner's own speech server and the local-only AI lock (TASK-2501)", async () => {
    apiGet.mockResolvedValue(INVENTORY);
    apiTry.mockImplementation(async (path: string) => {
      if (path === "/setup-api/stt") return { primary: "endpoint", chain: ["endpoint"], localOnly: true };
      return null;
    });
    const out = await harness("openclaw").call("local_ai_status", { engine: "whisper" });
    expect(out.isError).toBe(false);
    if (out.isError) return;
    const s = JSON.parse(out.text) as { transcription: Record<string, unknown> };
    expect(s.transcription).toMatchObject({
      first_choice: "the owner's own speech server on the local network",
      tried_in_order: ["endpoint"],
      local_only: expect.stringMatching(/never go to the cloud/),
    });
  });

  it("says the embeddings row is not read yet instead of leaving it out silently", async () => {
    // The inventory omits the row until the device has asked the memory index
    // once; an empty answer read as "no embedding model" would be false.
    apiGet.mockResolvedValue({ models: INVENTORY.models.filter((m) => m.id !== "embeddings"), unavailable: [] });
    apiTry.mockResolvedValue(null);
    const out = await harness("openclaw").call("local_ai_status", { engine: "embeddings" });
    if (out.isError) throw new Error("expected a status");
    const s = JSON.parse(out.text) as { engines: unknown[]; not_read_yet?: string };
    expect(s.engines).toEqual([]);
    expect(s.not_read_yet).toMatch(/still reading the memory index/);

    apiGet.mockResolvedValue(INVENTORY);
    const warm = await harness("openclaw").call("local_ai_status", { engine: "all" });
    if (warm.isError) throw new Error("expected a status");
    expect(JSON.parse(warm.text)).not.toHaveProperty("not_read_yet");
  });

  // TASK-3413: on a cloud VM the memory-search model is not offered, so it is
  // never named as something the owner could install.
  it("never lists memory search as installable on a cloud VM, and says why", async () => {
    const LINE = "Local memory search needs the real ClawBox. Here, memory search runs in the cloud with ClawBox AI.";
    const absent = { models: INVENTORY.models.map((m) => (m.id === "embeddings" ? { ...m, installed: false, running: "not-installed", detail: "Not installed. Set it up in Memory Shard." } : m)), unavailable: [] };
    for (const [localOffered, listed] of [[false, false], [true, true]] as const) {
      apiGet.mockResolvedValue(absent);
      apiTry.mockImplementation(async (path: string) => (path === "/setup-api/embed/status"
        ? { installed: false, modelAvailable: false, model: "qwen3-embedding-0.6b", localOffered, ...(localOffered ? {} : { reason: "cloud_vm", detail: LINE }) }
        : null));
      const out = await harness("openclaw").call("local_ai_status", { engine: "all" });
      if (out.isError) throw new Error("expected a status");
      const s = JSON.parse(out.text) as { guidance: string; local_memory_search?: string };
      expect(s.guidance.includes("Memory search"), `localOffered ${localOffered}`).toBe(listed);
      if (localOffered) expect(s).not.toHaveProperty("local_memory_search");
      else expect(s.local_memory_search).toContain(LINE);
    }
  });

  it("narrows to one engine and adds what only that engine's route knows", async () => {
    apiGet.mockResolvedValue(INVENTORY);
    apiTry.mockImplementation(async (path: string) => {
      if (path === "/setup-api/whisper") return { installed: true, active: "base", sizes: [{ id: "tiny", cached: false }, { id: "base", cached: true }], freeBytes: 12.34 * 1024 ** 3 };
      if (path === "/setup-api/stt") return { primary: "cloud", chain: ["cloud"] };
      return null;
    });
    const out = await harness("hermes").call("local_ai_status", { engine: "whisper" });
    if (out.isError) throw new Error("expected a status");
    const s = JSON.parse(out.text) as Record<string, unknown>;
    expect((s.engines as { id: string }[]).map((e) => e.id)).toEqual(["whisper"]);
    expect(s.whisper_sizes).toEqual(["tiny", "base (downloaded) — in use"]);
    expect(s.free_disk_gb).toBe(12.3);
    expect(s).not.toHaveProperty("voice");
    expect(apiTry).not.toHaveBeenCalledWith("/setup-api/tts", expect.anything());
  });
});

describe("clawbox_ai_usage", () => {
  it("reads the weekly allowance, the burst limit, the meters and the credits", async () => {
    apiGet.mockResolvedValue({
      available: true,
      timeZone: "Europe/Sofia",
      usage: {
        shape: "weekly",
        plan: "pro",
        tierDisplayName: "Pro",
        weekly: { used: 40, limit: 100, percentUsed: 40, isOverLimit: false, resetAt: "2026-09-21T00:00:00.000Z", unavailable: false },
        burst: { used: 10, limit: 10, percentUsed: 100, isOverLimit: true, resetAt: "2026-09-18T15:00:00.000Z", unavailable: false },
        meters: {
          images: { used: 3, limit: 50, percentUsed: 6, isOverLimit: false, resetAt: null, unavailable: false },
          speechSeconds: { used: 600, limit: 3600, percentUsed: 17, isOverLimit: false, resetAt: null, unavailable: false },
          embeddingsTokens: { used: 0, limit: 0, percentUsed: 0, isOverLimit: false, resetAt: null, unavailable: false },
        },
        credits: { balanceCents: 1250, usedThisWeekCents: 100, canBuy: true, currency: "EUR", unavailable: false },
        billingInterval: "month",
        legacy: { percentUsed: 40, resetIn: null, isOverLimit: false, tier: "pro", tierDisplayName: "Pro", buckets: null },
      },
    });
    const out = await harness("openclaw").call("clawbox_ai_usage", {});
    expect(out.isError).toBe(false);
    if (out.isError) return;
    expect(apiGet).toHaveBeenCalledWith("/setup-api/ai-models/usage", expect.anything());
    const u = JSON.parse(out.text) as Record<string, unknown>;
    expect(u).toMatchObject({
      plan: "Pro",
      billed: "monthly",
      weekly_allowance: "40% used, 40 of 100 tokens, frees up at 2026-09-21 00:00 UTC",
      five_hour_limit: "USED UP, 100% used, 10 of 10 tokens, frees up at 2026-09-18 15:00 UTC",
      this_week: { pictures: "6% used, 3 of 50", "spoken replies": "17% used, 10 of 60 min", "memory indexing": "not part of this plan" },
      credits: "12.50 EUR left, 1.00 spent this week",
      box_time_zone: "Europe/Sofia",
    });
  });

  it("gives an empty window no reset time, as the usage card does", async () => {
    apiGet.mockResolvedValue({
      available: true,
      usage: {
        shape: "weekly",
        plan: "pro",
        weekly: { used: 0, limit: 1000, percentUsed: 0, isOverLimit: false, resetAt: "2026-09-21T00:00:00.000Z", unavailable: false },
        burst: null,
        meters: {},
        credits: null,
        billingInterval: null,
      },
    });
    const out = await harness("openclaw").call("clawbox_ai_usage", {});
    if (out.isError) throw new Error("expected an answer");
    expect(JSON.parse(out.text).weekly_allowance).toBe("0% used, 0 of 1,000 tokens");
  });

  it("answers the portal refusing the box as an answer, with where the owner can look", async () => {
    apiGet.mockResolvedValue({ available: false, reason: "refused" });
    const out = await harness("hermes").call("clawbox_ai_usage", {});
    expect(out.isError).toBe(false);
    if (out.isError) return;
    expect(out.text).toMatch(/does not share usage details with this box yet/);
    expect(out.text).toMatch(/clawbox\.com/);
  });

  it("says an unlinked box has no allowance, and points at the owner's setting", async () => {
    apiGet.mockResolvedValue({ available: false, reason: "not_connected" });
    const out = await harness("openclaw").call("clawbox_ai_usage", {});
    if (out.isError) throw new Error("expected an answer");
    expect(out.text).toMatch(/not linked to ClawBox AI/);
    expect(out.text).toMatch(/Settings → Providers/);
  });

  it("reads the older portal shape too", async () => {
    apiGet.mockResolvedValue({
      available: true,
      usage: { shape: "legacy", plan: "free", tierDisplayName: null, legacy: { percentUsed: 81.6, resetIn: "3h", isOverLimit: false } },
    });
    const out = await harness("openclaw").call("clawbox_ai_usage", {});
    if (out.isError) throw new Error("expected an answer");
    expect(JSON.parse(out.text)).toEqual({ plan: "free", used: "82%", used_up: false, resets_in: "3h" });
  });
});
