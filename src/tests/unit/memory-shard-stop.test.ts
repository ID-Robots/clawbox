import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { settledMemoryRun } from "@/tests/helpers/memory-run-state";
import { processStartKey } from "@/lib/process-identity";

/**
 * Stopping a running index pass (`stopMemoryIndex`, behind DELETE on the index
 * route and `memory_shard_reindex_stop`). Driven through the real start path
 * on the OpenClaw arm, with a fake CLI that indexes forever until it is
 * signalled — so what is asserted is the real supervision: the pass ends, its
 * own `finish` settles the record and frees the lock, and the record says it
 * was stopped rather than that something went wrong.
 */

// Starts a real process: vitest's 5 s default is not enough on a loaded CI
// runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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

let tmpDir = "";

beforeEach(async () => {
  shard.enabled = true;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "memory-shard-stop-"));
  process.env.CLAWKEEP_DATA_DIR = tmpDir;
  process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(tmpDir, "embed.lock");
  // No pty wrapper: the fake CLI is signalled directly.
  process.env.CLAWKEEP_MEMORY_PTY_HOST = path.join(tmpDir, "no-such-script");
  vi.resetModules();
});

afterEach(async () => {
  delete process.env.CLAWKEEP_DATA_DIR;
  delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
  delete process.env.CLAWKEEP_MEMORY_PTY_HOST;
  delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
  await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("stopping an index pass", () => {
  it("says there is nothing to stop when no pass runs", async () => {
    const { stopMemoryIndex } = await import("@/lib/clawkeep-memory");
    expect((await stopMemoryIndex()).stopped).toBe(false);
  });

  it("claims no stop for a running record this process is not supervising", async () => {
    // A live pid and a fresh start: the reconcile keeps it "running", but no
    // pass handle is held here, so nothing can be stopped. Answering
    // `stopped: true` would be a false success the assistant relays as done.
    const startedAtMs = Date.now();
    await fs.writeFile(path.join(tmpDir, "memory-index-state.json"), JSON.stringify({
      status: "running", mode: "incremental", trigger: "manual", startedAtMs,
      finishedAtMs: 0, durationMs: 0, error: "", errorCode: "", progress: null,
      childPid: process.pid, childStartKey: processStartKey(process.pid),
    }));
    const { stopMemoryIndex } = await import("@/lib/clawkeep-memory");
    const stop = await stopMemoryIndex();
    expect(stop.stopped).toBe(false);
    expect(stop.run).toMatchObject({ status: "running", startedAtMs });
    // Left exactly as it was: no settled record written over somebody else's pass.
    expect(JSON.parse(await fs.readFile(path.join(tmpDir, "memory-index-state.json"), "utf8")).status).toBe("running");
  });

  /**
   * A fake `openclaw` that indexes until signalled. Its `memory status` fails
   * at once, so the status probe answers "unavailable" and an incremental ask
   * is planned as asked rather than upgraded.
   */
  async function foreverIndexer(): Promise<string> {
    const script = path.join(tmpDir, "fake-index");
    const started = path.join(tmpDir, "started");
    await fs.writeFile(script, [
      "#!/bin/sh",
      'case "$*" in *status*) exit 1 ;; esac',
      "trap 'exit 143' TERM",
      `touch '${started}'`,
      "while :; do sleep 0.1; done",
      "",
    ].join("\n"), { mode: 0o755 });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = script;
    return started;
  }

  async function startThenStop(mode: "full" | "incremental") {
    const started = await foreverIndexer();
    vi.resetModules();
    const { startMemoryIndex, stopMemoryIndex } = await import("@/lib/clawkeep-memory");
    const start = await startMemoryIndex(mode, "manual");
    expect(start.accepted).toBe(true);
    expect(start.run.mode).toBe(mode);
    for (let i = 0; i < 200; i += 1) {
      if (await fs.stat(started).then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const stop = await stopMemoryIndex();
    expect(stop.stopped).toBe(true);
    expect(stop.run).toMatchObject({ status: "running", mode });
    return { run: await settledMemoryRun(tmpDir), stopMemoryIndex };
  }

  it("says a stopped incremental pass is carried on by the next incremental one", async () => {
    const { run } = await startThenStop("incremental");
    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("interrupted");
    expect(run.error).toMatch(/stopped before it finished/);
    expect(run.error).toMatch(/incremental pass carries on/);
  });

  it("ends a running full pass, says only a new full one rebuilds the index, and frees the lock", async () => {
    const { run, stopMemoryIndex } = await startThenStop("full");
    expect(run.status).toBe("failed");
    expect(run.errorCode).toBe("interrupted");
    // The OpenClaw arm: `--force` never swapped its new database in.
    expect(run.error).toMatch(/full reindex was stopped before it finished; the index stays as it was/);
    expect(run.error).toMatch(/Only a new full reindex rebuilds it, and that needs the owner's go/);
    expect(run.error).not.toMatch(/incremental pass carries on/);

    // The lock went with it: a stop that left it behind would refuse the next pass.
    // It is freed just after the settled record is written, so wait for it.
    await vi.waitFor(async () => {
      expect(await fs.stat(path.join(tmpDir, "memory-index.lock")).then(() => true, () => false)).toBe(false);
    }, { timeout: 5_000 });
    expect((await stopMemoryIndex()).stopped).toBe(false);
  });
});
