/**
 * `resetOpenclawMemoryIndex` (src/lib/clawkeep-memory.ts, TASK-3378): the trial
 * pool step's `openclaw memory reset --yes`, run with the same pinned
 * environment and under the same embeddings lock as every forced pass, and
 * answered — never thrown — whatever the CLI did.
 */
import fs from "fs/promises";
import os from "os";
import path from "path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Starts real processes (flock, sh): vitest's 5 s test and 10 s hook defaults
// are not enough on a loaded runner. See test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const ROOT = path.join(os.tmpdir(), `clawbox-memory-reset-${process.pid}-${Date.now()}`);
const edition = vi.hoisted(() => ({ absent: false }));
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  openclawIsAbsent: () => edition.absent,
}));

let reset: typeof import("@/lib/clawkeep-memory").resetOpenclawMemoryIndex;

async function fakeOpenclaw(body: string): Promise<string> {
  const script = path.join(ROOT, `openclaw-${Math.random().toString(36).slice(2)}`);
  await fs.writeFile(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return script;
}

beforeAll(async () => {
  await fs.mkdir(ROOT, { recursive: true });
  process.env.CLAWKEEP_DATA_DIR = path.join(ROOT, "clawkeep");
  process.env.CLAWKEEP_MEMORY_EMBED_LOCK = path.join(ROOT, "embed.lock");
  reset = (await import("@/lib/clawkeep-memory")).resetOpenclawMemoryIndex;
});

afterAll(async () => {
  delete process.env.CLAWKEEP_DATA_DIR;
  delete process.env.CLAWKEEP_MEMORY_EMBED_LOCK;
  delete process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN;
  await fs.rm(ROOT, { recursive: true, force: true });
});

describe("resetOpenclawMemoryIndex", () => {
  it("runs `memory reset --yes` with the config pinned, and answers its success", async () => {
    const record = path.join(ROOT, "args");
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = await fakeOpenclaw(
      `echo "$@" > ${JSON.stringify(record)}; echo "config=$OPENCLAW_CONFIG_PATH" >> ${JSON.stringify(record)}; echo "Memory index reset (main)."`,
    );
    await expect(reset()).resolves.toMatchObject({ ok: true });
    const [args, config] = (await fs.readFile(record, "utf8")).trim().split("\n");
    expect(args).toBe("memory reset --yes");
    expect(config).toMatch(/^config=.+openclaw\.json$/);
  });

  it("answers a failure with the CLI's last line, and a timeout, without throwing", async () => {
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = await fakeOpenclaw(`echo "Memory reset failed: database is locked" >&2; exit 1`);
    await expect(reset()).resolves.toEqual({ ok: false, detail: "Memory reset failed: database is locked" });
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = await fakeOpenclaw("exec sleep 30");
    await expect(reset(300)).resolves.toEqual({ ok: false, detail: "timed out" });
  });

  it("runs nothing on the edition without OpenClaw", async () => {
    const record = path.join(ROOT, "never");
    process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN = await fakeOpenclaw(`touch ${JSON.stringify(record)}`);
    edition.absent = true;
    try {
      await expect(reset()).resolves.toMatchObject({ ok: false });
    } finally {
      edition.absent = false;
    }
    await expect(fs.stat(record)).rejects.toThrow();
  });
});
