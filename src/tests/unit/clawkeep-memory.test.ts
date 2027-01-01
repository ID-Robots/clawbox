import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { IDLE_MEMORY_RUN, settledMemoryRun } from "@/tests/helpers/memory-run-state";
import { processStartKey } from "@/lib/process-identity";
import path from "node:path";

/**
 * TASK-398, added UI scope: what the ClawKeep memory panel is allowed to say.
 *
 * The status half is tested against a payload CAPTURED FROM A REAL BOX
 * (`src/tests/fixtures/openclaw-memory-status.json`, taken from
 * `openclaw memory status --agent main --deep --json` on .177) rather than a
 * hand-written shape. A fixture we invented would keep passing after the CLI
 * changed its output, which is exactly the drift this panel exists to expose.
 */

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REAL_STATUS = JSON.parse(
  await fs.readFile(new URL("../fixtures/openclaw-memory-status.json", import.meta.url), "utf8"),
) as unknown;

let tmpDir = "";

// The owner's switch, which `startMemoryIndex` reads INSIDE its own lock: the
// box does not index while Memory Shard is off, so a suite that drives the
// real start path has to say the box is switched on. Mocked rather than
// written to the config store, whose file is shared with every other test in
// the worker.
const { shard } = vi.hoisted(() => ({ shard: { enabled: true } }));
// OpenClaw 2026.11.3: the status probe asks the gateway's memory.status first
// (no gateway in these tests: the CLI answers, as before), and an OpenClaw
// index pass runs with the gateway stopped and started again (recorded here).
vi.mock("@/lib/openclaw-gateway-ws", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/openclaw-gateway-ws")>();
  return { ...real, gatewayWsCall: vi.fn(async () => { throw new real.GatewayWsUnavailableError("no gateway in this test"); }) };
});
vi.mock("@/lib/openclaw-auth-ops", () => ({
  // The gateway request through the (mocked) socket: no gateway = not answered.
  askOpenclawGateway: async (method: string, params: Record<string, unknown>, timeoutMs: number) => {
    const ws = await import("@/lib/openclaw-gateway-ws");
    try {
      return { answered: true, result: await ws.gatewayWsCall(method, params, { timeoutMs }) };
    } catch (err) {
      if (err instanceof ws.GatewayWsUnavailableError) return { answered: false };
      throw err;
    }
  },
  // No gateway unit is up in these suites: an owner's incremental pass runs.
  openclawGatewayRuns: vi.fn(async () => false),
  stopOpenclawGatewayForOffline: vi.fn(async () => undefined),
  startOpenclawGatewayAfterOffline: vi.fn(async () => undefined),
}));

vi.mock("@/lib/memory-shard", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/memory-shard")>(),
  getMemoryShardEnabled: async () => shard.enabled,
}));

// The two facts about the on-box embedder a status read may ask without
// waking it: does it answer its health URL, and is its model on disk. A test
// that sets one gets that answer; null is the real function.
// `fails` makes the health check throw instead of answering.
const { embedder } = vi.hoisted(() => ({ embedder: { healthy: null as boolean | null, installed: null as boolean | null, fails: false } }));
vi.mock("@/lib/embed-server", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/embed-server")>();
  return {
    ...real,
    isEmbedHealthy: async (...args: Parameters<typeof real.isEmbedHealthy>) => {
      if (embedder.fails) throw new Error("the embedder's health check failed");
      return embedder.healthy ?? real.isEmbedHealthy(...args);
    },
    getEmbedProvisioningStatus: async (...args: Parameters<typeof real.getEmbedProvisioningStatus>) => {
      const status = await real.getEmbedProvisioningStatus(...args);
      return embedder.installed === null ? status : { ...status, installed: embedder.installed };
    },
  };
});

beforeEach(async () => {
  shard.enabled = true;
  embedder.healthy = null;
  embedder.installed = null;
  embedder.fails = false;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "clawkeep-memory-"));
  process.env.CLAWKEEP_DATA_DIR = tmpDir;
  // CLAWKEEP_DATA_DIR is read once at module load, so each test needs a fresh
  // module graph or they would all share the first test's directory.
  vi.resetModules();
});

afterEach(async () => {
  delete process.env.CLAWKEEP_DATA_DIR;
  // Retried: a test that drives a real pass leaves the module's background
  // status refresh behind it, and `rm -r` over a tree another process is
  // still touching answers ENOTEMPTY rather than waiting. The suites below
  // join that refresh before they finish; this is the backstop.
  await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

async function lib() {
  return await import("@/lib/clawkeep-memory");
}


describe("reading the real memory status", () => {
  it("reports a local embedder as on-device, not as cloud", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(REAL_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    // The whole privacy claim rests on this one field being right.
    expect(status.provider).toBe("ollama");
    expect(status.model).toBe("qwen3-embedding:0.6b");
    expect(status.location).toBe("local");
    expect(status.health).toBe("healthy");
    expect(status.indexIdentity).toBe("valid");
  });

  it("does not count a scan warning as a failed item", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    // The captured payload is from a box that had never written a memory file,
    // so `scan.issues` carries "memory directory missing". Counting that put a
    // red "Failed: 1" on a healthy new device.
    const raw = REAL_STATUS as Array<{ scan: { issues: string[] } }>;
    expect(raw[0].scan.issues.length).toBe(1);
    const status = await parseMemoryStatus(REAL_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.failedItems).toBe(0);
  });

  it("never leaks a path, a model file or CLI text into what the UI renders", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(REAL_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    const rendered = JSON.stringify(status);
    // Everything in the captured payload that must not reach a customer.
    expect(rendered).not.toContain("/home/");
    expect(rendered).not.toContain(".sqlite");
    expect(rendered).not.toContain("vec0.so");
    expect(rendered).not.toContain("plugin-state:");
    expect(rendered).not.toContain("directory missing");
  });

  it("tells the customer to reindex when the index belongs to another model", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<Record<string, never>>;
    (rows[0] as unknown as { status: { custom: { indexIdentity: { status: string } } } })
      .status.custom.indexIdentity.status = "mismatched";
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.indexIdentity).toBe("mismatched");
    expect(status.error).toContain("full reindex");
  });

  it("calls an index built by another model degraded, and names the fact in a code", async () => {
    // Observed on the box: identity "mismatched" with the embedder answering
    // perfectly came back as health "unknown" — a bare "Unknown" chip beside
    // an amber banner that told the owner exactly what was wrong. The state is
    // known; only the wording was missing. The code is what lets a German
    // desktop say it in German instead of printing the English below.
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    for (const [identity, code] of [
      ["mismatched", "index_identity_mismatched"],
      ["missing", "index_identity_missing"],
    ] as const) {
      const rows = JSON.parse(JSON.stringify(REAL_STATUS)) as unknown;
      (rows as Array<{ status: { custom: { indexIdentity: { status: string } } } }>)[0]
        .status.custom.indexIdentity.status = identity;
      const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
      expect(status.indexIdentity).toBe(identity);
      expect(status.health).toBe("degraded");
      expect(status.errorCode).toBe(code);
      expect(status.error).toContain("full reindex");
    }
  });

  it("leaves a healthy index healthy, with no code beside an empty message", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(REAL_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.health).toBe("healthy");
    expect(status.error).toBe("");
    expect(status.errorCode).toBe("");
  });

  it("keeps the fingerprint stable for a configuration and changes it with the model", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const a = await parseMemoryStatus(REAL_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    const again = await parseMemoryStatus(REAL_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(a.fingerprint).toBe(again.fingerprint);
    expect(a.fingerprint).not.toBe("");

    const rows = JSON.parse(JSON.stringify(REAL_STATUS)) as unknown;
    (rows as Array<{ status: { model: string } }>)[0].status.model = "text-embedding-3-large";
    const other = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(other.fingerprint).not.toBe(a.fingerprint);
  });

  it("says unavailable rather than pretending, when the CLI says nothing", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus([{ agentId: "main", status: {} }], IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.available).toBe(false);
    expect(status.health).toBe("unavailable");
    expect(status.location).toBe("unknown");
  });
});

describe("the managed schedule", () => {
  it("survives a write and a read, which is what makes it survive a reboot", async () => {
    const { readMemorySchedule, writeMemorySchedule } = await lib();
    await writeMemorySchedule({ enabled: true, frequency: "weekly", timeOfDay: "04:30", weekday: 3 });
    expect(await readMemorySchedule()).toEqual({
      enabled: true, frequency: "weekly", timeOfDay: "04:30", weekday: 3,
    });
  });

  it("refuses junk instead of persisting it", async () => {
    const { writeMemorySchedule, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const saved = await writeMemorySchedule({
      enabled: "yes", frequency: "hourly", timeOfDay: "25:99", weekday: 42,
    });
    expect(saved.enabled).toBe(false);
    expect(saved.frequency).toBe("daily");
    expect(saved.timeOfDay).toBe(DEFAULT_MEMORY_SCHEDULE.timeOfDay);
    expect(saved.weekday).toBe(DEFAULT_MEMORY_SCHEDULE.weekday);
  });

  it("computes the next daily slot as tomorrow once today's has passed", async () => {
    const { computeNextMemoryRunMs } = await lib();
    const now = new Date("2026-08-22T05:00:00");
    const next = computeNextMemoryRunMs(
      { enabled: true, frequency: "daily", timeOfDay: "03:00", weekday: 0 }, now,
    );
    expect(new Date(next).getDate()).toBe(23);
    expect(new Date(next).getHours()).toBe(3);
  });

  it("computes the next weekly slot on the chosen weekday", async () => {
    const { computeNextMemoryRunMs } = await lib();
    const now = new Date("2026-08-22T05:00:00"); // a Saturday
    const next = computeNextMemoryRunMs(
      { enabled: true, frequency: "weekly", timeOfDay: "03:00", weekday: 2 }, now,
    );
    expect(new Date(next).getDay()).toBe(2);
    expect(next).toBeGreaterThan(now.getTime());
  });

  it("is disarmed while disabled, so a saved-but-off schedule cannot fire", async () => {
    const { computeNextMemoryRunMs } = await lib();
    expect(computeNextMemoryRunMs(
      { enabled: false, frequency: "daily", timeOfDay: "03:00", weekday: 0 }, new Date(),
    )).toBe(0);
  });
});

describe("run state", () => {
  it("reports a run whose process is gone as interrupted, not as still running", async () => {
    const { readMemoryRunState } = await lib();
    // A box that lost power mid-index leaves exactly this on disk. Without the
    // reconcile the panel would show a spinner forever and the run lock would
    // never be released.
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "running", mode: "full", trigger: "manual",
      // No pid is safe to call dead — on a kernel with a large pid_max, 999999
      // can exist — so the record names a process from another boot: whatever
      // holds the number now is not the one that was recorded.
      startedAtMs: Date.now() - 60_000, finishedAtMs: 0, durationMs: 0,
      error: "", childPid: 999_999, childStartKey: "a-boot-before-this-one:1",
    }));
    const run = await readMemoryRunState();
    expect(run.status).toBe("failed");
    expect(run.error).toContain("interrupted");
  });

  it("keeps a run whose process is still going, however long it has been at it", async () => {
    const { readMemoryRunState } = await lib();
    // A pass has no time limit. Three days is a full re-embed of a large
    // corpus on a small box; the two-hour bound called it interrupted and
    // freed its lock under a pass that was alive and working.
    const startedAtMs = Date.now() - 3 * 24 * 60 * 60_000;
    await fs.mkdir(path.join(tmpDir, "memory-index.lock"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "running", mode: "full", trigger: "manual", startedAtMs, finishedAtMs: 0, durationMs: 0,
      error: "", childPid: process.pid, childStartKey: processStartKey(process.pid),
    }));
    const run = await readMemoryRunState();
    expect(run.status).toBe("running");
    expect(run.startedAtMs).toBe(startedAtMs);
    // …and its lock is still its own: nothing else may start on top of it.
    await expect(fs.stat(path.join(tmpDir, "memory-index.lock"))).resolves.toBeTruthy();
  });

  it("does not take another process on the same pid for the run", async () => {
    const { readMemoryRunState } = await lib();
    // The power cut again, the way it really comes back: the pid on record is
    // ALIVE — it is some other process a few seconds into the next boot. With
    // no time limit to fall back on, the pid alone would hold "running" (and
    // the lock, and every later pass) for ever. A young record on purpose: it
    // is the process that decides, not the age.
    await fs.mkdir(path.join(tmpDir, "memory-index.lock"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "running", mode: "full", trigger: "manual",
      startedAtMs: Date.now() - 60_000, finishedAtMs: 0, durationMs: 0,
      error: "", childPid: process.pid, childStartKey: "a-boot-before-this-one:1",
    }));
    expect(processStartKey(process.pid)).not.toBe("");
    const run = await readMemoryRunState();
    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("interrupted");
    await expect(fs.stat(path.join(tmpDir, "memory-index.lock"))).rejects.toThrow();
  });

  it("reads a record written before the start key as lost, live pid or not", async () => {
    const { readMemoryRunState } = await lib();
    // A build before the key recorded the pid alone. Its pass did not outlive
    // the web server that started it, and this is a later one.
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "running", mode: "incremental", trigger: "schedule",
      startedAtMs: Date.now() - 60_000, finishedAtMs: 0, durationMs: 0, error: "", childPid: process.pid,
    }));
    const run = await readMemoryRunState();
    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("interrupted");
  });

  it("never hands the UI the pid it ran under", async () => {
    const { readMemoryRunState } = await lib();
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "succeeded", mode: "incremental", trigger: "schedule",
      startedAtMs: 1, finishedAtMs: 2, durationMs: 1, error: "", childPid: 4242, childStartKey: "boot-id:987654",
    }));
    const run = await readMemoryRunState();
    expect(JSON.stringify(run)).not.toContain("4242");
    expect("childPid" in run).toBe(false);
    // …nor which process that was.
    expect(JSON.stringify(run)).not.toContain("987654");
    expect("childStartKey" in run).toBe(false);
  });
});

describe("what the first Index now click actually runs", () => {
  /**
   * Observed on .177, not reasoned about: on a box whose vector index has
   * never been built, `openclaw memory index` WITHOUT `--force` exits 1 with
   * `no such table: memory_index_chunks_vec`, while the same command with
   * `--force` exits 0 and creates it. Without this rule the very first
   * "Index now" a new owner clicks fails and blames their embedding model.
   *
   * Driven through the real spawn-and-parse path by pointing the binary at a
   * script that prints a status payload, so a change to either the CLI probe
   * or the rule breaks it.
   */
  async function withStatusChunks(chunks: number): Promise<typeof import("@/lib/clawkeep-memory")> {
    const payload = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<{ status: { chunks: number; files: number } }>;
    payload[0].status.chunks = chunks;
    payload[0].status.files = chunks ? 7 : 0;
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(payload)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    vi.resetModules();
    return await import("@/lib/clawkeep-memory");
  }

  afterEach(() => { delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN; });

  it("upgrades to a full build when nothing is indexed yet", async () => {
    const { resolveIndexMode } = await withStatusChunks(0);
    expect(await resolveIndexMode("incremental")).toBe("full");
  });

  it("leaves an existing index alone", async () => {
    const { resolveIndexMode } = await withStatusChunks(512);
    expect(await resolveIndexMode("incremental")).toBe("incremental");
  });

  // OpenClaw 2026.11.3 refuses `memory status` while its gateway runs: the
  // gateway's own memory.status answers (v2: health + details.legacy).
  async function fromGateway(
    health: "ready" | "degraded",
    message?: string,
    shape: { providerState?: Record<string, unknown>; vectorIndex?: Record<string, unknown>; dirty?: boolean; identity?: Record<string, unknown> } = {},
  ) {
    const failing = path.join(tmpDir, "openclaw-refuses");
    await fs.writeFile(failing, "#!/bin/sh\necho 'Cannot admit memory.cli' >&2\nexit 1\n", { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = failing;
    const { getMemoryStatus } = await lib();
    const ws = await import("@/lib/openclaw-gateway-ws");
    const { dbPath: _dbPath, workspaceDir: _workspaceDir, extraPaths: _extraPaths, ...legacy } = (REAL_STATUS as Array<{ status: Record<string, unknown> }>)[0].status;
    const vector: Record<string, unknown> = { ...(legacy.vector as Record<string, unknown>), ...(shape.vectorIndex ? { index: shape.vectorIndex } : {}) };
    delete vector.available;
    delete vector.semanticAvailable;
    const custom = {
      ...(legacy.custom as Record<string, unknown>),
      ...(shape.providerState ? { providerState: shape.providerState } : {}),
      ...(shape.identity ? { indexIdentity: shape.identity } : {}),
    };
    vi.mocked(ws.gatewayWsCall).mockResolvedValueOnce({
      version: 2, agentId: "main", providerId: "memory-core", status: health, ...(message ? { message } : {}),
      details: { legacy: { ...legacy, vector, custom, ...(shape.dirty === undefined ? {} : { dirty: shape.dirty }) } },
    });
    return { status: await getMemoryStatus(), ws };
  }

  it("reads the status from the running gateway's memory.status, not the CLI", async () => {
    const { status, ws } = await fromGateway("ready");
    expect(vi.mocked(ws.gatewayWsCall)).toHaveBeenCalledWith("memory.status", { agentId: expect.any(String) }, expect.anything());
    expect(status.available).toBe(true);
    expect(status.health).toBe("healthy");
  });

  it("takes the gateway's own degraded health for the index's", async () => {
    const { status } = await fromGateway("degraded", "Memory embeddings are unavailable. Keyword search remains available.");
    expect(status.available).toBe(true);
    expect(status.health).toBe("degraded");
  });

  // memory.status is answered from a read-only manager that never starts the
  // embedding provider, so on 2026.11.3 it says "pending" on every reading —
  // right after a search that returned vector scores included. The card read
  // that as a broken embedder and told the owner to index again, which stops
  // the assistant for a full pass over an index with nothing wrong with it.
  const PENDING = "Memory embeddings are pending. Search results may be incomplete.";
  const pendingOnly = {
    providerState: { mode: "pending", requestedProvider: "openai-compatible" },
    vectorIndex: { state: "complete" },
    dirty: false,
    identity: { status: "valid" },
  };

  it("reads a valid, complete index whose only remark is 'embeddings are pending' as healthy", async () => {
    const { status } = await fromGateway("degraded", PENDING, pendingOnly);
    expect(status.available).toBe(true);
    expect(status.health).toBe("healthy");
    expect(status.errorCode).not.toBe("provider_degraded");
  });

  it("keeps the gateway's verdict when a pending reading comes with changes still to index", async () => {
    const { status } = await fromGateway("degraded", PENDING, { ...pendingOnly, dirty: true });
    expect(status.health).toBe("degraded");
  });

  it("keeps the gateway's verdict when a pending reading comes with a vector index that is not complete", async () => {
    const { status } = await fromGateway("degraded", PENDING, { ...pendingOnly, vectorIndex: { state: "incomplete" } });
    expect(status.health).toBe("degraded");
  });

  it("keeps the gateway's verdict when the provider is degraded rather than not yet asked", async () => {
    const { status } = await fromGateway("degraded", "Memory embeddings are unavailable. Keyword search remains available.", {
      ...pendingOnly,
      providerState: { mode: "degraded", providerId: "openai-compatible", reason: "401" },
    });
    expect(status.health).toBe("degraded");
  });

  it("uses the server Node runtime when the CLI lives beside an obsolete Node", async () => {
    const cli = path.join(tmpDir, "openclaw");
    await fs.writeFile(path.join(tmpDir, "node"), "#!/bin/sh\nexit 42\n", { mode: 0o755 });
    await fs.writeFile(cli,
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(JSON.stringify(REAL_STATUS))});\n`,
      { mode: 0o755 },
    );
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = cli;
    const { getMemoryStatus } = await lib();
    const status = await getMemoryStatus();
    expect(status.available).toBe(true);
    expect(status.health).toBe("healthy");
  });

  it("does not turn a failed status probe into a full reindex", async () => {
    // getMemoryStatus() answers with the unavailable status when the probe
    // fails, and that fallback also reports zero chunks. Promoting on chunks
    // alone would re-embed a perfectly good index every time the CLI hiccuped
    // — including on the unattended schedule.
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = "false";
    vi.resetModules();
    const { resolveIndexMode, getMemoryStatus } = await import("@/lib/clawkeep-memory");
    const status = await getMemoryStatus();
    expect(status.available).toBe(false);
    expect(status.errorCode).toBe("status_unavailable");
    expect(status.chunks).toBe(0);
    expect(await resolveIndexMode("incremental")).toBe("incremental");
  });

  it("never downgrades an explicit full reindex", async () => {
    const { resolveIndexMode } = await withStatusChunks(512);
    expect(await resolveIndexMode("full")).toBe("full");
  });
});

/**
 * OpenClaw 2026.11.3 refuses `openclaw memory status` while its gateway owns
 * the state, so the status comes from the gateway's `memory.status` — and that
 * call never probes the embedder. On a healthy box it answers "degraded" with
 * "Memory embeddings are pending" for as long as the gateway runs; the pinned
 * docs (docs/cli/memory.md) say "The provider health returned by
 * `memory.status` RPC is different from the CLI's aggregate index, source,
 * embedding, and dreaming diagnostics". The embedder's own probe is
 * `doctor.memory.status` with `deep: true`.
 *
 * `memory.status` below is the answer an 8 GB OpenClaw Jetson gave with a cloud
 * embedder that answered, a complete vector index and hybrid search hits that
 * carried vector scores (values masked). The CLI fixture is NOT that shape: its
 * provider mode is "active", and a test built on it passed while a real box
 * read otherwise.
 */
describe("the status from the running gateway, and the embedder's own probe", () => {
  const PENDING = "Memory embeddings are pending. Search results may be incomplete.";
  const CLOUD = "https://api.example.invalid/v1";
  const PROXY = "http://127.0.0.1/setup-api/local-ai/embed/v1";
  const MINUTE = 60_000;
  const OK = { agentId: "main", provider: "openai-compatible", embedding: { ok: true } };
  const FAILED = { agentId: "main", provider: "openai-compatible", embedding: { ok: false, error: "embedding request timed out" } };
  const saved = process.env.CLAWBOX_OPENCLAW_HOME;

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAWBOX_OPENCLAW_HOME;
    else process.env.CLAWBOX_OPENCLAW_HOME = saved;
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    vi.useRealTimers();
  });

  const legacyOf = () => ({
    backend: "builtin", files: 30, chunks: 123, dirty: false,
    provider: "openai-compatible", model: "text-embedding-3-small", requestedProvider: "openai-compatible",
    sources: ["memory"], sourceCounts: [{ source: "memory", files: 30, chunks: 123 }],
    fts: { enabled: true, available: true },
    vector: { enabled: true, index: { state: "complete" }, dims: 1536 },
    custom: {
      searchMode: "hybrid",
      providerState: { mode: "pending", requestedProvider: "openai-compatible" },
      indexIdentity: { status: "valid" },
    },
  });
  function gatewayStatus(
    edit: (legacy: ReturnType<typeof legacyOf>) => void = () => {},
    top: Record<string, unknown> = {},
  ): Record<string, unknown> {
    const legacy = legacyOf();
    edit(legacy);
    return { version: 2, agentId: "main", providerId: "memory-core", status: "degraded", message: PENDING, details: { legacy }, ...top };
  }

  // With no verdict from the probe, memory.status's own reading stands, and
  // the default one holds nothing but "pending" against a valid, complete
  // index (`embeddingsOnlyPending`), which beta reads as healthy. One with
  // pending changes keeps the gateway's degraded verdict instead, so it is the
  // reading that shows whether an answer was taken as an ok.
  const withChanges = () => gatewayStatus((legacy) => { legacy.dirty = true; });

  /**
   * A box whose gateway answers `memory.status` with `gateway.status` and
   * `doctor.memory.status` with `gateway.probe` (thrown when it is an Error),
   * under an openclaw.json that names `provider` at `baseUrl`.
   */
  async function box(options: { provider?: string; baseUrl?: string | null; config?: boolean } = {}) {
    const { provider = "openai-compatible", baseUrl = CLOUD, config = true } = options;
    const home = path.join(tmpDir, "openclaw-state");
    await fs.mkdir(home, { recursive: true });
    const configure = async (embedderAt: { provider?: string; baseUrl?: string | null; agents?: unknown }) => {
      const named = { provider, baseUrl, ...embedderAt };
      await fs.writeFile(path.join(home, "openclaw.json"), JSON.stringify({
        memory: { search: { provider: named.provider, ...(named.baseUrl ? { remote: { baseUrl: named.baseUrl } } : {}) } },
        ...(named.agents ? { agents: named.agents } : {}),
      }));
    };
    if (config) await configure({});
    process.env.CLAWBOX_OPENCLAW_HOME = home;
    // The gateway answers memory.status in every case here; a fall-through to
    // the CLI would read as the unavailable status, never as a reading.
    const refuses = path.join(tmpDir, "openclaw-refuses");
    await fs.writeFile(refuses, "#!/bin/sh\necho 'Cannot admit memory.cli' >&2\nexit 1\n", { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = refuses;
    vi.resetModules();
    const mod = await lib();
    const ws = await import("@/lib/openclaw-gateway-ws");
    const gateway = {
      status: gatewayStatus(),
      probe: OK as Record<string, unknown> | Error,
      // Runs while the probe is in flight, before it answers.
      duringProbe: null as (() => void) | null,
      calls: [] as Array<{ method: string; params: Record<string, unknown>; timeoutMs?: number }>,
    };
    vi.mocked(ws.gatewayWsCall).mockImplementation(async (method, params, callOptions) => {
      gateway.calls.push({ method, params, timeoutMs: callOptions?.timeoutMs });
      if (method === "memory.status") return gateway.status;
      if (method === "doctor.memory.status") {
        gateway.duringProbe?.();
        if (gateway.probe instanceof Error) throw gateway.probe;
        return gateway.probe;
      }
      throw new Error(`no ${method} in this test`);
    });
    const probes = () => gateway.calls.filter((call) => call.method === "doctor.memory.status").length;
    // A reload with no invalidation: a verdict is asked again only when its age says so.
    const reload = async () => {
      await mod.warmMemoryStatusCache();
      return await mod.getMemoryStatus();
    };
    // An invalidation (a pass's finish, a provider or source change) and the reload after it.
    const invalidated = async () => {
      mod.invalidateMemoryStatusCache();
      return await reload();
    };
    return { gateway, probes, reload, invalidated, configure, invalidate: () => mod.invalidateMemoryStatusCache() };
  }

  it("reads a complete index as healthy, with every chunk a vector, once the embedder's own probe answers ok", async () => {
    const { gateway, probes, reload } = await box();
    const status = await reload();
    const { health, semanticAvailable, chunks, vectors, errorCode, error, provider } = status;
    expect({ health, semanticAvailable, chunks, vectors, errorCode, error, provider }).toEqual({
      health: "healthy", semanticAvailable: true, chunks: 123, vectors: 123, errorCode: "", error: "", provider: "openai-compatible",
    });
    expect(probes()).toBe(1);
    // Bounded like the status read (STATUS_TIMEOUT_MS), which outlasts the
    // core's own 60 s ping: a dead embedder then comes back as the core's
    // not-ok, never as our timeout.
    expect(gateway.calls.find((call) => call.method === "doctor.memory.status"))
      .toEqual({ method: "doctor.memory.status", params: { agentId: "main", deep: true }, timeoutMs: 90_000 });
  });

  it("keeps the degraded reading when the probe says the embedder does not answer", async () => {
    const { gateway, reload } = await box();
    gateway.probe = FAILED;
    const status = await reload();
    expect(status.available).toBe(true);
    expect(status.health).toBe("degraded");
    expect(status.vectors).toBe(0);
    expect(status.errorCode).toBe("provider_degraded");
    // The core's own sentence is for the device log, never the answer.
    expect(JSON.stringify(status)).not.toContain("embedding request timed out");
  });

  it("keeps memory.status's reading, never the unavailable status, when the probe cannot be asked", async () => {
    const { GatewayWsUnavailableError } = await import("@/lib/openclaw-gateway-ws");
    // A rejected call, and a gateway that is gone by the second request.
    for (const failure of [new Error("socket hang up"), new GatewayWsUnavailableError("gateway stopped")]) {
      const { gateway, probes, reload, invalidated } = await box();
      gateway.probe = failure;
      // memory.status's own reading of a pending-only index: healthy.
      expect((await reload()).health).toBe("healthy");
      expect(probes()).toBe(1);
      gateway.status = withChanges();
      const status = await invalidated();
      expect(probes()).toBe(2);
      expect(status.health).not.toBe("healthy");
      expect(status.errorCode).not.toBe("status_unavailable");
      expect(status).toMatchObject({ available: true, files: 30, chunks: 123, provider: "openai-compatible", indexIdentity: "valid" });
    }
  });

  it("reads a ready memory.status as it stands and asks no probe", async () => {
    const { gateway, reload } = await box();
    gateway.status = gatewayStatus((legacy) => { legacy.custom.providerState.mode = "active"; }, { status: "ready", message: null });
    const status = await reload();
    expect(gateway.calls.map((call) => call.method)).toEqual(["memory.status"]);
    expect(gateway.calls[0].params).toEqual({ agentId: "main" });
    expect(status.available).toBe(true);
    expect(status.health).toBe("healthy");
    expect(status.vectors).toBe(123);
  });

  it("reads a ready memory.status that still says pending as it stands, and asks no probe", async () => {
    // The only `ready` answer seen on any pin (an earlier one) carried provider
    // mode `pending`. No probe is asked over a `ready` answer, and
    // `parseMemoryStatus` reads `pending` beside a valid identity as healthy.
    const { gateway, probes, reload } = await box();
    gateway.status = gatewayStatus(() => {}, { status: "ready", message: null });
    const { health, errorCode, semanticAvailable, vectors } = await reload();
    expect(probes()).toBe(0);
    expect({ health, errorCode, semanticAvailable, vectors }).toEqual({ health: "healthy", errorCode: "", semanticAvailable: true, vectors: 123 });
  });

  it("says once in the device log why the probe could not be asked: the error's class and code, nothing it carried", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { gateway, reload, invalidated } = await box();
    const { GatewayRpcError } = await import("@/lib/openclaw-gateway-ws");
    gateway.probe = new GatewayRpcError("refused at https://user:secret@api.example.invalid/v1 with token abc123", "INVALID_REQUEST");
    await reload();
    await invalidated();
    const lines = warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("readiness probe"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("could not be asked");
    expect(lines[0]).toContain("GatewayRpcError INVALID_REQUEST");
    for (const leak of ["secret", "example.invalid", "abc123", "https://"]) expect(lines[0]).not.toContain(leak);
  });

  it("says once in the device log why the core found the embedder not ok, in fixed labels only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { gateway, reload, invalidated } = await box();
    gateway.probe = {
      agentId: "main", provider: "openai-compatible",
      embedding: {
        ok: false,
        error: "Error: embeddings request to https://api.example.invalid/v1/embeddings failed (401) for key claw_PLACEHOLDER0000000000 at /var/lib/openclaw/openclaw.json",
      },
    };
    expect((await reload()).errorCode).toBe("provider_degraded");
    await invalidated();
    const lines = warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("readiness probe"));
    expect(lines).toEqual(["[clawkeep-memory] the embedder did not pass the core's readiness probe (doctor.memory.status): HTTP 401"]);
  });

  // The keyword-only line reads the probe's sentence back out of the reading
  // (`providerUnavailableReason`), so both lines are driven with it.
  it.each([
    ["the readiness probe's not-ok line", "openai-compatible", "readiness probe"],
    ["the keyword-only line", "none", "fallen back to keyword-only"],
  ])("prints no part of a credential the core's sentence holds on %s", async (_line, provider, marker) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { gateway, reload } = await box();
    gateway.probe = { agentId: "main", provider, embedding: { ok: false, error: "connect owner:pa/ss@192.0.2.44:8081 refused" } };
    await reload();
    const lines = warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes(marker));
    expect(lines).toHaveLength(1);
    for (const part of ["owner", "pa/ss", "192.0.2.44", ":8081"]) expect(lines[0]).not.toContain(part);
  });

  /** The detail the not-ok line carries after its fixed prefix. */
  async function loggedReason(sentence: string): Promise<string> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();
    const { gateway, reload } = await box();
    gateway.probe = { agentId: "main", provider: "openai-compatible", embedding: { ok: false, error: sentence } };
    await reload();
    const line = warn.mock.calls.map((call) => call.join(" ")).find((l) => l.includes("readiness probe")) ?? "";
    return line.slice(line.indexOf("(doctor.memory.status): ") + "(doctor.memory.status): ".length);
  }

  /** The detail the keyword-only line carries for the same sentence, between its dash and its count. */
  async function loggedUnavailableReason(sentence: string): Promise<string> {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    warn.mockClear();
    const { gateway, reload } = await box();
    gateway.probe = { agentId: "main", provider: "none", embedding: { ok: false, error: sentence } };
    await reload();
    const line = warn.mock.calls.map((call) => call.join(" ")).find((l) => l.includes("fallen back to keyword-only")) ?? "";
    return line.split(" — ")[1]?.split("; ")[0] ?? "";
  }

  it.each([
    ["a timeout", "embedding request timed out", "timeout"],
    ["a refused connection's code", "connect ECONNREFUSED 198.51.100.7:8081", "ECONNREFUSED"],
    ["a status in compact JSON", 'embeddings failed {"code":401,"email":"x@y.example"}', "HTTP 401"],
    ["a rate limit and a quota", "429 Too Many Requests: rate limit reached, check your quota", "HTTP 429, rate limited, quota"],
    ["a refused key", "403 Forbidden: invalid api key", "HTTP 403, forbidden, invalid key"],
    ["a missing model", "model text-embedding-3-small not found (404)", "HTTP 404, not found"],
    ["an undici connect timeout", "TypeError: fetch failed (UND_ERR_CONNECT_TIMEOUT)", "UND_ERR_CONNECT_TIMEOUT, fetch failed"],
    ["a refused connection with a credential in it", "connect owner:pa/ss@192.0.2.44:8081 refused", "refused"],
    ["a sentence it has no label for", `pull qwen3-embedding:0.6b@sha256:${"5e".repeat(32)} failed`, "no recognised detail"],
    ["no sentence at all", "", "no reason given"],
  ])("names %s with the labels of its own table", async (_case, sentence, said) => {
    expect(await loggedReason(sentence)).toBe(said);
  });

  it("says nothing but labels from its own list, or the one fallback, on either line about any sentence", async () => {
    const { CORE_FAILURE_LABELS, CORE_FAILURE_UNRECOGNISED } = await lib();
    const labels = new Set(CORE_FAILURE_LABELS);
    // Every sentence the line's earlier redaction was tested with, and the
    // gateway's own sentence, which the reading carries when there is no verdict.
    const sentences = [
      "embedding request timed out",
      PENDING,
      "Error: embeddings request to https://api.example.invalid/v1/embeddings failed (401) for key claw_PLACEHOLDER0000000000 at /var/lib/openclaw/openclaw.json",
      "Error: embeddings request to https://api.example.invalid/v1/embeddings failed (401) for key claw_PLACEHOLDER0000000000 at /home/clawbox/.openclaw/openclaw.json",
      `the proxy refused ${"5e".repeat(32)} (401)`,
      "401 with Authorization: Basic dXNlcjpwYXNzd29yZDEyMw==",
      "connect to owner:hunter2secret@192.0.2.44:8081 refused",
      "connect ECONNREFUSED 198.51.100.7:8081",
      'embeddings failed {"code":401,"email":"x@y.example"}',
      `pull qwen3-embedding:0.6b@sha256:${"5e".repeat(32)} failed`,
      "connect owner:hunter2pw@host: refused",
      "connect owner:hunter2pw@192.0.2.10: timeout",
      "connect owner:hunter2pw@192.0.2.10?x=1 failed",
      "connect owner:hunter2pw@192.0.2.10#frag failed",
      "connect owner:hunter2pw@[2001:db8::1]:8080 refused",
      "connect owner:hunter2pw@host>",
      "connect owner:pa/ss@192.0.2.44:8081 refused",
      "connect us:p@ss@192.0.2.45 refused",
      "connect owner:pa ss@host.example.com refused",
      `refused tok_${"5e".repeat(32)}`,
      `refused ${"5e".repeat(32)}a`,
      "connect ECONNREFUSED 127.0.0.1:8081",
      "HTTP Basic authentication required",
      'connect owner:pa"ss@192.0.2.46 refused',
      "connect owner:pa,ss@192.0.2.46 refused",
      "connect owner:pa}ss@192.0.2.46 refused",
      "refused by embed.vendor.invalid",
      "invalid proxy owner:placeholderpw@",
      "invalid proxy owner:placeholderpw@ host",
      "invalid proxy owner:placeholderpw@-host",
      "invalid proxy owner:placeholderpw@%68ost",
      "connect :placeholderpw@192.0.2.47 refused",
      "ab:cd".repeat(8_000),
      `${"x".repeat(1_200)} key claw_PLACEHOLDER0000000000`,
      `https://x/${"a".repeat(995)} MARKER`,
    ];
    const offList: Array<[line: string, sentence: string, said: string]> = [];
    for (const sentence of sentences) {
      for (const [line, said] of [["not-ok", await loggedReason(sentence)], ["keyword-only", await loggedUnavailableReason(sentence)]]) {
        const parts = said.split(", ");
        const labelsOnly = parts.every((part) => labels.has(part)) && new Set(parts).size === parts.length;
        if (said !== CORE_FAILURE_UNRECOGNISED && !labelsOnly) offList.push([line, sentence.slice(0, 80), said]);
      }
    }
    expect(offList).toEqual([]);
  });

  it("reads only the first 1,000 characters of the core's sentence", async () => {
    // Text a remote server wrote can be one long run: the patterns never see more.
    expect(await loggedReason(`${"x".repeat(995)} 401`)).toBe("HTTP 401");
    expect(await loggedReason(`${"x".repeat(1_000)} 401`)).toBe("no recognised detail");
  });

  it("logs the not-ok again after a recovery, and for another embedder setting that fails the same way", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { gateway, reload, invalidated, configure } = await box();
    const probeLines = () => warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("readiness probe"));
    gateway.probe = FAILED;
    await reload();
    gateway.probe = OK;
    await invalidated();
    gateway.probe = FAILED;
    await invalidated();
    expect(probeLines()).toHaveLength(2);
    // Another endpoint refusing the same way: the labels are the same, the embedder is not.
    await configure({ baseUrl: "https://other.example.invalid/v1" });
    await reload();
    expect(probeLines()).toHaveLength(3);
  });

  const NOT_CHECKED = { agentId: "main", provider: "openai-compatible", embedding: { ok: false, checked: false, error: "memory embedding readiness not checked" } };

  it.each([
    ["says readiness was not checked", NOT_CHECKED],
    ["carries no verdict the core would give", { agentId: "main", provider: "openai-compatible", embedding: { ok: "yes" } }],
  ])("reads an answer that %s as no verdict, never as an ok", async (_case, answer) => {
    const { gateway, reload } = await box();
    gateway.status = withChanges();
    gateway.probe = answer;
    const status = await reload();
    expect(status.health).not.toBe("healthy");
    expect(status.vectors).toBe(0);
    expect(status.errorCode).not.toBe("status_unavailable");
  });

  it("keeps an ok verdict over an answer that did not check for under 60 minutes since its last answer, and no longer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const { gateway, probes, reload, invalidated } = await box();
    expect((await reload()).health).toBe("healthy");
    gateway.probe = NOT_CHECKED;
    expect((await invalidated()).health).toBe("healthy");
    expect(probes()).toBe(2);
    vi.setSystemTime(t0 + 61 * MINUTE);
    const lapsed = await reload();
    expect(probes()).toBe(3);
    expect(lapsed.health).toBe("degraded");
  });

  it("promotes only the core's pending reading, never one it called degraded itself", async () => {
    const { gateway, reload } = await box();
    gateway.status = gatewayStatus((legacy) => { legacy.custom.providerState.mode = "degraded"; }, {
      message: "Memory embeddings are unavailable. Search results may be incomplete.",
    });
    const status = await reload();
    expect(status.health).toBe("degraded");
    expect(status.semanticAvailable).toBe(false);
    expect(status.vectors).toBe(0);
  });

  it("does not carry an ok verdict over to another embedder setting", async () => {
    const { gateway, probes, reload, invalidated, configure } = await box();
    gateway.status = withChanges();
    expect((await reload()).health).toBe("healthy");
    // The owner moves the index onto this box while its embedder is asleep.
    await configure({ baseUrl: PROXY });
    embedder.healthy = false;
    embedder.installed = true;
    const status = await invalidated();
    expect(probes()).toBe(1);
    expect(status.health).not.toBe("healthy");
  });

  it("asks again on the next reload when only the core's own cache has answered", async () => {
    const { gateway, probes, reload } = await box();
    gateway.probe = {
      agentId: "main", provider: "openai-compatible",
      embedding: { ok: true, checked: true, cached: true, checkedAtMs: 1, cacheExpiresAtMs: 30_001 },
    };
    await reload();
    expect(probes()).toBe(1);
    gateway.probe = { ...OK, provider: "openai" };
    const status = await reload();
    expect(probes()).toBe(2);
    expect(status.errorCode).toBe("provider_mismatch");
  });

  it("waits the full window after an uncached ok, even one that names no provider", async () => {
    const { gateway, probes, reload } = await box();
    gateway.probe = { agentId: "main", embedding: { ok: true } };
    expect((await reload()).health).toBe("healthy");
    await reload();
    expect(probes()).toBe(1);
  });

  it.each(["incomplete", "unverified"])("never counts a vector index the core calls %s as searchable, whatever the probe says", async (state) => {
    const { gateway, reload } = await box();
    gateway.status = gatewayStatus((legacy) => { legacy.vector.index.state = state; });
    const status = await reload();
    expect(status.health).not.toBe("healthy");
    expect(status.semanticAvailable).toBe(false);
    expect(status.vectors).toBe(0);
  });

  it("takes the probe's provider: another one is a fallback, none is an embedder that did not start", async () => {
    let { gateway, reload } = await box();
    gateway.probe = { ...OK, provider: "openai" };
    let status = await reload();
    expect(status.provider).toBe("openai");
    expect(status.errorCode).toBe("provider_mismatch");
    expect(status.health).toBe("degraded");
    for (const ok of [true, false]) {
      ({ gateway, reload } = await box());
      gateway.probe = { agentId: "main", provider: "none", embedding: ok ? { ok } : { ok, error: "no embedding provider" } };
      status = await reload();
      expect(status.errorCode).toBe("embedder_unavailable");
      expect(status.health).toBe("degraded");
      expect(status.vectors).toBe(0);
      // Never searchable with no embedder, whatever the probe's `ok`.
      expect(status.semanticAvailable).toBe(false);
    }
  });

  it("promotes nothing when neither the probe nor memory.status names a provider", async () => {
    const { gateway, reload } = await box();
    gateway.status = gatewayStatus((legacy) => { legacy.provider = ""; });
    gateway.probe = { agentId: "main", embedding: { ok: true } };
    const status = await reload();
    expect(status.semanticAvailable).toBe(false);
    expect(status.vectors).toBe(0);
    expect(status.health).not.toBe("healthy");
  });

  it("promotes nothing over a vector index the core reports as switched off", async () => {
    const { gateway, reload } = await box();
    gateway.status = gatewayStatus((legacy) => { legacy.vector.enabled = false; });
    const status = await reload();
    expect(status.semanticAvailable).toBe(false);
    expect(status.vectors).toBe(0);
    expect(status.health).not.toBe("healthy");
  });

  it("asks again for another model in memory.status, and for another agent", async () => {
    const { gateway, probes, reload, configure } = await box();
    await reload();
    expect(probes()).toBe(1);
    gateway.status = gatewayStatus((legacy) => { legacy.model = "text-embedding-3-large"; });
    await reload();
    expect(probes()).toBe(2);
    await configure({ agents: { ownership: "explicit", defaults: { systemAgent: { agentId: "travel" } }, entries: { travel: {} } } });
    const status = await reload();
    expect(probes()).toBe(3);
    expect(gateway.calls.filter((call) => call.method === "doctor.memory.status").at(-1)?.params).toEqual({ agentId: "travel", deep: true });
    expect(status.agentId).toBe("travel");
  });

  it("asks the probe again on the one retry that an invalidation during the read causes", async () => {
    const { gateway, probes, reload, invalidate } = await box();
    // A pass finishes while the first probe is in flight.
    let first = true;
    gateway.duringProbe = () => {
      if (first) invalidate();
      first = false;
    };
    const status = await reload();
    expect(probes()).toBe(2);
    expect(status.health).toBe("healthy");
  });

  it("asks the probe once for a window of reloads, and again at once after an invalidation", async () => {
    const { probes, reload, invalidated } = await box();
    await reload();
    expect(probes()).toBe(1);
    await reload();
    expect(probes()).toBe(1);
    const status = await invalidated();
    expect(probes()).toBe(2);
    expect(status.health).toBe("healthy");
  });

  it("asks an ok verdict again no sooner than 30 minutes after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const { probes, reload } = await box();
    await reload();
    vi.setSystemTime(t0 + 29 * MINUTE);
    await reload();
    expect(probes()).toBe(1);
    vi.setSystemTime(t0 + 31 * MINUTE);
    expect((await reload()).health).toBe("healthy");
    expect(probes()).toBe(2);
  });

  it("never wakes an on-box embedder that is asleep, and holds an ok verdict only while its model is on disk", async () => {
    const { probes, reload, invalidated } = await box({ baseUrl: PROXY });
    embedder.installed = true;
    embedder.healthy = false;
    // No verdict yet: not asked, and the reading is memory.status's own.
    let status = await reload();
    expect(probes()).toBe(0);
    expect(status.health).toBe("healthy");
    // Awake: asked.
    embedder.healthy = true;
    status = await invalidated();
    expect(probes()).toBe(1);
    expect(status.health).toBe("healthy");
    expect(status.location).toBe("local");
    // Asleep again and due: not asked; the ok stands while the model is installed.
    embedder.healthy = false;
    status = await invalidated();
    expect(probes()).toBe(1);
    expect(status.health).toBe("healthy");
    // The model is gone: the ok ends, still without asking.
    embedder.installed = false;
    status = await invalidated();
    expect(probes()).toBe(1);
    expect(status.health).toBe("degraded");
    // And it does not come back by itself when the model does.
    embedder.installed = true;
    status = await invalidated();
    expect(probes()).toBe(1);
    expect(status.health).toBe("degraded");
  });

  it("never counts vectors as searchable over a not-ok probe, even where the gateway says they are", async () => {
    const { gateway, reload } = await box();
    gateway.status = gatewayStatus((legacy) => {
      (legacy.vector as Record<string, unknown>).semanticAvailable = true;
    }, { message: null });
    gateway.probe = { agentId: "main", provider: "openai-compatible", embedding: { ok: false } };
    const status = await reload();
    expect(status.semanticAvailable).toBe(false);
    expect(status.vectors).toBe(0);
    expect(status.health).toBe("degraded");
  });

  it("keeps the gateway's verdict when the on-box embedder's own checks throw, over a not-ok it held", async () => {
    const { gateway, probes, reload, invalidated } = await box({ baseUrl: PROXY });
    embedder.installed = true;
    embedder.healthy = true;
    gateway.probe = FAILED;
    expect((await reload()).health).toBe("degraded");
    expect(probes()).toBe(1);
    // The next reading cannot run the gate at all: no verdict is not what it has.
    embedder.fails = true;
    const status = await invalidated();
    expect(probes()).toBe(1);
    expect(status.health).toBe("degraded");
    expect(status.errorCode).toBe("provider_degraded");
  });

  it("never wakes the embedder behind the loopback proxy whatever provider id the file names, or none", async () => {
    // No provider in openclaw.json: the core asks for its default, `openai`,
    // and the proxy URL is still the base URL.
    const { gateway, probes, reload } = await box({ provider: "", baseUrl: PROXY });
    gateway.status = gatewayStatus((legacy) => {
      legacy.provider = "openai";
      legacy.requestedProvider = "openai";
      legacy.custom.providerState.requestedProvider = "openai";
    });
    embedder.installed = true;
    embedder.healthy = false;
    const status = await reload();
    expect(probes()).toBe(0);
    expect(status.health).toBe("healthy");
    expect(status.errorCode).toBe("");
  });

  it("never wakes the embedder through the proxy under the box's own name or address", async () => {
    const { probes, reload } = await box({ baseUrl: "http://192.0.2.20/setup-api/local-ai/embed/v1" });
    embedder.installed = true;
    embedder.healthy = false;
    const status = await reload();
    expect(probes()).toBe(0);
    expect(status.health).toBe("healthy");
  });

  it("never wakes the embedder through a proxy root that is not loopback", async () => {
    const saved = process.env.CLAWBOX_LOCAL_AI_PROXY_BASE_URL;
    process.env.CLAWBOX_LOCAL_AI_PROXY_BASE_URL = "http://proxy.example.invalid/box";
    try {
      const { probes, reload } = await box({ baseUrl: "http://proxy.example.invalid/box/setup-api/local-ai/embed/v1" });
      embedder.installed = true;
      embedder.healthy = false;
      const status = await reload();
      expect(probes()).toBe(0);
      expect(status.health).toBe("healthy");
    } finally {
      if (saved === undefined) delete process.env.CLAWBOX_LOCAL_AI_PROXY_BASE_URL;
      else process.env.CLAWBOX_LOCAL_AI_PROXY_BASE_URL = saved;
    }
  });

  it("keeps a not-ok verdict over an on-box embedder that is still asleep, however long ago it was asked", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const { gateway, probes, reload } = await box({ baseUrl: PROXY });
    embedder.installed = true;
    embedder.healthy = true;
    gateway.probe = FAILED;
    expect((await reload()).health).toBe("degraded");
    embedder.healthy = false;
    gateway.probe = OK;
    for (const later of [11 * MINUTE, 3 * 60 * MINUTE]) {
      vi.setSystemTime(t0 + later);
      const status = await reload();
      expect(probes()).toBe(1);
      expect(status.health).toBe("degraded");
      expect(status.errorCode).toBe("provider_degraded");
    }
  });

  it("lets a re-ask the core answers not-ok replace an ok verdict", async () => {
    for (const failed of [FAILED, { agentId: "main", embedding: { ok: false, error: "gateway memory check failed: x" } }]) {
      const { gateway, reload, invalidated } = await box();
      expect((await reload()).health).toBe("healthy");
      gateway.probe = failed;
      const status = await invalidated();
      expect(status.health).toBe("degraded");
      expect(status.errorCode).toBe("provider_degraded");
      expect(status.vectors).toBe(0);
    }
  });

  it("keeps an ok verdict through calls that fail for under 60 minutes since its last answer, and no longer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const { gateway, probes, reload } = await box();
    expect((await reload()).health).toBe("healthy");
    gateway.probe = new Error("socket hang up");
    vi.setSystemTime(t0 + 31 * MINUTE);
    expect((await reload()).health).toBe("healthy");
    expect(probes()).toBe(2);
    vi.setSystemTime(t0 + 59 * MINUTE);
    expect((await reload()).health).toBe("healthy");
    expect(probes()).toBe(3);
    // Not asked again yet (10 minutes after the last failed call), and the ok has lapsed.
    vi.setSystemTime(t0 + 61 * MINUTE);
    const lapsed = await reload();
    expect(probes()).toBe(3);
    expect(lapsed.health).toBe("degraded");
    expect(lapsed.errorCode).toBe("provider_degraded");
    // A later ask the core answers ok is a verdict again.
    gateway.probe = OK;
    vi.setSystemTime(t0 + 70 * MINUTE);
    expect((await reload()).health).toBe("healthy");
    expect(probes()).toBe(4);
  });

  it.each([
    ["the handler's own failure", { agentId: "main", embedding: { ok: false, error: "gateway memory check failed: x" } }],
    ["no memory search manager", { agentId: "main", searchRuntimeRegistered: true, embedding: { ok: false, error: "memory search unavailable" } }],
  ])("reads an answer that names no provider (%s) as degraded, keeping memory.status's provider", async (_case, answer) => {
    const { gateway, reload } = await box();
    gateway.probe = answer;
    const status = await reload();
    expect(status.health).toBe("degraded");
    expect(status.errorCode).toBe("provider_degraded");
    expect(status.provider).toBe("openai-compatible");
  });

  it("keeps the provider the last uncached probe named over a cached answer's echo of the configuration", async () => {
    const { gateway, reload, invalidated } = await box();
    gateway.probe = { ...OK, provider: "openai" };
    expect((await reload()).errorCode).toBe("provider_mismatch");
    gateway.probe = {
      agentId: "main", provider: "openai-compatible",
      embedding: { ok: true, checked: true, cached: true, checkedAtMs: 1, cacheExpiresAtMs: 30_001 },
    };
    const status = await invalidated();
    expect(status.provider).toBe("openai");
    expect(status.errorCode).toBe("provider_mismatch");
    expect(status.health).toBe("degraded");
  });

  it("reads a failure the core answers from its own cache as not ok", async () => {
    const { gateway, reload } = await box();
    gateway.probe = {
      agentId: "main", provider: "openai-compatible",
      embedding: { ok: false, error: "embedding request timed out", checked: true, cached: true, checkedAtMs: 1, cacheExpiresAtMs: 30_001 },
    };
    const status = await reload();
    expect(status.health).toBe("degraded");
    expect(status.errorCode).toBe("provider_degraded");
  });

  it.each(["local", "ollama"])("never probes OpenClaw's %s embedder", async (provider) => {
    const { gateway, probes, reload } = await box({ provider, baseUrl: null });
    gateway.status = gatewayStatus((legacy) => {
      legacy.provider = provider;
      legacy.requestedProvider = provider;
      legacy.custom.providerState.requestedProvider = provider;
    });
    const status = await reload();
    expect(probes()).toBe(0);
    expect(status.health).toBe("healthy");
    expect(status.errorCode).toBe("");
  });

  it("asks nothing when openclaw.json cannot say which embedder it names", async () => {
    const { probes, reload } = await box({ config: false });
    const status = await reload();
    expect(probes()).toBe(0);
    expect(status.health).toBe("healthy");
  });

  it("asks a not-ok verdict again no sooner than 10 minutes after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = Date.now();
    const { gateway, probes, reload } = await box();
    gateway.probe = FAILED;
    expect((await reload()).health).toBe("degraded");
    gateway.probe = OK;
    vi.setSystemTime(t0 + 9 * MINUTE);
    expect((await reload()).health).toBe("degraded");
    expect(probes()).toBe(1);
    vi.setSystemTime(t0 + 11 * MINUTE);
    expect((await reload()).health).toBe("healthy");
    expect(probes()).toBe(2);
  });

  /** TASK-4154: a rebuild that cannot work stopped the assistant for nothing. */
  describe("the automatic rebuild of a keyword-only index", () => {
    afterEach(() => {
      delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
      delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
    });

    /** `box()` over a keyword-only index, counting the passes started and the gateway stops. */
    async function keywordOnlyBox(options: { baseUrl?: string } = {}) {
      process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
      process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
      const at = await box(options);
      at.gateway.status = gatewayStatus((legacy) => { legacy.vector.index.state = "empty"; });
      const argv = path.join(tmpDir, "core-argv");
      const indexer = path.join(tmpDir, "openclaw-indexes");
      await fs.writeFile(indexer, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${argv}\n`, { mode: 0o755 });
      process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = indexer;
      const ops = await import("@/lib/openclaw-auth-ops");
      const stops = vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
      const { memoryPassSettled, startMemoryIndex } = await lib();
      const rebuilds = async () => {
        await memoryPassSettled();
        return (await fs.readFile(argv, "utf8").catch(() => "")).split("\n").filter((line) => line.startsWith("memory index"));
      };
      return { ...at, stops, rebuilds, startMemoryIndex };
    }
    const FORCED = "memory index --agent main --force";

    it.each([
      ["failed", FAILED],
      ["got no answer", new Error("socket hang up")],
    ])("stops no gateway while the embedder's probe %s, and rebuilds once when a later read finds it good", async (_how, probe) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Date.now();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { gateway, reload, rebuilds, stops } = await keywordOnlyBox();
      gateway.probe = probe;
      const status = await reload();
      expect(status.errorCode).toBe("index_keyword_only");
      expect(JSON.stringify(status)).not.toContain("autoRebuildHeld");
      expect(await rebuilds()).toEqual([]);
      expect(stops).not.toHaveBeenCalled();

      gateway.probe = OK;
      vi.setSystemTime(t0 + 11 * MINUTE);
      await reload();
      expect(await rebuilds()).toEqual([FORCED]);
      await reload();
      expect(await rebuilds()).toEqual([FORCED]);
      expect(stops).toHaveBeenCalledTimes(1);
      const asked = warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("one full rebuild"));
      expect(asked).toHaveLength(1);
      expect(asked[0]).not.toContain("answers");
    });

    it("starts none with no embedder configured, until the core's default passes its probe", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Date.now();
      const { gateway, reload, rebuilds, stops, configure } = await keywordOnlyBox();
      await configure({ provider: undefined, baseUrl: null });
      gateway.status = gatewayStatus((legacy) => {
        legacy.vector.index.state = "empty";
        legacy.provider = legacy.requestedProvider = legacy.custom.providerState.requestedProvider = "openai";
      });
      gateway.probe = { ...FAILED, provider: "openai" };
      expect((await reload()).errorCode).toBe("index_keyword_only");
      expect(await rebuilds()).toEqual([]);
      expect(stops).not.toHaveBeenCalled();
      // An OpenAI key alone, or one agent's own "openai", reads the same but passes.
      gateway.probe = { ...OK, provider: "openai" };
      vi.setSystemTime(t0 + 11 * MINUTE);
      await reload();
      expect(await rebuilds()).toEqual([FORCED]);
    });

    it.each([
      ["an embedder set", false],
      ["no embedder configured", true],
    ])("asks the probe over a keyword-only index the core calls ready, with %s", async (_how, unset) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Date.now();
      const { gateway, probes, reload, rebuilds, stops, configure } = await keywordOnlyBox();
      if (unset) await configure({ provider: undefined, baseUrl: null });
      gateway.status = gatewayStatus((legacy) => {
        legacy.vector.index.state = "empty";
        if (unset) legacy.provider = legacy.requestedProvider = legacy.custom.providerState.requestedProvider = "openai";
      }, { status: "ready", message: null });
      const provider = unset ? "openai" : FAILED.provider;
      gateway.probe = { ...FAILED, provider };
      expect((await reload()).errorCode).toBe("index_keyword_only");
      expect(probes()).toBe(1);
      expect(await rebuilds()).toEqual([]);
      expect(stops).not.toHaveBeenCalled();
      gateway.probe = { ...OK, provider };
      vi.setSystemTime(t0 + 11 * MINUTE);
      await reload();
      expect(await rebuilds()).toEqual([FORCED]);
    });

    it("lets a newer held reading outweigh the older one it was asked with", async () => {
      const { gateway, reload, rebuilds } = await keywordOnlyBox();
      const { parseMemoryStatus, rebuildKeywordOnlyIndex, DEFAULT_MEMORY_SCHEDULE } = await lib();
      const older = await parseMemoryStatus(KEYWORD_ONLY_STATUS, { status: "idle" } as never, DEFAULT_MEMORY_SCHEDULE, new Date(), null, "openai-compatible");
      expect(older).toMatchObject({ agentId: "main", errorCode: "index_keyword_only", autoRebuildHeld: false });
      gateway.probe = FAILED;
      await reload();
      expect(await rebuildKeywordOnlyIndex(older)).toBe(false);
      expect(await rebuilds()).toEqual([]);
    });

    it("starts none over a reading with no embedder set and no probe in it", async () => {
      const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
      const [row] = KEYWORD_ONLY_STATUS as Array<{ status: Record<string, unknown> }>;
      const read = (configured: string, probe?: boolean) => parseMemoryStatus(
        [{ ...row, status: { ...row.status, provider: "openai", requestedProvider: "openai" }, embeddingProbe: probe === undefined ? undefined : { ok: probe } }],
        { status: "idle" } as never, DEFAULT_MEMORY_SCHEDULE, new Date(), null, configured,
      );
      expect((await read("")).autoRebuildHeld).toBe(true);
      expect((await read("", true)).autoRebuildHeld).toBe(false);
      expect((await read("openai")).autoRebuildHeld).toBe(false);
      expect((await read("openai", false)).autoRebuildHeld).toBe(true);
    });

    it("is not held for good by an on-box embedder that failed once and then went to sleep", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Date.now();
      embedder.healthy = true;
      const { gateway, probes, reload, rebuilds } = await keywordOnlyBox({ baseUrl: PROXY });
      gateway.probe = FAILED;
      await reload();
      embedder.healthy = false;
      vi.setSystemTime(t0 + 9 * MINUTE);
      await reload();
      expect(await rebuilds()).toEqual([]);
      vi.setSystemTime(t0 + 11 * MINUTE);
      await reload();
      expect(probes()).toBe(1);
      expect(await rebuilds()).toEqual([FORCED]);
    });

    it("judges the retry of a failed rebuild on a fresh probe, not on the old reading it answers with", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = Date.now();
      const { gateway, reload, rebuilds } = await keywordOnlyBox();
      await fs.appendFile(process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN as string, "exit 1\n");
      await reload();
      expect(await rebuilds()).toEqual([FORCED]);
      gateway.probe = FAILED;
      vi.setSystemTime(t0 + 31 * MINUTE);
      const { getMemoryStatus, readMemoryRunState, warmMemoryStatusCache } = await lib();
      expect((await getMemoryStatus()).errorCode).toBe("index_keyword_only");
      await warmMemoryStatusCache();
      // The status read asks behind its answer: time for a wrong ask to start.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await rebuilds()).toEqual([FORCED]);
      // Good again: the one read that finds it so is enough.
      gateway.probe = OK;
      vi.setSystemTime(t0 + 42 * MINUTE);
      await getMemoryStatus();
      // Nothing awaits that pass, and its process runs before it is registered:
      // its own record says when it has ended, and `rebuilds` waits for the rest.
      await vi.waitFor(async () => {
        const run = await readMemoryRunState();
        expect(run.startedAtMs).toBeGreaterThanOrEqual(t0 + 42 * MINUTE);
        expect(run.status).toBe("failed");
      }, { timeout: 10_000 });
      expect(await rebuilds()).toEqual([FORCED, FORCED]);
    });

    it("leaves the owner's Full reindex and the rebuild after an embedder change alone", async () => {
      const { gateway, reload, rebuilds, startMemoryIndex } = await keywordOnlyBox();
      gateway.probe = FAILED;
      await reload();
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      expect(await rebuilds()).toEqual([FORCED]);
      expect((await startMemoryIndex("full", "manual", { embedderChanged: true })).accepted).toBe(true);
      expect(await rebuilds()).toEqual([FORCED, FORCED]);
    });
  });
});

describe("the status cache", () => {
  /**
   * The probe boots a whole OpenClaw process, ~8 s on a Jetson. Settings →
   * Local AI polls the inventory every five seconds and blocked on that probe
   * whenever the cache had aged out — a skeleton for eight seconds every half
   * minute. A stale reading must be answered at once and refreshed behind it;
   * only a caller with no reading at all waits.
   */
  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
    vi.useRealTimers();
    // A clock spy a failed assertion left behind would put every later test
    // in this file 300 s ahead.
    vi.restoreAllMocks();
  });

  it("never blocks the caller that peeks, and starts the probe for it", async () => {
    const calls = path.join(tmpDir, "peek-calls");
    const script = path.join(tmpDir, "slow-openclaw");
    await fs.writeFile(script, `#!/bin/sh\necho x >> ${calls}\nsleep 1\ncat <<'JSON'\n${JSON.stringify(REAL_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    vi.resetModules();
    const { peekMemoryStatus } = await import("@/lib/clawkeep-memory");

    // Cold: no reading yet, and the caller is not made to wait for one.
    const started = performance.now();
    expect(peekMemoryStatus()).toBeNull();
    expect(performance.now() - started).toBeLessThan(200);

    // ...but the probe it started fills the cache, so the next peek answers.
    await new Promise((r) => setTimeout(r, 1500));
    expect(peekMemoryStatus()?.available).toBe(true);
    // One probe for the burst, not one per peek.
    peekMemoryStatus();
    expect((await fs.readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  it("answers a stale reading immediately and refreshes it in the background", async () => {
    const calls = path.join(tmpDir, "calls");
    const script = path.join(tmpDir, "slow-openclaw");
    await fs.writeFile(script, `#!/bin/sh\necho x >> ${calls}\nsleep 1\ncat <<'JSON'\n${JSON.stringify(REAL_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    vi.resetModules();
    const { getMemoryStatus } = await import("@/lib/clawkeep-memory");

    // Cold: the only time a reader waits on the probe.
    const first = await getMemoryStatus();
    expect(first.available).toBe(true);
    expect((await fs.readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);

    // Aged out: the stale reading comes back at once, not after the probe.
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow + 300_000);
    const started = performance.now();
    const stale = await getMemoryStatus();
    expect(performance.now() - started).toBeLessThan(500);
    expect(stale.available).toBe(true);

    // ...and the probe ran again behind it, exactly once for the burst.
    await getMemoryStatus();
    await new Promise((r) => setTimeout(r, 1500));
    expect((await fs.readFile(calls, "utf8")).trim().split("\n")).toHaveLength(2);
    vi.restoreAllMocks();
  });

  it("keeps answering at once after an invalidation, rather than blocking on the probe", async () => {
    // A finished run invalidates the reading. Dropping it outright made the
    // panel's very next read — the one right after "Index now" — wait on the
    // cold probe for the whole pass. Stale is answered now, fresh follows.
    const script = path.join(tmpDir, "slow-openclaw");
    await fs.writeFile(script, `#!/bin/sh\nsleep 1\ncat <<'JSON'\n${JSON.stringify(REAL_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    vi.resetModules();
    const { getMemoryStatus, invalidateMemoryStatusCache } = await import("@/lib/clawkeep-memory");
    await getMemoryStatus();
    invalidateMemoryStatusCache();
    const started = performance.now();
    expect((await getMemoryStatus()).available).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
    await new Promise((r) => setTimeout(r, 1500));
  });

  it("answers the run state as it is when the cold probe returns, not as it was when it started", async () => {
    // The panel's read after a short run used to say "running" for a pass
    // that had finished during the probe — the run state was read before
    // the eight-second probe and handed back unchanged.
    const script = path.join(tmpDir, "slow-openclaw");
    await fs.writeFile(script, `#!/bin/sh\nsleep 1\ncat <<'JSON'\n${JSON.stringify(REAL_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    vi.resetModules();
    const { getMemoryStatus } = await import("@/lib/clawkeep-memory");
    const pending = getMemoryStatus();
    await new Promise((r) => setTimeout(r, 300));
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "succeeded", mode: "full", trigger: "manual",
      startedAtMs: Date.now() - 9_000, finishedAtMs: Date.now(), durationMs: 9_000, error: "", childPid: 0,
    }));
    expect((await pending).run.status).toBe("succeeded");
  });

  /**
   * F-C of the real-browser sweep: the read that flipped the card's `running`
   * off carried the MID-REBUILD reading (identity "mismatched", one pending
   * file) because the probe behind it had started before the run settled and
   * `invalidateMemoryStatusCache` ran, and finished after. At the slow cadence
   * that followed, the amber "Run a full reindex" banner sat for 30 s over an
   * index that had just been rebuilt.
   *
   * The CLI is a script that answers a DIFFERENT payload per call, so the
   * tests can tell which probe's reading a caller was handed, and it HOLDS
   * each answer until the test releases it, so "that probe is in flight" is
   * read off the counter rather than guessed from a sleep. Asked to index it
   * holds the same way, so a run's finish — the real one, in
   * `startMemoryIndex` — lands at the moment the test chose. Every hold is
   * bounded, so a probe a failing test forgot cannot outlive it.
   */
  async function withProbeAnswers(identities: string[]): Promise<{
    mod: typeof import("@/lib/clawkeep-memory");
    probes: () => Promise<number>;
    /** Lets probe N answer. */
    release: (n: number) => Promise<void>;
    /** Lets the held index run exit 0 — the real finish follows. */
    releaseIndex: () => Promise<void>;
    /** Waits until probe N has been spawned (it is then held). */
    untilProbes: (n: number) => Promise<void>;
    /** Waits until a peek reads that identity. */
    untilPeek: (identity: string) => Promise<void>;
  }> {
    for (const [i, identity] of identities.entries()) {
      const payload = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<{
        status: { custom: { indexIdentity: { status: string } } };
      }>;
      payload[0].status.custom.indexIdentity.status = identity;
      await fs.writeFile(path.join(tmpDir, `answer-${i + 1}.json`), JSON.stringify(payload));
    }
    const counter = path.join(tmpDir, "probe-count");
    const script = path.join(tmpDir, "gated-openclaw");
    // The count is taken BEFORE the hold, so a test can settle a run while a
    // known probe is in flight; a call past the last answer repeats it.
    await fs.writeFile(script, [
      "#!/bin/sh",
      'hold() { i=0; while [ ! -e "$1" ] && [ "$i" -lt 500 ]; do sleep 0.02; i=$((i+1)); done; }',
      `if [ "$2" = index ]; then hold "${tmpDir}/go-index"; exit 0; fi`,
      `n=$(cat "${counter}" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "${counter}"`,
      `hold "${tmpDir}/go-$n"`,
      `[ "$n" -gt ${identities.length} ] && n=${identities.length}`,
      `cat "${tmpDir}/answer-$n.json"`,
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    vi.resetModules();
    const mod = await import("@/lib/clawkeep-memory");
    const probes = async () => Number((await fs.readFile(counter, "utf8").catch(() => "0")).trim());
    const until = async (what: string, ready: () => Promise<boolean>) => {
      for (let i = 0; i < 250; i++) {
        if (await ready()) return;
        await settle(20);
      }
      throw new Error(`${what} never happened`);
    };
    return {
      mod,
      probes,
      release: (n) => fs.writeFile(path.join(tmpDir, `go-${n}`), ""),
      releaseIndex: () => fs.writeFile(path.join(tmpDir, "go-index"), ""),
      untilProbes: (n) => until(`probe ${n}`, async () => (await probes()) >= n),
      untilPeek: (identity) => until(`a peek of ${identity}`, async () => mod.peekMemoryStatus()?.indexIdentity === identity),
    };
  }

  const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("probes once more when a run settled under the probe, and answers the caller with that reading", async () => {
    const { mod, probes, release, untilProbes } = await withProbeAnswers(["mismatched", "valid"]);
    const pending = mod.getMemoryStatus();
    await untilProbes(1);
    // A run finishes while the first probe is still in flight.
    mod.invalidateMemoryStatusCache();
    await release(1);
    await untilProbes(2);
    await release(2);
    const status = await pending;
    // The caller gets the second probe's reading, never the straddled one.
    expect(status.indexIdentity).toBe("valid");
    expect(await probes()).toBe(2);
    // ...and that reading is fresh and settled: the next read is answered
    // from it, with no third process booted behind it (a third would be held,
    // and would show on the counter).
    expect((await mod.getMemoryStatus()).indexIdentity).toBe("valid");
    await settle(100);
    expect(await probes()).toBe(2);
  });

  it("serves a probe nothing invalidated as it is, without a second process", async () => {
    const { mod, probes, release, untilProbes } = await withProbeAnswers(["mismatched", "valid"]);
    const pending = mod.getMemoryStatus();
    await untilProbes(1);
    await release(1);
    expect((await pending).indexIdentity).toBe("mismatched");
    await settle(100);
    expect(await probes()).toBe(1);
  });

  it("retries once and never loops when the retry straddles as well; the read after it pays the probe that settles", async () => {
    const { mod, probes, release, untilProbes } = await withProbeAnswers(["mismatched", "mismatched", "valid"]);
    const pending = mod.getMemoryStatus();
    await untilProbes(1);
    mod.invalidateMemoryStatusCache();
    await release(1);
    // A second run settles under the retry.
    await untilProbes(2);
    mod.invalidateMemoryStatusCache();
    await release(2);
    // Bounded: the caller is answered after the retry, with its reading, and
    // no third probe starts on its own.
    const status = await pending;
    expect(status.indexIdentity).toBe("mismatched");
    await settle(100);
    expect(await probes()).toBe(2);
    // That reading predates the last change, and nothing is running: the next
    // read waits for one more probe rather than serving it — the settled
    // index is what it is answered with.
    const next = mod.getMemoryStatus();
    await untilProbes(3);
    await release(3);
    expect((await next).indexIdentity).toBe("valid");
    expect(mod.peekMemoryStatus()?.indexIdentity).toBe("valid");
    await settle(100);
    expect(await probes()).toBe(3);
  });

  it("keeps the reading it had while the retry runs, rather than showing the mid-run one to a peek", async () => {
    // A peek during the retry is answered with the pre-run reading — stale,
    // but the index as it was — not with the straddled probe's. The third
    // answer differs from the first so the last peek proves the retried
    // reading REPLACED the pre-run one rather than merely matching it.
    const { mod, probes, release, untilProbes } = await withProbeAnswers(["valid", "mismatched", "missing"]);
    const warm = mod.warmMemoryStatusCache();
    await untilProbes(1);
    await release(1);
    await warm;
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(realNow + 300_000);
    const refreshed = mod.warmMemoryStatusCache();
    await untilProbes(2);
    mod.invalidateMemoryStatusCache();
    await release(2);
    // The straddled "mismatched" reading came back and was thrown away; the
    // retry is in flight, and the peek still reads the index as it was.
    await untilProbes(3);
    expect(mod.peekMemoryStatus()?.indexIdentity).toBe("valid");
    await release(3);
    await refreshed;
    expect(mod.peekMemoryStatus()?.indexIdentity).toBe("missing");
    await settle(100);
    expect(await probes()).toBe(3);
  });

  /**
   * The two reads the sweep actually saw, driven through the REAL finish in
   * `startMemoryIndex` with a held indexer: the card holds a reading, so it
   * never waits on a probe the way the cold callers above do — what it is
   * answered with after the pass is `getMemoryStatus`'s rule, not the
   * retry's.
   */
  it("answers the read after a run with the settled reading, not one a probe took while the pass was writing the index", async () => {
    // The pre-run reading, the one a TTL probe takes mid-pass, the post-run one.
    const { mod, probes, release, releaseIndex, untilProbes, untilPeek } =
      await withProbeAnswers(["valid", "mismatched", "valid"]);
    const warm = mod.warmMemoryStatusCache();
    await untilProbes(1);
    await release(1);
    await warm;
    expect((await mod.startMemoryIndex("full", "manual")).accepted).toBe(true);
    // The cache ages past its TTL during the pass; the card's poll is answered
    // at once from the pre-run reading and kicks a probe behind it, as ever.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_000);
    const during = await mod.getMemoryStatus();
    expect(during.run.status).toBe("running");
    expect(during.indexIdentity).toBe("valid");
    // That probe comes back while the pass is still writing: stored — a
    // reading is a reading while the run is going — but never settled.
    await untilProbes(2);
    await release(2);
    await untilPeek("mismatched");
    // The pass ends; the finish starts the post-run probe and holds nothing.
    await releaseIndex();
    await untilProbes(3);
    // The read that flips the card out of "running" WAITS for that probe
    // rather than answering from the mid-pass reading...
    let answered = false;
    const flip = mod.getMemoryStatus().then((s) => { answered = true; return s; });
    await settle(200);
    expect(answered).toBe(false);
    await release(3);
    const status = await flip;
    expect(status.run.status).toBe("succeeded");
    expect(status.indexIdentity).toBe("valid");
    expect(await probes()).toBe(3);
    // ...and that reading is settled: the next read is answered from it.
    expect((await mod.getMemoryStatus()).indexIdentity).toBe("valid");
    await settle(100);
    expect(await probes()).toBe(3);
  });

  it("answers the read after a run with the retried reading when the run settled under a probe, even for a caller that held one", async () => {
    // The owner pressed Full reindex OVER the amber banner: the pre-run
    // reading says "mismatched" too, so answering it after the pass would
    // have drawn the same banner over the rebuilt index.
    const { mod, probes, release, releaseIndex, untilProbes } =
      await withProbeAnswers(["mismatched", "mismatched", "valid"]);
    const warm = mod.warmMemoryStatusCache();
    await untilProbes(1);
    await release(1);
    await warm;
    expect((await mod.startMemoryIndex("full", "manual")).accepted).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 300_000);
    expect((await mod.getMemoryStatus()).run.status).toBe("running");
    // The TTL probe is in flight when the pass ends: the finish settles under
    // it, it is retried, and the read after the pass waits for the retry.
    await untilProbes(2);
    await releaseIndex();
    await release(2);
    await untilProbes(3);
    let answered = false;
    const flip = mod.getMemoryStatus().then((s) => { answered = true; return s; });
    await settle(200);
    expect(answered).toBe(false);
    await release(3);
    const status = await flip;
    expect(status.run.status).toBe("succeeded");
    expect(status.indexIdentity).toBe("valid");
    expect(await probes()).toBe(3);
    await settle(100);
    expect(await probes()).toBe(3);
  });
});

describe("the switch, read where the run actually starts", () => {
  it("refuses a start while Memory Shard is off, and leaves no lock behind", async () => {
    // Both callers check the switch before they get here, and neither check is
    // the authorisation: resolveIndexMode can wait seconds on a cold CLI probe,
    // and a switch flipped inside that window would otherwise start the very
    // pass it forbids. Read inside the lock, the two are on one side of it.
    shard.enabled = false;
    const { startMemoryIndex } = await lib();
    const { accepted, declined } = await startMemoryIndex("full", "manual");
    expect(accepted).toBe(false);
    expect(declined).toBe("disabled");
    // The lock is handed back rather than left for the next caller to trip on,
    // and nothing was written that would show as a run in the panel.
    for (const left of ["memory-index.lock", "memory-index-state.json"]) {
      expect(await fs.access(path.join(tmpDir, left)).then(() => true, () => false)).toBe(false);
    }
  });
});

describe("how a run ends", () => {
  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
  });

  const settledRun = () => settledMemoryRun(tmpDir);

  it("reports a busy model migration as such, within milliseconds — never as interrupted", async () => {
    // `flock -n` exits in a couple of milliseconds when ensure-local-embeddings
    // holds the lock, inside the state write. With the listeners attached
    // after that write, the exit went unseen and the reconcile later called
    // the run interrupted — advice that fails identically on the retry.
    const lock = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = lock;
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = "true";
    const holder = spawn("flock", ["--no-fork", lock, "sleep", "5"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 300));
    vi.resetModules();
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    try {
      const started = performance.now();
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      const run = await settledRun();
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(run.status).toBe("failed");
      expect(run.error).toContain("still being set up");
      expect(run.errorCode).toBe("migration_busy");
      expect(run.error).not.toContain("interrupted");
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("keeps the CLI's own reason for the failure, where the box can be read", async () => {
    // The run is spawned with the CLI's stderr thrown away, so a pass that
    // died in 1.3 s left the owner with the catch-all "check that the
    // embedding model is available" — about an embedder that was answering
    // 200s — and nothing anywhere on the box said why. The sentence the owner
    // gets is still the fixed one (raw CLI output never crosses the API
    // boundary), but the reason now reaches the device log.
    const script = path.join(tmpDir, "fake-index");
    await fs.writeFile(script, [
      "#!/bin/sh",
      "echo 'loading index...' >&2",
      "echo 'vector dimension mismatch: index 768, model 1024' >&2",
      "exit 1",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      const run = await settledRun();
      expect(run.status).toBe("failed");
      expect(run.error).toContain("Check that the embedding model is available");
      expect(run.errorCode).toBe("index_failed");
      const logged = warn.mock.calls.map((call) => call.join(" ")).join("\n");
      expect(logged).toContain("vector dimension mismatch: index 768, model 1024");
      // The LAST word it said, not the whole transcript.
      expect(logged).not.toContain("loading index...");
    } finally {
      warn.mockRestore();
    }
  });

  it("says a run killed from outside was interrupted, not that the model is broken", async () => {
    // The OOM killer, an operator, a service restart: none of them is the
    // embedding model's fault, and the old message sent the owner to check
    // a model that was fine.
    const script = path.join(tmpDir, "fake-index");
    await fs.writeFile(script, `#!/bin/sh\nexec sleep 5\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    vi.resetModules();
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
    let childPid = 0;
    for (let i = 0; i < 100 && !childPid; i++) {
      childPid = JSON.parse(await fs.readFile(path.join(tmpDir, "memory-index-state.json"), "utf8")).childPid;
      if (!childPid) await new Promise((r) => setTimeout(r, 20));
    }
    await new Promise((r) => setTimeout(r, 100));
    // Never signal pid 0: on Unix that targets this whole process group —
    // the test runner included — so a run that never recorded its child must
    // fail here, not kill the suite.
    expect(childPid).toBeGreaterThan(0);
    process.kill(childPid, "SIGKILL");
    const run = await settledRun();
    expect(run.status).toBe("failed");
    expect(run.error).toContain("interrupted");
    expect(run.errorCode).toBe("interrupted");
    expect(run.error).not.toContain("embedding model");
  });

  it("arms no clock that could end a pass, and records which process is running it", async () => {
    // A pass runs for as long as it needs: a full re-embed of 18,114 files on
    // the on-box 4B model needs several hours, and the two-hour timer this
    // module used to arm killed it every time, its unfinished rebuild never
    // published. Nothing here waits that long for anything else, so any timer
    // of an hour or more is that limit coming back under another name.
    const script = path.join(tmpDir, "fake-index");
    await fs.writeFile(script, `#!/bin/sh\nexec sleep 30\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    vi.resetModules();
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const timeouts = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      delays.push(Number(ms ?? 0));
      return realSetTimeout(fn, ms, ...rest);
    }) as unknown as typeof setTimeout);
    let childPid = 0;
    try {
      const { startMemoryIndex, readMemoryRunState } = await import("@/lib/clawkeep-memory");
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      let childStartKey = "";
      for (let i = 0; i < 100 && !childPid; i++) {
        const onDisk = JSON.parse(await fs.readFile(path.join(tmpDir, "memory-index-state.json"), "utf8"));
        childPid = onDisk.childPid;
        childStartKey = onDisk.childStartKey;
        if (!childPid) await new Promise((r) => realSetTimeout(r, 20));
      }
      expect(childPid).toBeGreaterThan(0);
      // The record names the process, not only its number.
      expect(childStartKey).not.toBe("");
      expect(childStartKey).toBe(processStartKey(childPid));
      expect((await readMemoryRunState()).status).toBe("running");
      expect(Math.max(0, ...delays)).toBeLessThan(60 * 60_000);
    } finally {
      timeouts.mockRestore();
      // Never signal pid 0 (see the test above).
      if (childPid > 0) process.kill(childPid, "SIGKILL");
    }
    expect((await settledRun()).status).toBe("failed");
  });
});

/**
 * TASK-1024: a box that had Memory Shard indexed before 4.0.
 *
 * The 4.0 core changed how text is cut into chunks, so every index built
 * before it is one the core disowns. It says so in the status payload — and
 * ClawBox read three spellings of `indexIdentity.status` and answered
 * "unknown" to the one the new core actually sends, so the panel showed a
 * healthy-looking nothing, "Index now" ran the incremental pass that cannot
 * succeed against a disowned index, and the failure fell through to "check
 * that the embedding model is available" about a model that was answering.
 *
 * The payloads below are the captured one from a real box with only the
 * fields under test changed, so a CLI that renames them breaks this.
 */
describe("an index the update left behind", () => {
  function payloadWith(
    identity: Record<string, unknown> | null,
    extra: Record<string, unknown> = {},
  ): unknown {
    const payload = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<{ status: Record<string, unknown> }>;
    const custom = payload[0].status.custom as Record<string, unknown>;
    if (identity) custom.indexIdentity = identity;
    else delete custom.indexIdentity;
    Object.assign(payload[0].status, extra);
    return payload;
  }

  async function read(raw: unknown) {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    return await parseMemoryStatus(raw, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
  }

  /** The shape the customer's box reported, with the core's own wording. */
  const CHUNKING_VERDICT = {
    status: "stale",
    reason: "index chunking implementation changed",
    owner: "openclaw",
    code: "chunking_version",
  };

  it("reads the core's chunking verdict whatever it calls the status", async () => {
    const status = await read(payloadWith(CHUNKING_VERDICT));
    expect(status.indexIdentity).toBe("mismatched");
    expect(status.indexIdentityCode).toBe("chunking_version");
    expect(status.health).toBe("degraded");
  });

  it("sends the owner to the button instead of to the embedding model", async () => {
    const status = await read(payloadWith(CHUNKING_VERDICT));
    expect(status.errorCode).toBe("index_rebuild_required");
    expect(status.error).toContain("rebuilt after the update");
    expect(status.error).not.toContain("embedding model");
  });

  it("still blames the model when the model is what changed", async () => {
    // Not every mismatch is the update's doing, and an owner who moved memory
    // onto another embedder must not be told to wait for a rebuild that will
    // not help them.
    const status = await read(payloadWith({ status: "mismatched", code: "embedding_model" }));
    expect(status.errorCode).toBe("index_identity_mismatched");
    expect(status.error).toContain("configured embedding model");
  });

  it("does not invent a verdict out of a status it does not recognise", async () => {
    // A word with no reason and no code behind it is a core reporting
    // something this build has never heard of — not a core reporting a fault.
    const status = await read(payloadWith({ status: "provisional" }));
    expect(status.indexIdentity).toBe("unknown");
    expect(status.errorCode).toBe("");
  });

  it("is silent about an identity block the core did not send at all", async () => {
    const status = await read(payloadWith(null));
    expect(status.indexIdentity).toBe("unknown");
    expect(status.indexIdentityCode).toBe("");
    expect(status.errorCode).toBe("");
  });

  it("names a provider the core fell back to, which used to be invisible", async () => {
    // The half of TASK-1024 a full reindex could not fix: the configuration
    // says one embedder and the core is using another, so the rebuilt index
    // is rebuilt with the wrong model and search is no better afterwards.
    const status = await read(payloadWith(null, { requestedProvider: "openai-compatible", provider: "ollama" }));
    expect(status.requestedProvider).toBe("openai-compatible");
    expect(status.errorCode).toBe("provider_mismatch");
    expect(status.error).toContain("Re-run Memory Shard setup");
    expect(status.health).toBe("degraded");
  });

  it("names the fallback FIRST, because rebuilding under it is wasted work", async () => {
    const status = await read(
      payloadWith(CHUNKING_VERDICT, { requestedProvider: "openai-compatible", provider: "ollama" }),
    );
    expect(status.indexIdentity).toBe("mismatched");
    expect(status.errorCode).toBe("provider_mismatch");
  });

  it("does not call a provider the config never pinned a fallback", async () => {
    // `auto` is a value this box's own boot script recognises and migrates
    // (scripts/ensure-local-embeddings.sh, `""|auto|ollama`). It means "pick
    // one", so the core resolving it IS the configuration being honoured —
    // and calling that a fallback would put an amber banner, a degraded chip
    // and "re-run setup" on the failure of every box that never pinned one.
    // The identity is left VALID: the point is that an otherwise healthy box
    // stays healthy, so the assertion has to be able to tell the difference.
    const status = await read(payloadWith({ status: "valid" }, { requestedProvider: "auto", provider: "ollama" }));
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("healthy");
  });

  it("does not read a difference of spelling as a difference of provider", async () => {
    const status = await read(payloadWith({ status: "valid" }, { requestedProvider: "Ollama", provider: "ollama" }));
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("healthy");
  });

  it("says nothing about a core that used the provider it was asked for", async () => {
    // The captured payload: requestedProvider and provider both "ollama".
    const status = await read(REAL_STATUS);
    expect(status.requestedProvider).toBe("ollama");
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("healthy");
  });
});

describe("what a disowned index makes Index now run", () => {
  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
  });

  /** A CLI that answers the status probe and fails every index pass. */
  async function withCli(mutate: (status: Record<string, unknown>) => void): Promise<string> {
    const payload = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<{ status: Record<string, unknown> }>;
    mutate(payload[0].status);
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, [
      "#!/bin/sh",
      'if [ "$2" = "status" ]; then',
      "cat <<'JSON'",
      JSON.stringify(payload),
      "JSON",
      "exit 0",
      "fi",
      "echo 'index identity rejected' >&2",
      "exit 1",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    vi.resetModules();
    return script;
  }

  it("upgrades an incremental pass on an index the core has disowned", async () => {
    // 512 chunks, so the empty-index rule is not what is being tested: an
    // incremental pass over a disowned index cannot make it valid again, and
    // running one is how the customer's box failed in five seconds.
    await withCli((status) => {
      status.chunks = 512;
      status.files = 7;
      (status.custom as Record<string, unknown>).indexIdentity = { status: "stale", code: "chunking_version" };
    });
    const { resolveIndexMode } = await import("@/lib/clawkeep-memory");
    expect(await resolveIndexMode("incremental")).toBe("full");
  });

  it("leaves an index the core still owns on the incremental pass", async () => {
    await withCli((status) => { status.chunks = 512; status.files = 7; });
    const { resolveIndexMode } = await import("@/lib/clawkeep-memory");
    expect(await resolveIndexMode("incremental")).toBe("incremental");
  });

  it("blames the fallback, not the model, when the pass fails under one", async () => {
    await withCli((status) => {
      status.requestedProvider = "openai-compatible";
      status.provider = "ollama";
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { startMemoryIndex, getMemoryStatus } = await import("@/lib/clawkeep-memory");
      // The reading the panel takes to draw the banner, and the one the Full
      // reindex arm reads rather than paying for a probe of its own.
      expect((await getMemoryStatus()).errorCode).toBe("provider_mismatch");
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      const run = await settledMemoryRun(tmpDir);
      expect(run.status).toBe("failed");
      expect(run.errorCode).toBe("provider_mismatch");
      expect(run.error).toContain("not the one you configured");
      expect(run.error).not.toContain("Check that the embedding model");
      // NOT the banner's sentence: the two fire together, and the card showed
      // the same instruction twice. This line says what happened to the pass.
      expect(run.error).not.toContain("Re-run Memory Shard setup");
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the catch-all where the box knows nothing better", async () => {
    await withCli(() => { /* the captured payload: nothing fell back */ });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { startMemoryIndex, getMemoryStatus } = await import("@/lib/clawkeep-memory");
      expect((await getMemoryStatus()).errorCode).toBe("");
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      const run = await settledMemoryRun(tmpDir);
      expect(run.errorCode).toBe("index_failed");
      expect(run.error).toContain("Check that the embedding model");
    } finally {
      warn.mockRestore();
    }
  });

  it("does not wait for a probe it has no reading for, to word a full pass", async () => {
    // The Full reindex button must not grow a cold-probe wait: with no cached
    // reading the pass runs at once and is worded the way it always was.
    await withCli((status) => {
      status.requestedProvider = "openai-compatible";
      status.provider = "ollama";
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
      const started = performance.now();
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect((await settledMemoryRun(tmpDir)).errorCode).toBe("index_failed");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("what a scheduled slot runs against a disowned index (TASK-1197)", () => {
  /**
   * The button upgrades an incremental pass over a disowned index to a full
   * one (TASK-1024) — the owner asked for it. The schedule must not: a full
   * pass throws away every embedding the box has and spends hours rebuilding
   * them, and a fingerprint going missing is not the owner deciding to do that.
   * Driven through the real spawn-and-parse path, with every CLI call written
   * down, so "held back" is proved by the index command never being run.
   */
  let calls = "";

  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
  });

  async function withRecordingCli(mutate: (status: Record<string, unknown>) => void): Promise<void> {
    const payload = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<{ status: Record<string, unknown> }>;
    mutate(payload[0].status);
    calls = path.join(tmpDir, "cli-calls");
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, [
      "#!/bin/sh",
      `echo "$*" >> '${calls}'`,
      'if [ "$2" = "status" ]; then',
      "cat <<'JSON'",
      JSON.stringify(payload),
      "JSON",
      "exit 0",
      "fi",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    vi.resetModules();
  }

  async function indexCalls(): Promise<string[]> {
    const text = await fs.readFile(calls, "utf8").catch(() => "");
    return text.split("\n").filter((line) => /\bmemory index\b/.test(line));
  }

  const disowned = (status: Record<string, unknown>) => {
    status.chunks = 512;
    status.files = 7;
    (status.custom as Record<string, unknown>).indexIdentity = { status: "stale", code: "chunking_version" };
  };

  it("holds a scheduled pass back from an index the core has disowned — no --force, no pass at all", async () => {
    await withRecordingCli(disowned);
    const { resolveIndexMode, startMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect(await resolveIndexMode("incremental", "schedule")).toBeNull();

    const started = await startMemoryIndex("incremental", "schedule");
    expect(started.accepted).toBe(false);
    expect(started.declined).toBe("full_reindex_required");
    expect(await indexCalls()).toEqual([]);
    // Nothing started, so nothing is locked and no run is on record: the
    // banner the status already draws is what tells the owner.
    for (const left of ["memory-index.lock", "memory-index-state.json"]) {
      expect(await fs.access(path.join(tmpDir, left)).then(() => true, () => false)).toBe(false);
    }
  });

  it("holds it back just the same when the fingerprint is missing rather than different", async () => {
    await withRecordingCli((status) => {
      status.chunks = 512;
      status.files = 7;
      (status.custom as Record<string, unknown>).indexIdentity = { status: "missing" };
    });
    const { startMemoryIndex, getMemoryStatus } = await import("@/lib/clawkeep-memory");
    expect((await getMemoryStatus()).errorCode).toBe("index_identity_missing");
    expect((await startMemoryIndex("incremental", "schedule")).declined).toBe("full_reindex_required");
    expect(await indexCalls()).toEqual([]);
  });

  it("still upgrades the owner's Index now on the same index, which is how it gets rebuilt", async () => {
    await withRecordingCli(disowned);
    const { resolveIndexMode, startMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect(await resolveIndexMode("incremental", "manual")).toBe("full");
    expect((await startMemoryIndex("incremental", "manual")).accepted).toBe(true);
    const run = await settledMemoryRun(tmpDir);
    expect(run.mode).toBe("full");
    expect(run.trigger).toBe("manual");
    const [index] = await indexCalls();
    expect(index).toContain("--force");
  });

  it("gives the schedule the first build of an index that holds nothing — there is nothing to throw away", async () => {
    await withRecordingCli((status) => {
      status.chunks = 0;
      status.files = 0;
      (status.custom as Record<string, unknown>).indexIdentity = { status: "missing" };
    });
    const { resolveIndexMode } = await import("@/lib/clawkeep-memory");
    expect(await resolveIndexMode("incremental", "schedule")).toBe("full");
  });

  it("leaves a scheduled pass over a valid index to the running gateway on OpenClaw", async () => {
    // OpenClaw 2026.11.3 runs `memory index` only with the gateway stopped,
    // and the running gateway syncs the index itself: a schedule's
    // incremental slot stops nothing and runs no CLI pass.
    await withRecordingCli((status) => { status.chunks = 512; status.files = 7; });
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    const { stopOpenclawGatewayForOffline } = await import("@/lib/openclaw-auth-ops");
    const started = await startMemoryIndex("incremental", "schedule");
    expect(started).toMatchObject({ accepted: false, declined: "gateway_indexes" });
    expect(await indexCalls()).toEqual([]);
    expect(vi.mocked(stopOpenclawGatewayForOffline)).not.toHaveBeenCalled();
  });

  it("leaves an owner's incremental pass to a gateway that is running, and stops nothing", async () => {
    // "Index now" used to stop the assistant, wait a minute for a stop that
    // takes five on a gateway in use, give up and start it again: six minutes
    // down with nothing indexed. The running gateway does this work itself.
    await withRecordingCli((status) => { status.chunks = 512; status.files = 7; });
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.openclawGatewayRuns).mockResolvedValueOnce(true);
    const started = await startMemoryIndex("incremental", "manual");
    expect(started).toMatchObject({ accepted: false, declined: "gateway_indexes" });
    expect(await indexCalls()).toEqual([]);
    expect(vi.mocked(ops.stopOpenclawGatewayForOffline)).not.toHaveBeenCalled();
  });

  it("still runs an owner's FULL pass offline while the gateway is running", async () => {
    await withRecordingCli((status) => { status.chunks = 512; status.files = 7; });
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(true);
    try {
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      await settledMemoryRun(tmpDir);
      expect(vi.mocked(ops.stopOpenclawGatewayForOffline)).toHaveBeenCalledTimes(1);
      const [index] = await indexCalls();
      expect(index).toContain("--force");
    } finally {
      vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(false);
    }
  });

  it("steps aside, and starts the gateway again, when another run took the record over while the gateway stopped", async () => {
    await withRecordingCli((status) => { status.chunks = 512; status.files = 7; });
    const mod = await import("@/lib/clawkeep-memory");
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.startOpenclawGatewayAfterOffline).mockClear();
    const file = path.join(tmpDir, "memory-index-state.json");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockImplementationOnce(async () => {
      // Another run's record lands during the stop (its own start time).
      const other = JSON.parse(await fs.readFile(file, "utf8"));
      await fs.writeFile(file, JSON.stringify({ ...other, status: "running", startedAtMs: other.startedAtMs - 123_456 }));
    });
    const started = await mod.startMemoryIndex("incremental", "manual");
    expect(started).toMatchObject({ accepted: false, declined: "running" });
    expect(vi.mocked(ops.startOpenclawGatewayAfterOffline)).toHaveBeenCalledTimes(1);
    expect(await indexCalls()).toEqual([]);
  });

  it("records a pass whose assistant could not be started again as failed, after one more try", async () => {
    await withRecordingCli((status) => { status.chunks = 512; status.files = 7; });
    const mod = await import("@/lib/clawkeep-memory");
    mod._setGatewayRestartRetryPauseForTests(1);
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.startOpenclawGatewayAfterOffline).mockClear();
    vi.mocked(ops.startOpenclawGatewayAfterOffline).mockRejectedValue(new Error("restart refused"));
    try {
      expect((await mod.startMemoryIndex("incremental", "manual")).accepted).toBe(true);
      const run = await settledMemoryRun(tmpDir);
      expect(run.status).not.toBe("succeeded");
      expect(vi.mocked(ops.startOpenclawGatewayAfterOffline)).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(ops.startOpenclawGatewayAfterOffline).mockResolvedValue(undefined);
    }
  });

  it("runs an owner's OpenClaw pass with the gateway stopped, and starts it again when the pass ends", async () => {
    await withRecordingCli((status) => { status.chunks = 512; status.files = 7; });
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.startOpenclawGatewayAfterOffline).mockClear();
    expect((await startMemoryIndex("incremental", "manual")).accepted).toBe(true);
    await settledMemoryRun(tmpDir);
    await vi.waitFor(() => expect(vi.mocked(ops.startOpenclawGatewayAfterOffline)).toHaveBeenCalledTimes(1));
    expect(vi.mocked(ops.stopOpenclawGatewayForOffline)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ops.stopOpenclawGatewayForOffline).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(ops.startOpenclawGatewayAfterOffline).mock.invocationCallOrder[0]);
    expect((await indexCalls()).length).toBe(1);
  });

  it("asks a FRESH status for the schedule, so a cached empty reading cannot send --force over a built index", async () => {
    // The button reads the cache on purpose — a click must not wait on a
    // process boot — and pays for a stale zero with one extra pass the owner
    // asked for. The schedule has nobody waiting, and a stale zero there is
    // a re-embed on a timer.
    await withRecordingCli((status) => { status.chunks = 0; status.files = 0; });
    const { resolveIndexMode, getMemoryStatus } = await import("@/lib/clawkeep-memory");
    expect((await getMemoryStatus()).chunks).toBe(0);

    // A pass fills the index; the cache still holds the empty reading.
    const payload = JSON.parse(JSON.stringify(REAL_STATUS)) as Array<{ status: Record<string, unknown> }>;
    payload[0].status.chunks = 512;
    payload[0].status.files = 7;
    const script = process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN!;
    const body = (await fs.readFile(script, "utf8")).replace(/cat <<'JSON'\n[\s\S]*?\nJSON/, `cat <<'JSON'\n${JSON.stringify(payload)}\nJSON`);
    await fs.writeFile(script, body, { mode: 0o755 });

    expect(await resolveIndexMode("incremental", "manual")).toBe("full");
    expect(await resolveIndexMode("incremental", "schedule")).toBe("incremental");
  });
});

describe("how far an OpenClaw pass has got", () => {
  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
    delete process.env.CLAWKEEP_MEMORY_AGENT_DB;
    delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
  });

  /**
   * A stand-in for `openclaw memory index` that behaves like the real CLI's
   * reporter: `createCliProgress` prints NOTHING unless stderr is a terminal,
   * and draws its `line` face only for `--verbose`. So the numbers can only
   * reach the card if the pass is run on a pseudo-terminal with that flag —
   * which is exactly what the bytes below demand. It also writes chunks into
   * a scratch index as it goes, the way a full reindex does.
   *
   * It is `memory index` and nothing else. The module refreshes the status
   * behind a finished pass (`memory status --json`, from the same binary), and
   * a stand-in that indexed whatever it was asked started a SECOND pass there:
   * a new scratch index growing in `agents/main/agent` after the run had
   * settled, racing this file's `afterEach` delete of the directory —
   * `ENOTEMPTY` on a loaded CI runner, intermittently, in whichever pull
   * request happened to be running.
   */
  async function fakeIndexer(total: number, { gated = false, agent = "main" } = {}): Promise<{ script: string; db: string; gate: (n: number) => Promise<void> }> {
    const db = path.join(tmpDir, "agents", agent, "agent", "openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(db), { recursive: true });
    const script = path.join(tmpDir, "fake-index.mjs");
    const gates = path.join(tmpDir, "gates");
    await fs.mkdir(gates, { recursive: true });
    await fs.writeFile(script, [
      `#!${process.execPath}`,
      "import { DatabaseSync } from 'node:sqlite';",
      "import { existsSync } from 'node:fs';",
      // Any other subcommand — the status refresh — answers nothing and touches nothing.
      "if (process.argv.slice(2, 4).join(' ') !== 'memory index') process.exit(0);",
      "const verbose = process.argv.includes('--verbose');",
      "const tty = process.stderr.isTTY === true;",
      `const scratch = new DatabaseSync(${JSON.stringify(db)} + '.memory-reindex-' + crypto.randomUUID());`,
      "scratch.exec('PRAGMA journal_mode = WAL');",
      "scratch.exec('CREATE TABLE memory_index_chunks (id TEXT PRIMARY KEY)');",
      "const add = scratch.prepare('INSERT INTO memory_index_chunks VALUES (?)');",
      `const total = ${total};`,
      // Gated: step n waits for the test to have SEEN step n-1 (a file it
      // writes), rather than for a wall-clock interval. The card's numbers are
      // sampled by a 1 s poll and a 1.5 s write throttle inside the module, so
      // a pass paced by sleeps could finish between two samples on a loaded
      // runner and the test would see one value, or none.
      `const gated = ${JSON.stringify(gated)};`,
      `const gates = ${JSON.stringify(gates)};`,
      "const gate = async (n) => { if (!gated) { await new Promise((r) => setTimeout(r, 400)); return; } const until = Date.now() + 25000; while (!existsSync(gates + '/' + n) && Date.now() < until) await new Promise((r) => setTimeout(r, 20)); };",
      "const say = (done) => { if (tty && verbose) process.stderr.write(`\\r\\x1b[2KIndexing memory files\\u2026 ${done}/${total} \\u00b7 elapsed 0:0${done % 10} ${Math.round(done / total * 100)}%`); };",
      "say(0);",
      "for (let done = 1; done <= total; done += 1) {",
      "  await gate(done - 1);",
      "  add.run('a' + done); add.run('b' + done);",
      "  say(done);",
      "}",
      "if (gated) await gate(total);",
      "scratch.close();",
      "process.stderr.write('\\r\\x1b[2KMemory index updated (main): ' + total + ' files indexed.\\r\\n');",
      "",
    ].join("\n"), { mode: 0o755 });
    return { script, db, gate: (n) => fs.writeFile(path.join(gates, String(n)), "") };
  }

  it("publishes files done of total and the chunks written while the pass runs, then clears them", async () => {
    const total = 3;
    const { script, db, gate } = await fakeIndexer(total, { gated: true });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_AGENT_DB = db;
    vi.resetModules();
    const { startMemoryIndex, readMemoryRunState, memoryPassSettled } = await import("@/lib/clawkeep-memory");
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);

    // Lock-step with the pass: each file is only indexed once the card has
    // shown the one before it, so every step is observed however slow the
    // runner is. The last step is also held until the chunk count has landed.
    const seen: Array<{ filesDone: number; filesTotal: number; chunks: number }> = [];
    for (let step = 0; step <= total; step += 1) {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const run = await readMemoryRunState();
        expect(run.status).toBe("running");
        if (run.progress && run.progress.filesTotal > 0) {
          seen.push(run.progress);
          if (run.progress.filesDone === step && (step < total || run.progress.chunks > 0)) break;
        }
        if (Date.now() > deadline) throw new Error(`the card never showed ${step}/${total}: ${JSON.stringify(seen.slice(-3))}`);
        await new Promise((r) => setTimeout(r, 50));
      }
      await gate(step);
    }
    const settled = await settledMemoryRun(tmpDir);
    expect(settled.status).toBe("succeeded");
    // Wait for the status refresh the finished run starts as well, so no
    // process the module spawned is still running when the directory is
    // removed. The record settles before that refresh begins, so a status
    // read here could be answered from the cache and join nothing.
    await memoryPassSettled();

    // A real fraction, with the total the CLI's scan found.
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((p) => p.filesTotal === total)).toBe(true);
    expect(seen.every((p) => p.filesDone <= p.filesTotal)).toBe(true);
    // It MOVES — the whole complaint was a bar with no numbers for the length
    // of the pass.
    const done = seen.map((p) => p.filesDone);
    expect(Math.max(...done)).toBeGreaterThan(Math.min(...done));
    for (let i = 1; i < done.length; i += 1) expect(done[i]).toBeGreaterThanOrEqual(done[i - 1]);
    // Chunks come from the scratch index the pass is building.
    expect(Math.max(...seen.map((p) => p.chunks))).toBeGreaterThan(0);
    // And a finished run carries no bar.
    expect((await readMemoryRunState()).progress).toBeNull();
  });

  it("counts chunks in the database of the agent the config names, not a stale agents/main", async () => {
    // TASK-2248, with no path override: the database comes from the pinned
    // state directory and the default agent openclaw.json names.
    const saved = process.env.CLAWBOX_OPENCLAW_HOME;
    process.env.CLAWBOX_OPENCLAW_HOME = tmpDir;
    try {
      await fs.writeFile(path.join(tmpDir, "openclaw.json"), JSON.stringify({ agents: { entries: { default: {}, travel: {} } } }));
      await fs.mkdir(path.join(tmpDir, "agents", "main", "agent"), { recursive: true });
      const total = 2;
      const { script, gate } = await fakeIndexer(total, { gated: true, agent: "default" });
      process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
      process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
      vi.resetModules();
      const { startMemoryIndex, readMemoryRunState, memoryPassSettled } = await import("@/lib/clawkeep-memory");
      expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
      let chunks = 0;
      for (let step = 0; step <= total; step += 1) {
        const deadline = Date.now() + 20_000;
        for (;;) {
          const { progress } = await readMemoryRunState();
          if (progress && progress.filesDone === step && (step < total || progress.chunks > 0)) {
            chunks = progress.chunks;
            break;
          }
          if (Date.now() > deadline) throw new Error(`the card never showed ${step}/${total} with chunks: ${JSON.stringify(progress)}`);
          await new Promise((r) => setTimeout(r, 50));
        }
        await gate(step);
      }
      expect(chunks).toBeGreaterThan(0);
      expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
      await memoryPassSettled();
    } finally {
      if (saved === undefined) delete process.env.CLAWBOX_OPENCLAW_HOME;
      else process.env.CLAWBOX_OPENCLAW_HOME = saved;
    }
  });

  it("falls back to the bar with no numbers when there is no terminal to run it on", async () => {
    const { script, db } = await fakeIndexer(3);
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_AGENT_DB = db;
    process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
    vi.resetModules();
    const { startMemoryIndex, readMemoryRunState, memoryPassSettled } = await import("@/lib/clawkeep-memory");
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
    const totals = new Set<number>();
    for (let i = 0; i < 200; i += 1) {
      const run = await readMemoryRunState();
      if (run.status !== "running") break;
      totals.add(run.progress?.filesTotal ?? 0);
      await new Promise((r) => setTimeout(r, 50));
    }
    // The run still happens — only the numbers are missing, and no total is
    // ever invented for it.
    expect((await settledMemoryRun(tmpDir, { tries: 1000 })).status).toBe("succeeded");
    // See above: nothing the module started may outlive the test.
    await memoryPassSettled();
    expect([...totals]).toEqual([0]);
  });
});

describe("the process the run supervises", () => {
  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
    delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
  });

  /**
   * util-linux `flock` defaults to forking the command and waiting on it.
   * Without `--no-fork` the process this module records and signals would be
   * a WRAPPER: the timeout handler and the failed-state-write cleanup would
   * kill it and leave `openclaw memory index` running unsupervised, while the
   * lock it was holding is released along with the wrapper — the exact
   * opposite of what both paths are for.
   *
   * The same goes one level down: the installed `openclaw` is a launcher that
   * re-spawns the real CLI as a grandchild unless OPENCLAW_NO_RESPAWN is set,
   * and only forwards SIGTERM to it. The fake binary here does the same, so a
   * run that forgets the opt-out puts a launcher in between and fails these.
   *
   * Asserted against the real spawn, by giving the run a "binary" that writes
   * its own pid and its parent's, and records the SIGTERM it receives.
   */
  async function whoAmI(): Promise<{ marker: string; termed: string }> {
    const marker = path.join(tmpDir, "who-am-i");
    const termed = path.join(tmpDir, "termed");
    const script = path.join(tmpDir, "fake-index");
    await fs.writeFile(script, [
      "#!/bin/sh",
      'if [ -z "$OPENCLAW_NO_RESPAWN" ] && [ -z "$FAKE_INNER" ]; then FAKE_INNER=1 "$0" "$@" & wait; exit 0; fi',
      `trap 'printf TERM > ${JSON.stringify(termed)}; exit 143' TERM`,
      `printf '%s %s' "$$" "$PPID" > ${JSON.stringify(marker)}`,
      // Short sleeps, so the trap runs promptly when the signal lands.
      "i=0; while [ $i -lt 10 ]; do sleep 0.1; i=$((i+1)); done",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    return { marker, termed };
  }

  async function recorded(marker: string): Promise<{ self: number; parent: number; childPid: number }> {
    for (let i = 0; i < 100 && !(await fs.readFile(marker, "utf8").catch(() => "")); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const [self, parent] = (await fs.readFile(marker, "utf8")).split(" ").map(Number);
    let childPid = 0;
    for (let i = 0; i < 200 && !childPid; i++) {
      childPid = JSON.parse(await fs.readFile(path.join(tmpDir, "memory-index-state.json"), "utf8")).childPid;
      if (!childPid) await new Promise((r) => setTimeout(r, 20));
    }
    return { self, parent, childPid };
  }

  it("on a terminal, is the terminal host the indexer runs directly under — no flock, shell or launcher between", async () => {
    const { marker } = await whoAmI();
    vi.resetModules();
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
    const { self, parent, childPid } = await recorded(marker);
    expect(self).toBeGreaterThan(0);
    // `script` execs the command through `sh -c 'exec …'` and flock execs the
    // CLI, so the indexer's parent is the very process this module recorded.
    expect(childPid).toBe(parent);
    expect(childPid).not.toBe(self);
    // Settle before the fixture directory is torn down — the run writes the
    // lock and the state file from its own close handler.
    expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
  });

  it("on a terminal, hands the SIGTERM it is sent on to the indexer", async () => {
    const { marker, termed } = await whoAmI();
    vi.resetModules();
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
    const { childPid } = await recorded(marker);
    // Never signal pid 0: on Unix that targets this whole process group.
    expect(childPid).toBeGreaterThan(0);
    process.kill(childPid, "SIGTERM");
    await settledMemoryRun(tmpDir);
    expect(await fs.readFile(termed, "utf8")).toBe("TERM");
  });

  it("without a terminal, is the indexer itself", async () => {
    const { marker } = await whoAmI();
    process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
    vi.resetModules();
    const { startMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
    const { self, childPid } = await recorded(marker);
    expect(self).toBeGreaterThan(0);
    expect(childPid).toBe(self);
    expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
  });
});

// The embedder moved off ollama onto ClawBox's own llama.cpp, which OpenClaw
// reaches as `openai-compatible` at the loopback proxy. That provider id is
// the same one an owner uses for a server across the room, and the status the
// core answers carries the id but never the URL — so the URL is read from the
// config and passed in, and only a loopback host is "on device".
describe("an openai-compatible embedder is on device only at the loopback proxy", () => {
  const row = (provider: string, model = "qwen3-embedding-0.6b") => [{ agentId: "main", status: { provider, model } }];

  it("reads ClawBox's own embedder behind the proxy as local", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(
      row("openai-compatible"), IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(),
      "http://127.0.0.1/setup-api/local-ai/embed/v1",
    );
    expect(status.provider).toBe("openai-compatible");
    expect(status.location).toBe("local");
  });

  it("reads the same provider id at another host as cloud", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(
      row("openai-compatible"), IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), "http://192.168.1.50:8081/v1",
    );
    expect(status.location).toBe("cloud");
  });

  it("refuses to guess when no address is recorded", async () => {
    // "unknown", never "local": the privacy claim on the Memory Shard card
    // rests on this field, and a guess in the flattering direction is the
    // one that lies.
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(row("openai-compatible"), IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.location).toBe("unknown");
  });

  it("still reads the old ollama embedder as local, whatever the URL says", async () => {
    // The provider is checked before the URL: an ollama box whose config
    // happens to carry a remote address is still embedding on this box.
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(
      row("ollama", "qwen3-embedding:0.6b"), IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(),
      "http://192.168.1.50:8081/v1",
    );
    expect(status.location).toBe("local");
  });
});

/**
 * An index the core built KEYWORD-ONLY: text chunks, no vectors beside them.
 *
 * Captured on a lab board (`openclaw memory status --agent main --deep --json`,
 * OpenClaw 2026.10.6): the first-boot rebuild ran `memory index --force` while
 * `memory.search` named no embedder yet, the core's creation-time fallback
 * indexed text only (its documented behaviour for an unset provider), and the
 * ClawBox AI embedder was wired twelve minutes later. From then on the core
 * reported the configured model, a `mismatched` identity and a vector index in
 * state `empty` — and the card said "the index does not match the configured
 * embedding model" and counted all 11 chunks as vectors, while every search
 * matched words only.
 */
const KEYWORD_ONLY_STATUS = JSON.parse(
  await fs.readFile(new URL("../fixtures/openclaw-memory-status-keyword-only.json", import.meta.url), "utf8"),
) as unknown;

describe("an index the core built keyword-only", () => {
  type Row = { status: Record<string, unknown> & { vector: Record<string, unknown>; custom: Record<string, unknown> } };
  const copy = (raw: unknown) => JSON.parse(JSON.stringify(raw)) as Row[];

  it("says keyword-only, counts no vectors, and calls the index degraded", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(KEYWORD_ONLY_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.provider).toBe("openai-compatible");
    expect(status.model).toBe("text-embedding-3-small");
    expect(status.chunks).toBe(11);
    expect(status.vectors).toBe(0);
    expect(status.health).toBe("degraded");
    expect(status.errorCode).toBe("index_keyword_only");
    expect(status.error).toContain("keyword-only");
    expect(status.error).toContain("full reindex");
  });

  it("is the same verdict over an index the core still calls its own", async () => {
    // The identity alone is not the signal: a vector index with nothing in it
    // under a named embedder is keyword-only whatever the fingerprint says.
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(KEYWORD_ONLY_STATUS);
    rows[0].status.custom.indexIdentity = { status: "valid" };
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.errorCode).toBe("index_keyword_only");
    expect(status.health).toBe("degraded");
    expect(status.vectors).toBe(0);
  });

  it("leaves an index with its vectors alone", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(KEYWORD_ONLY_STATUS);
    rows[0].status.vector.index = { state: "complete" };
    rows[0].status.custom.indexIdentity = { status: "valid" };
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("healthy");
    expect(status.vectors).toBe(11);
  });

  it("never calls an index with nothing in it keyword-only", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(KEYWORD_ONLY_STATUS);
    rows[0].status.chunks = 0;
    rows[0].status.files = 0;
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.errorCode).not.toBe("index_keyword_only");
  });

  it("puts a fallback embedder first: a full reindex under it would rebuild with the wrong model", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(KEYWORD_ONLY_STATUS);
    rows[0].status.provider = "ollama";
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.errorCode).toBe("provider_mismatch");
    expect(status.vectors).toBe(0);
  });

  it("lets the schedule embed it: a keyword-only index has no embedding a full pass could lose", async () => {
    // A disowned index is held back for the owner (TASK-1197) because a full
    // pass throws its embeddings away; this one has none, like an empty one.
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(KEYWORD_ONLY_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    try {
      const { resolveIndexMode } = await lib();
      expect(await resolveIndexMode("incremental", "schedule")).toBe("full");
      expect(await resolveIndexMode("incremental", "manual")).toBe("full");
    } finally {
      delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    }
  });

  it("still holds a disowned index WITH embeddings back for the owner", async () => {
    const rows = copy(KEYWORD_ONLY_STATUS);
    rows[0].status.vector.index = { state: "complete" };
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(rows)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    try {
      const { resolveIndexMode } = await lib();
      expect(await resolveIndexMode("incremental", "schedule")).toBeNull();
    } finally {
      delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    }
  });

  it("says so in the device log, once per verdict", async () => {
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(KEYWORD_ONLY_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    // The read asks for the rebuild as well (see below): its lock and its
    // indexer are this test's own, never the device's.
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { getMemoryStatus, invalidateMemoryStatusCache, warmMemoryStatusCache } = await lib();
      expect((await getMemoryStatus()).errorCode).toBe("index_keyword_only");
      invalidateMemoryStatusCache();
      await warmMemoryStatusCache();
      await settledMemoryRun(tmpDir);
      const lines = warn.mock.calls.map((call) => call.join(" ")).filter((line) => line.includes("matches words only"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("keyword-only");
      expect(lines[0]).toContain("11 chunks");
      expect(lines[0]).toContain("openai-compatible");
      expect(lines[0]).not.toContain("/home/");
    } finally {
      warn.mockRestore();
      delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
      delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
      delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
    }
  });
});

/**
 * A memory index reporting provider "none" on a box running Hermes, read
 * against the pinned core (2026.10.6, memory-core's
 * `resolveStatusProviderInfo`): when the core cannot start the embedder its
 * config names — a refused key, an endpoint that is down — `memory status
 * --deep --json` answers `provider: "none"`, `custom.searchMode: "fts-only"`
 * and the configured id as `requestedProvider`. The fixture is that shape,
 * written from the core's code rather than captured on a box (no box in this
 * state was available), with a reason carrying an address, a credential shape
 * and a path so the log's scrubbing is held to it.
 */
const EMBEDDER_UNAVAILABLE_STATUS = JSON.parse(
  await fs.readFile(new URL("../fixtures/openclaw-memory-status-embedder-unavailable.json", import.meta.url), "utf8"),
) as unknown;

describe("a configured embedder the core could not start", () => {
  type Row = { status: Record<string, unknown> & { custom: Record<string, unknown> } };
  const copy = (raw: unknown) => JSON.parse(JSON.stringify(raw)) as Row[];
  const CLOUD = "https://api.example.invalid/v1";

  it("says keyword-only because the embedder did not answer — not a fallback, not 'switched off'", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(
      EMBEDDER_UNAVAILABLE_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), CLOUD, "openai-compatible",
    );
    expect(status.errorCode).toBe("embedder_unavailable");
    expect(status.error).toContain("keyword-only");
    expect(status.error).toContain("did not answer");
    // Memory search is on and still matches words: degraded, not unavailable.
    expect(status.health).toBe("degraded");
    // Where the embedder that did not answer is meant to be, not "disabled".
    expect(status.location).toBe("cloud");
    expect(status.vectors).toBe(0);
    expect(status.chunks).toBe(11);
  });

  it("trusts the core's own requested provider when openclaw.json could not be read", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(EMBEDDER_UNAVAILABLE_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.errorCode).toBe("embedder_unavailable");
  });

  it("does not read the core's own default as a configured embedder when openclaw.json could not be read", async () => {
    // With `provider` unset the core reports `openai` as requested. Without the
    // file there is no telling that from a choice, and ClawBox never writes it.
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(EMBEDDER_UNAVAILABLE_STATUS);
    rows[0].status.requestedProvider = "openai";
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), null, null);
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("unavailable");
  });

  it("is no fault on a box whose openclaw.json names no embedder, whatever default the core reports", async () => {
    // With `provider` unset the 2026.10 core reports its default, `openai`, as
    // the requested provider. Read from the probe alone that was a "fallback"
    // to none: an amber banner and a "re-run setup" on every box not yet linked.
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(EMBEDDER_UNAVAILABLE_STATUS);
    rows[0].status.requestedProvider = "openai";
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), null, "");
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("unavailable");
    expect(status.location).toBe("disabled");
  });

  it("is no fault when the owner chose keyword-only search on purpose", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const rows = copy(EMBEDDER_UNAVAILABLE_STATUS);
    rows[0].status.requestedProvider = "none";
    const status = await parseMemoryStatus(rows, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), null, "none");
    expect(status.errorCode).toBe("");
    expect(status.health).toBe("unavailable");
  });

  it("is never read as the core falling back to another embedder", async () => {
    const { parseMemoryStatus, DEFAULT_MEMORY_SCHEDULE } = await lib();
    for (const configured of ["openai-compatible", "", null]) {
      const status = await parseMemoryStatus(
        EMBEDDER_UNAVAILABLE_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), null, configured,
      );
      expect(status.errorCode).not.toBe("provider_mismatch");
    }
  });

  it("logs it once per verdict with the labels for the core's reason, and never its address, key or path", async () => {
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(EMBEDDER_UNAVAILABLE_STATUS)}\nJSON\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { getMemoryStatus, invalidateMemoryStatusCache, warmMemoryStatusCache } = await lib();
      const status = await getMemoryStatus();
      expect(status.errorCode).toBe("embedder_unavailable");
      // The assistant is told a pass will not fix it.
      expect(status.reindex?.reasons.map((r) => r.code)).toContain("embedder_unavailable");
      invalidateMemoryStatusCache();
      await warmMemoryStatusCache();
      const all = warn.mock.calls.map((call) => call.join(" "));
      const lines = all.filter((line) => line.includes("fallen back to keyword-only"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("openai-compatible");
      expect(lines[0]).toContain(" — HTTP 401; ");
      expect(lines[0]).not.toContain("claw_PLACEHOLDER");
      expect(lines[0]).not.toContain("example.invalid");
      expect(lines[0]).not.toContain("/home/");
      // Not the old reading of the same probe.
      expect(all.some((line) => line.includes("embedding with \"none\""))).toBe(false);
      // And no rebuild: under an embedder that does not answer it could only fail.
      await expect(fs.access(path.join(tmpDir, "memory-index-state.json"))).rejects.toThrow();
    } finally {
      warn.mockRestore();
      delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    }
  });
});

describe("a rebuild for an embedder the box itself just wrote", () => {
  /**
   * The cloud defaults point `memory.search` at ClawBox AI on every linked box
   * and ask for the rebuild in the same breath. With Memory Shard off — every
   * new box — that rebuild declined `disabled`, on the premise that there was
   * no index to rebuild. On the OpenClaw arm there always is one: the core
   * indexes the agent's own memory files whatever the switch says, and after
   * the move it pauses vector search over it until a forced rebuild. So the
   * agent's memory stayed keyword-only until somebody switched Memory Shard on.
   */
  afterEach(() => {
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
    delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
  });

  async function withIndexer(): Promise<string> {
    const argv = path.join(tmpDir, "indexer-argv");
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${argv}\nexit 0\n`, { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
    vi.resetModules();
    return argv;
  }

  it("runs the core's forced rebuild on the OpenClaw arm while Memory Shard is off", async () => {
    shard.enabled = false;
    const argv = await withIndexer();
    const { startMemoryIndex } = await lib();
    const started = await startMemoryIndex("full", "manual", { embedderChanged: true });
    expect(started.accepted).toBe(true);
    const run = await settledMemoryRun(tmpDir);
    expect(run.status).toBe("succeeded");
    // The status read after the pass is the module's own refresh; the pass is the one index run.
    const runs = (await fs.readFile(argv, "utf8")).trim().split("\n").filter((line) => line.startsWith("memory index"));
    expect(runs).toEqual(["memory index --agent main --force"]);
  });

  it("still declines every other pass while Memory Shard is off", async () => {
    shard.enabled = false;
    const argv = await withIndexer();
    const { startMemoryIndex } = await lib();
    const started = await startMemoryIndex("full", "manual");
    expect(started).toMatchObject({ accepted: false, declined: "disabled" });
    await expect(fs.access(argv)).rejects.toThrow();
  });

  /** The agent database with `chunks` rows in its memory index, where the pass would look. */
  async function agentIndexWith(chunks: number): Promise<void> {
    const db = path.join(tmpDir, "agent-index.sqlite");
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const handle = new DatabaseSync(db);
    handle.exec("CREATE TABLE memory_index_chunks (id TEXT PRIMARY KEY)");
    for (let i = 0; i < chunks; i += 1) handle.prepare("INSERT INTO memory_index_chunks VALUES (?)").run(`c${i}`);
    handle.close();
    process.env.CLAWKEEP_MEMORY_AGENT_DB = db;
  }

  it("leaves a new embedder over an index that holds nothing to the running gateway, and stops nothing (TASK-3710)", async () => {
    // A new box right after setup: the cloud defaults move the embedder, and
    // the offline pass stopped the gateway just as the first chat was sent.
    shard.enabled = false;
    const argv = await withIndexer();
    await agentIndexWith(0);
    const { startMemoryIndex } = await lib();
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(true);
    try {
      const started = await startMemoryIndex("full", "manual", { embedderChanged: true });
      expect(started).toMatchObject({ accepted: false, declined: "gateway_indexes" });
      expect(vi.mocked(ops.stopOpenclawGatewayForOffline)).not.toHaveBeenCalled();
      await expect(fs.access(argv)).rejects.toThrow();
    } finally {
      vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(false);
      delete process.env.CLAWKEEP_MEMORY_AGENT_DB;
    }
  });

  it("still rebuilds offline for a new embedder when the index holds chunks", async () => {
    shard.enabled = false;
    const argv = await withIndexer();
    await agentIndexWith(3);
    const { startMemoryIndex, memoryPassSettled } = await lib();
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(true);
    try {
      expect((await startMemoryIndex("full", "manual", { embedderChanged: true })).accepted).toBe(true);
      expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
      await memoryPassSettled();
      expect(vi.mocked(ops.stopOpenclawGatewayForOffline)).toHaveBeenCalledTimes(1);
      const runs = (await fs.readFile(argv, "utf8")).trim().split("\n").filter((line) => line.startsWith("memory index"));
      expect(runs).toEqual(["memory index --agent main --force"]);
    } finally {
      vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(false);
      delete process.env.CLAWKEEP_MEMORY_AGENT_DB;
    }
  });

  // Each of these makes countIndexChunks read null: nobody can say the index
  // is empty, so the gateway being up is no reason to skip the offline pass.
  it.each<[string, (db: string) => Promise<void>]>([
    ["no agent database", async () => {}],
    ["a database without the memory index table", async (db) => {
      const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
      const handle = new DatabaseSync(db);
      handle.exec("CREATE TABLE other (id TEXT PRIMARY KEY)");
      handle.close();
    }],
    ["a file that is not a database", async (db) => { await fs.writeFile(db, "not a database\n"); }],
  ])("still rebuilds offline for a new embedder over an index it cannot read: %s", async (_label, make) => {
    shard.enabled = false;
    const argv = await withIndexer();
    const db = path.join(tmpDir, "agent-index.sqlite");
    await make(db);
    process.env.CLAWKEEP_MEMORY_AGENT_DB = db;
    const { startMemoryIndex, memoryPassSettled } = await lib();
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(true);
    try {
      expect((await startMemoryIndex("full", "manual", { embedderChanged: true })).accepted).toBe(true);
      expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
      await memoryPassSettled();
      expect(vi.mocked(ops.stopOpenclawGatewayForOffline)).toHaveBeenCalledTimes(1);
      const runs = (await fs.readFile(argv, "utf8")).trim().split("\n").filter((line) => line.startsWith("memory index"));
      expect(runs).toEqual(["memory index --agent main --force"]);
    } finally {
      vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(false);
      delete process.env.CLAWKEEP_MEMORY_AGENT_DB;
    }
  });

  it("still rebuilds offline for a new embedder over an empty index when no gateway runs", async () => {
    // No gateway to build the empty index under the new embedder: the pass does.
    shard.enabled = false;
    const argv = await withIndexer();
    await agentIndexWith(0);
    const { startMemoryIndex, memoryPassSettled } = await lib();
    const ops = await import("@/lib/openclaw-auth-ops");
    vi.mocked(ops.stopOpenclawGatewayForOffline).mockClear();
    vi.mocked(ops.openclawGatewayRuns).mockResolvedValue(false);
    try {
      expect((await startMemoryIndex("full", "manual", { embedderChanged: true })).accepted).toBe(true);
      expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
      await memoryPassSettled();
      const runs = (await fs.readFile(argv, "utf8")).trim().split("\n").filter((line) => line.startsWith("memory index"));
      expect(runs).toEqual(["memory index --agent main --force"]);
    } finally {
      delete process.env.CLAWKEEP_MEMORY_AGENT_DB;
    }
  });
});

/**
 * On a box where Hermes is the harness in use, OpenClaw's index is still the one
 * the memory card reads, and nothing OpenClaw does comes round to fix it: no
 * gateway start, no pre-start rebuild. So the web server's own reading has to
 * (1) ask the core about the config ClawBox wrote, not one the CLI looked up
 * for itself, and (2) ask for the rebuild a keyword-only index needs.
 */
describe("the OpenClaw index on a box where no gateway start comes round", () => {
  const saved = { home: process.env.OPENCLAW_HOME, clawboxHome: process.env.CLAWBOX_OPENCLAW_HOME };

  afterEach(() => {
    for (const [name, value] of [["OPENCLAW_HOME", saved.home], ["CLAWBOX_OPENCLAW_HOME", saved.clawboxHome]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
    delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
  });

  /** A core that answers `memory status` with `status` and records every argv and its config pins. */
  async function fakeCore(status: unknown, { indexExit = 0 } = {}): Promise<{ argv: string; env: string }> {
    const argv = path.join(tmpDir, "core-argv");
    const env = path.join(tmpDir, "core-env");
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${argv}`,
      `printf 'CONFIG=%s STATE=%s HOME_VAR=%s\\n' "\${OPENCLAW_CONFIG_PATH-unset}" "\${OPENCLAW_STATE_DIR-unset}" "\${OPENCLAW_HOME-unset}" >> ${env}`,
      `case "$*" in *"memory status"*) cat <<'JSON'`,
      JSON.stringify(status),
      "JSON",
      ";; esac",
      `case "$*" in "memory index"*) exit ${indexExit};; esac`,
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
    vi.resetModules();
    return { argv, env };
  }

  const indexRuns = async (argv: string) =>
    (await fs.readFile(argv, "utf8").catch(() => "")).trim().split("\n").filter((line) => line.startsWith("memory index"));

  it("points the core at the openclaw.json ClawBox reads, whatever OPENCLAW_HOME says", async () => {
    // ClawBox reads OPENCLAW_HOME as the `.openclaw` directory itself; the CLI
    // reads it as the ACCOUNT home and looks one level further down. Left to
    // its own lookup it indexed against a config with no embedder in it.
    const home = path.join(tmpDir, "openclaw-state");
    delete process.env.CLAWBOX_OPENCLAW_HOME;
    process.env.OPENCLAW_HOME = home;
    const { argv, env } = await fakeCore(KEYWORD_ONLY_STATUS);
    const { startMemoryIndex } = await lib();
    expect((await startMemoryIndex("full", "manual")).accepted).toBe(true);
    await settledMemoryRun(tmpDir);
    expect(await indexRuns(argv)).toHaveLength(1);
    const lines = (await fs.readFile(env, "utf8")).trim().split("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toBe(`CONFIG=${path.join(home, "openclaw.json")} STATE=${home} HOME_VAR=unset`);
    }
  });

  it("asks for ONE forced rebuild of a keyword-only index, with Memory Shard off", async () => {
    shard.enabled = false;
    const { argv } = await fakeCore(KEYWORD_ONLY_STATUS);
    const { parseMemoryStatus, rebuildKeywordOnlyIndex, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(KEYWORD_ONLY_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(status.errorCode).toBe("index_keyword_only");
    expect(await rebuildKeywordOnlyIndex(status)).toBe(true);
    await settledMemoryRun(tmpDir);
    expect(await indexRuns(argv)).toEqual(["memory index --agent main --force"]);
    // The same setting is not rebuilt again by the next read.
    expect(await rebuildKeywordOnlyIndex(status)).toBe(false);
    expect(await indexRuns(argv)).toHaveLength(1);
  });

  it("asks at boot, from the reading the warm-up takes", async () => {
    shard.enabled = false;
    const { argv } = await fakeCore(KEYWORD_ONLY_STATUS);
    const { warmMemoryStatusCache } = await lib();
    await warmMemoryStatusCache();
    await settledMemoryRun(tmpDir);
    expect(await indexRuns(argv)).toEqual(["memory index --agent main --force"]);
  });

  it("does not ask again on the very next read when the lock kept it from starting", async () => {
    const { argv } = await fakeCore(KEYWORD_ONLY_STATUS);
    const lock = path.join(tmpDir, "embed.lock");
    // Its own process group: flock's `sleep` child holds the lock too, and both go.
    const holder = spawn("flock", [lock, "sleep", "30"], { stdio: "ignore", detached: true });
    const release = () => { try { process.kill(-(holder.pid as number), "SIGTERM"); } catch { /* gone */ } };
    try {
      // Held once a non-blocking take of the same lock fails.
      for (let i = 0; i < 100; i += 1) {
        const free = await new Promise<boolean>((resolve) => {
          spawn("flock", ["-n", lock, "true"], { stdio: "ignore" }).once("close", (code) => resolve(code === 0));
        });
        if (!free) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const { parseMemoryStatus, rebuildKeywordOnlyIndex, DEFAULT_MEMORY_SCHEDULE } = await lib();
      const status = await parseMemoryStatus(KEYWORD_ONLY_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
      expect(await rebuildKeywordOnlyIndex(status)).toBe(false);
      const closed = new Promise((resolve) => holder.once("close", resolve));
      release();
      await closed;
      // Free now, but the card polls: the same setting waits out its retry time.
      expect(await rebuildKeywordOnlyIndex(status)).toBe(false);
      expect(await indexRuns(argv)).toEqual([]);
      // A setting that changed is a new question, asked at once.
      expect(await rebuildKeywordOnlyIndex({ ...status, model: "text-embedding-3-large" })).toBe(true);
      await settledMemoryRun(tmpDir);
      expect(await indexRuns(argv)).toEqual(["memory index --agent main --force"]);
    } finally {
      release();
    }
  });

  it("asks again, after the retry time, for a rebuild that started and FAILED — and never for one that succeeded", async () => {
    // Nothing else retries it here: no gateway start comes round and Memory
    // Shard's own passes are off. A wake that timed out must not be final.
    shard.enabled = false;
    const { argv } = await fakeCore(KEYWORD_ONLY_STATUS, { indexExit: 1 });
    const { parseMemoryStatus, readMemoryRunState, rebuildKeywordOnlyIndex, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(KEYWORD_ONLY_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE);
    expect(await rebuildKeywordOnlyIndex(status)).toBe(true);
    await settledMemoryRun(tmpDir);
    const failed = await readMemoryRunState();
    expect(failed.status).toBe("failed");
    // Just ended: not on the next read.
    expect(await rebuildKeywordOnlyIndex({ ...status, run: failed })).toBe(false);
    expect(await indexRuns(argv)).toHaveLength(1);
    // The retry time after it ended: asked again.
    const longAgo = { ...failed, finishedAtMs: failed.finishedAtMs - 11 * 60_000 };
    expect(await rebuildKeywordOnlyIndex({ ...status, run: longAgo })).toBe(true);
    await settledMemoryRun(tmpDir);
    expect(await indexRuns(argv)).toHaveLength(2);
    // A pass that succeeded and still left text only is not repeated, however long ago.
    const succeeded = { ...(await readMemoryRunState()), status: "succeeded" as const, finishedAtMs: 0 };
    expect(await rebuildKeywordOnlyIndex({ ...status, run: succeeded })).toBe(false);
    expect(await indexRuns(argv)).toHaveLength(2);
  });

  it("asks for no rebuild over a CLI reading whose own embedding probe failed", async () => {
    const [row] = KEYWORD_ONLY_STATUS as Array<Record<string, unknown>>;
    const { argv } = await fakeCore([{ ...row, embeddingProbe: { ok: false, error: "embedding request timed out" } }]);
    const { memoryPassSettled, warmMemoryStatusCache } = await lib();
    await warmMemoryStatusCache();
    await memoryPassSettled();
    expect(await indexRuns(argv)).toEqual([]);
  });

  it("asks for no rebuild while the configured embedder does not answer: a pass could only fail", async () => {
    const { argv } = await fakeCore(EMBEDDER_UNAVAILABLE_STATUS);
    const { parseMemoryStatus, rebuildKeywordOnlyIndex, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const status = await parseMemoryStatus(
      EMBEDDER_UNAVAILABLE_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), null, "openai-compatible",
    );
    expect(status.errorCode).toBe("embedder_unavailable");
    expect(await rebuildKeywordOnlyIndex(status)).toBe(false);
    expect(await indexRuns(argv)).toEqual([]);
  });
});

/**
 * A customer report (TASK-2248): four agents, the main one called `default`,
 * and no `main` in the config, only the `agents/main/` directory left from
 * before the rename. Every status read asked the core about `--agent main`,
 * and Memory Shard said "status unavailable" over memory that was working.
 */
describe("a box whose default agent is not called main", () => {
  const saved = { home: process.env.OPENCLAW_HOME, clawboxHome: process.env.CLAWBOX_OPENCLAW_HOME };

  afterEach(() => {
    for (const [name, value] of [["OPENCLAW_HOME", saved.home], ["CLAWBOX_OPENCLAW_HOME", saved.clawboxHome]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
    delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
    delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
  });

  const realRow = (agentId: string) => ({ ...(REAL_STATUS as Record<string, unknown>[])[0], agentId });

  /**
   * A box whose openclaw.json holds `agents`, and a core that, like 2026.10.9,
   * refuses `--agent` for an agent the config does not have. It answers
   * `memory status` with `rows`.
   */
  async function boxWithAgents(agents: unknown, rows: unknown[]): Promise<string> {
    const home = path.join(tmpDir, "openclaw-state");
    await fs.mkdir(path.join(home, "agents", "main", "agent"), { recursive: true });
    await fs.writeFile(path.join(home, "openclaw.json"), JSON.stringify({ agents }));
    process.env.CLAWBOX_OPENCLAW_HOME = home;
    const known = Object.keys((agents as { entries: Record<string, unknown> }).entries).join(" ");
    const argv = path.join(tmpDir, "core-argv");
    const script = path.join(tmpDir, "fake-openclaw");
    await fs.writeFile(script, [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${argv}`,
      'agent=""; prev=""',
      'for a in "$@"; do [ "$prev" = "--agent" ] && agent="$a"; prev="$a"; done',
      `case " ${known} " in *" $agent "*) ;; *) echo "Unknown agent id \\"$agent\\"." >&2; exit 1;; esac`,
      `case "$*" in *"memory status"*) cat <<'JSON'`,
      JSON.stringify(rows),
      "JSON",
      ";; esac",
      "exit 0",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
    process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
    vi.resetModules();
    return argv;
  }

  const calls = async (argv: string, verb: string) =>
    (await fs.readFile(argv, "utf8").catch(() => "")).trim().split("\n").filter((line) => line.startsWith(verb));

  const customer = {
    ownership: "explicit",
    defaults: { systemAgent: { agentId: "default" } },
    entries: { default: {}, research: {}, writer: {}, travel: {} },
  };

  it("reads the status of the agent the config names, not main", async () => {
    const argv = await boxWithAgents(customer, [realRow("default")]);
    const { getMemoryStatus } = await lib();
    const status = await getMemoryStatus();
    expect(await calls(argv, "memory status")).toEqual(["memory status --agent default --deep --json"]);
    expect(status.available).toBe(true);
    expect(status.errorCode).not.toBe("status_unavailable");
    expect(status.agentId).toBe("default");
    expect(status.provider).toBe("ollama");
  });

  it("picks the default agent's row out of an answer about several", async () => {
    const stale = { agentId: "main", status: { provider: "none", files: 0, chunks: 0 } };
    await boxWithAgents(customer, [stale, realRow("default")]);
    const { getMemoryStatus } = await lib();
    const status = await getMemoryStatus();
    expect(status.agentId).toBe("default");
    expect(status.provider).toBe("ollama");
    expect(status.health).toBe("healthy");
  });

  it("settles its cache when the core labels its row differently from the agent asked about", async () => {
    // A core may print the roster key as written where ClawBox passed the
    // normalised id. The reading is still about the agent that was asked for;
    // reported under the row's label it never matched the default agent, and
    // every read waited on a cold `memory status --deep` probe.
    const argv = await boxWithAgents({ entries: { default: {} } }, [realRow("Default")]);
    const { getMemoryStatus } = await lib();
    const first = await getMemoryStatus();
    const second = await getMemoryStatus();
    // One probe: the second read is answered from the cache.
    expect(await calls(argv, "memory status")).toEqual(["memory status --agent default --deep --json"]);
    expect(first.agentId).toBe("default");
    expect(second.agentId).toBe("default");
    expect(second.provider).toBe("ollama");
  });

  it("indexes that agent", async () => {
    const argv = await boxWithAgents(customer, [realRow("default")]);
    const { startMemoryIndex, memoryPassSettled } = await lib();
    expect((await startMemoryIndex("incremental", "manual")).accepted).toBe(true);
    expect((await settledMemoryRun(tmpDir)).status).toBe("succeeded");
    // The record settles before the pass's status refresh even starts: wait
    // for that refresh too, so no process the module spawned is still running
    // when the directory is removed.
    await memoryPassSettled();
    // That wait covers the refresh: the probe behind the pass has been made.
    expect((await calls(argv, "memory")).at(-1)).toBe("memory status --agent default --deep --json");
    // The fixture's index is empty, so the planner may promote the pass to a full one.
    expect(await calls(argv, "memory index")).toEqual([expect.stringMatching(/^memory index --agent default( --force)?$/)]);
  });

  it("still asks about main on a box whose agent is main", async () => {
    const argv = await boxWithAgents({ entries: { main: {}, travel: {} } }, [realRow("main")]);
    const { getMemoryStatus, memoryPassSettled, startMemoryIndex } = await lib();
    expect((await getMemoryStatus()).agentId).toBe("main");
    expect((await startMemoryIndex("incremental", "manual")).accepted).toBe(true);
    await settledMemoryRun(tmpDir);
    // Wait for the pass's status refresh too (see above).
    await memoryPassSettled();
    expect(await calls(argv, "memory status")).toContain("memory status --agent main --deep --json");
    expect(await calls(argv, "memory index")).toEqual([expect.stringMatching(/^memory index --agent main( --force)?$/)]);
  });

  it("says unavailable, about the agent it asked, when the core refuses", async () => {
    // The roster names `default`, the core knows only `travel`: the refusal path.
    const argv = await boxWithAgents({ entries: { travel: {} } }, [realRow("travel")]);
    await fs.writeFile(path.join(process.env.CLAWBOX_OPENCLAW_HOME as string, "openclaw.json"),
      JSON.stringify({ agents: { entries: { default: {} } } }));
    const { getMemoryStatus } = await lib();
    const status = await getMemoryStatus();
    expect(await calls(argv, "memory status")).toEqual(["memory status --agent default --deep --json"]);
    expect(status).toMatchObject({ available: false, errorCode: "status_unavailable", agentId: "default" });
  });

  it("plans a pass on a reading about the agent it indexes, not the one the box was renamed from", async () => {
    // Read while the agent was `main`, whose index is empty; then renamed to
    // `default`, whose index is populated. Planned on the cached reading about
    // `main`, that zero sent `--force` to `default`'s index unasked.
    const row: Record<string, unknown> = realRow("default");
    const populated = { ...row, status: { ...(row.status as Record<string, unknown>), files: 7, chunks: 512 } };
    const argv = await boxWithAgents({ entries: { main: {}, default: {} } }, [realRow("main"), populated]);
    const config = path.join(process.env.CLAWBOX_OPENCLAW_HOME as string, "openclaw.json");
    await fs.writeFile(config, JSON.stringify({ agents: { entries: { main: {} } } }));
    const { getMemoryStatus, memoryPassSettled, resolveIndexMode, startMemoryIndex } = await lib();
    expect(await getMemoryStatus()).toMatchObject({ agentId: "main", chunks: 0 });
    await fs.writeFile(config, JSON.stringify({ agents: { entries: { default: {} } } }));
    expect(await resolveIndexMode("incremental", "manual")).toBe("incremental");
    expect((await startMemoryIndex("incremental", "manual")).accepted).toBe(true);
    expect((await settledMemoryRun(tmpDir)).mode).toBe("incremental");
    // Wait for the pass's status refresh too (see above).
    await memoryPassSettled();
    expect(await calls(argv, "memory index")).toEqual(["memory index --agent default"]);
    expect(await calls(argv, "memory status")).toContain("memory status --agent default --deep --json");
  });

  it("does not force the default agent's index over a keyword-only reading about another agent", async () => {
    const argv = await boxWithAgents({ entries: { default: {} } }, [realRow("default")]);
    const { memoryPassSettled, parseMemoryStatus, rebuildKeywordOnlyIndex, DEFAULT_MEMORY_SCHEDULE } = await lib();
    const aboutMain = await parseMemoryStatus(
      KEYWORD_ONLY_STATUS, IDLE_MEMORY_RUN, DEFAULT_MEMORY_SCHEDULE, new Date(), null, null, "main",
    );
    expect(aboutMain).toMatchObject({ agentId: "main", errorCode: "index_keyword_only" });
    expect(await rebuildKeywordOnlyIndex(aboutMain)).toBe(false);
    expect(await calls(argv, "memory index")).toEqual([]);
    // The same verdict about the agent the box means is rebuilt, at once: the
    // decline above left no retry time on this agent's setting.
    const aboutDefault = { ...aboutMain, agentId: "default" };
    expect(await rebuildKeywordOnlyIndex(aboutDefault)).toBe(true);
    await settledMemoryRun(tmpDir);
    // Wait for the pass's status refresh too (see above).
    await memoryPassSettled();
    expect(await calls(argv, "memory index")).toEqual(["memory index --agent default --force"]);
    // A late reading about the other agent claims nothing, so it cannot wipe
    // that agent's once-per-setting record: the next reading about it, still
    // keyword-only, is not rebuilt a second time.
    expect(await rebuildKeywordOnlyIndex(aboutMain)).toBe(false);
    expect(await rebuildKeywordOnlyIndex(aboutDefault)).toBe(false);
    expect(await calls(argv, "memory index")).toHaveLength(1);
  });

  it("starts no pass for a caller whose reading is about an agent that is no longer the default", async () => {
    const argv = await boxWithAgents({ entries: { default: {} } }, [realRow("default")]);
    const { startMemoryIndex } = await lib();
    const result = await startMemoryIndex("full", "manual", { embedderChanged: true, forAgent: "main" });
    expect(result).toMatchObject({ accepted: false, declined: "agent_changed" });
    expect(result.run.status).not.toBe("running");
    expect(await calls(argv, "memory index")).toEqual([]);
  });
});

describe("what a failed pass leaves in the device log", () => {
  // OpenClaw 2026.11.3 closes the agent database after a failure and says so,
  // so the CLI's last line is a receipt and the reason sits above it. The
  // owner's box logged "clean-close receipt: written" for a full pass that had
  // run 82 minutes with the assistant stopped; what it had actually said was
  // "worker task capacity reached".
  it("names the failure, not the database's close receipt under it", async () => {
    const { lastMeaningfulLine } = await import("@/lib/clawkeep-memory");
    const tail = [
      "Indexing session files… 19158/30949 · elapsed 36:08 · eta 22:14 62%",
      "Indexing session files… 19158/30949 · elapsed 36:10 · eta 22:15 62%",
      "Memory index failed (main): worker task capacity reached",
      "[state/agent-db] agent database clean-close receipt: written",
      "",
    ].join("\n");
    const said = lastMeaningfulLine(tail);
    expect(said).toContain("Memory index failed (main): worker task capacity reached");
    expect(said).not.toContain("clean-close receipt");
    expect(said).not.toContain("elapsed");
  });

  it("skips a receipt printed behind a clock, and keeps only the last line that says something", async () => {
    const { lastMeaningfulLine } = await import("@/lib/clawkeep-memory");
    const said = lastMeaningfulLine([
      "loading index...", "vector dimension mismatch: index 768, model 1024",
      "03:02:09 [state/agent-db] agent database clean-close receipt: active-leases",
    ].join("\n"));
    expect(said).toBe("vector dimension mismatch: index 768, model 1024");
  });

  it("answers nothing for a pass that said nothing but its progress and its receipt", async () => {
    const { lastMeaningfulLine } = await import("@/lib/clawkeep-memory");
    expect(lastMeaningfulLine("Indexing memory files… 3/9 · elapsed 0:01 · eta 0:02 33%\n[state/agent-db] agent database clean-close receipt: written\n")).toBe("");
  });
});
