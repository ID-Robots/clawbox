import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

// Starts a real process (bash): vitest's 5 s test default is not enough on a
// loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// A write that changes the embedding identity leaves the memory index foreign
// and search fail-closed. The rebuild needs exclusive offline state, so it can
// only run in ExecStartPre, before the gateway starts — the detached post-start
// helper cannot own it and leaves the marker set for a hand-run rebuild.
//
// The block under test is extracted verbatim from gateway-pre-start.sh, so this
// stays a test of the shipped script rather than of a copy that can drift.

const SCRIPT = path.resolve(process.cwd(), "scripts/gateway-pre-start.sh");
const hasBash = spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0;

/** Pull the memory-reindex block out of the .sh verbatim. */
function extractReindex(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const start = src.indexOf("# --- rebuild the memory index while nothing owns it");
  const end = src.indexOf('LOCAL_EMBEDDINGS="$SCRIPT_DIR/ensure-local-embeddings.sh"', start);
  if (start < 0 || end < 0) throw new Error("memory-reindex block not found");
  return src.slice(start, end);
}

const BLOCK = hasBash ? extractReindex() : "";

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "memory-reindex-"));
  mkdirSync(path.join(root, "data"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Outcome {
  stdout: string;
  /** `reindex_pending` after the block ran. */
  pending: string;
  /** Every argv the stub binary was called with, one per line. */
  calls: string;
}

function run(opts: {
  pending: "0" | "1";
  updateOwnsBox?: boolean;
  binExit?: number;
  /** What `systemctl show -p TimeoutStartUSec --value` answers for the unit. */
  unitTimeout?: string;
}): Outcome {
  const bin = path.join(root, "openclaw-stub.sh");
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> "${root}/data/calls.log"\nexit ${opts.binExit ?? 0}\n`);
  chmodSync(bin, 0o755);
  writeFileSync(
    path.join(root, "data/local-embeddings.state"),
    `model=qwen3-embedding-0.6b\nreindex_pending=${opts.pending}\n`,
  );

  const program = [
    `update_owns_box() { return ${opts.updateOwnsBox ? 0 : 1}; }`,
    `systemctl() { echo "${opts.unitTimeout ?? "30min"}"; }`,
    `CLAWBOX_ROOT="${root}"`,
    `OPENCLAW_BIN="${bin}"`,
    BLOCK,
  ].join("\n");

  const stdout = execFileSync("bash", ["-c", program], { encoding: "utf-8" });
  const state = readFileSync(path.join(root, "data/local-embeddings.state"), "utf-8");
  const pending = /^reindex_pending=(.*)$/m.exec(state)?.[1] ?? "missing";
  let calls = "";
  try {
    calls = readFileSync(path.join(root, "data/calls.log"), "utf-8").trim();
  } catch {
    // no call file: the rebuild never ran
  }
  return { stdout, pending, calls };
}

describe.skipIf(!hasBash)("gateway-pre-start.sh memory index rebuild", () => {
  it("rebuilds a pending index before the gateway starts, then clears the marker", () => {
    const out = run({ pending: "1" });
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
    expect(out.stdout).toContain("memory index rebuilt");
    expect(out.stdout).toContain("up to 1500s");
  });

  it("leaves a clean index untouched", () => {
    const out = run({ pending: "0" });
    expect(out.calls).toBe("");
    expect(out.pending).toBe("0");
    expect(out.stdout).not.toContain("rebuild owed");
  });

  it("does not contend with an update that owns the box", () => {
    const out = run({ pending: "1", updateOwnsBox: true });
    expect(out.calls).toBe("");
    expect(out.pending).toBe("1");
  });

  it("keeps the marker set when the rebuild fails", () => {
    const out = run({ pending: "1", binExit: 1 });
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("1");
    expect(out.stdout).toContain("WARN: memory index rebuild failed");
  });

  it("bounds the rebuild by the unit's own budget when the unit never got the raise", () => {
    // An x64 PC's updates do not rewrite its unit, and a Jetson's drop-in step
    // can fail: such a unit still kills ExecStartPre at 600 s, so a 25-min bound
    // would be killed with it on every restart while the marker stays set.
    const out = run({ pending: "1", unitTimeout: "10min" });
    expect(out.stdout).toContain("up to 300s");
    expect(out.calls).toBe("memory index --force");
    expect(out.pending).toBe("0");
  });

  it("leaves the rebuild to the post-start check when the unit's budget has no room", () => {
    const out = run({ pending: "1", unitTimeout: "5min" });
    expect(out.calls).toBe("");
    expect(out.pending).toBe("1");
    expect(out.stdout).toContain("stays pending for a later start");
  });
  // systemd's TimeoutStartSec is the budget for the WHOLE ExecStartPre, and this
  // rebuild is one step of it. At equal values systemd SIGKILLs the pre-start at
  // the deadline before `timeout` can return 124, so the warn-and-continue path
  // never runs and a slow rebuild takes the gateway down instead of leaving it
  // up and fail-closed. The rebuild must therefore finish inside the budget.
  it("bounds the rebuild inside the unit's start budget", () => {
    const mine = Number(/\|\| _mr_budget=(\d+)/.exec(BLOCK)?.[1]);
    expect(mine).toBeGreaterThan(0);

    // The Jetson unit gets its budget from install.sh's drop-in.
    const install = readFileSync(path.resolve(process.cwd(), "install.sh"), "utf-8");
    const dropIn = /30-memory-reindex\.conf[\s\S]{0,400}?TimeoutStartSec=(\d+)(min)?/.exec(install);
    expect(dropIn).not.toBeNull();
    const jetson = Number(dropIn![1]) * (dropIn![2] === "min" ? 60 : 1);

    // The x64 unit has no drop-in — install-x64.sh never runs step_gateway_setup,
    // so the gateway unit has to carry the value itself.
    const x64Script = readFileSync(path.resolve(process.cwd(), "install-x64.sh"), "utf-8");
    const unit = x64Script.slice(x64Script.indexOf("ClawBox x64 OpenClaw Gateway"));
    const x64 = Number(/TimeoutStartSec=(\d+)/.exec(unit)?.[1]);

    expect(jetson).toBeGreaterThan(mine);
    expect(x64).toBeGreaterThan(mine);
  });
});
