import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { testEnv } from "@/tests/helpers/env";

// Spawns a real bash (and the python3 the helper reads JSON with).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-2902: OpenClaw's OWN updater (`openclaw update`, or the gateway tool's
 * `update.run`) stalled on a pinned box and was stopped by hand. The core then
 * settled the run as failed / abandoned, and since ClawBox never runs that
 * updater nothing acknowledged it: `openclaw update status` went on saying
 * "OpenClaw update failed: abandoned … reconcile:abandoned - inactive-driver-dead"
 * over a box ClawBox had since brought to its pin. The installers now hand such
 * a record to the core's own `openclaw update repair`, and only such a record:
 * for a run settled long ago that is a full finalization, so it must never run
 * on a box that has nothing to clear, and it must never fail an update.
 */

const SCRIPT = path.resolve(__dirname, "../../../scripts/openclaw-update-record-reconcile.sh");

let dir: string;
let bin: string;

/** `openclaw update status --json`'s `lastRun`, as the pinned 2026.11.12 prints it. */
function abandoned(extraSteps: Array<Record<string, string>> = [], runId = "run-7f3a") {
  return {
    lastRun: {
      runId,
      status: "failed",
      reason: "abandoned",
      phase: "finished",
      steps: [
        { step: "validating", status: "in_progress" },
        { step: "reconcile:abandoned", status: "failed", detail: "inactive-driver-dead" },
        ...extraSteps,
      ],
    },
  };
}

/**
 * A core that answers `update status --json` with `status` (a string is printed
 * as is) and `update repair` with `repair` and `repairExit`, and logs its argv
 * and the service-repair policy it was handed.
 */
function core(status: unknown, repair: unknown = { status: "ok", mode: "repair", reconciledRuns: ["run-7f3a"] }, repairExit = 0) {
  writeFileSync(path.join(dir, "status.out"), typeof status === "string" ? status : JSON.stringify(status));
  writeFileSync(path.join(dir, "repair.out"), typeof repair === "string" ? repair : JSON.stringify(repair));
  writeFileSync(bin, `#!/usr/bin/env bash
D=${JSON.stringify(dir)}
printf '%s policy=%s\\n' "$*" "\${OPENCLAW_SERVICE_REPAIR_POLICY:-unset}" >> "$D/calls"
if [ "$1 $2" = "update status" ]; then cat "$D/status.out"; exit 0; fi
if [ "$1 $2" = "update repair" ]; then cat "$D/repair.out"; exit ${repairExit}; fi
exit 0
`);
  chmodSync(bin, 0o755);
}

function run(binary = bin) {
  const r = spawnSync("bash", [SCRIPT, binary], {
    encoding: "utf-8",
    env: testEnv({ PATH: "/usr/bin:/bin", OPENCLAW_SERVICE_REPAIR_POLICY: "external" }),
    timeout: 20_000,
  });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function calls(): string[] {
  try {
    return readFileSync(path.join(dir, "calls"), "utf-8").trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-update-record-"));
  bin = path.join(dir, "openclaw");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("openclaw-update-record-reconcile.sh", () => {
  it("clears an unacknowledged abandoned run with the core's own repair, and says so", () => {
    core(abandoned());
    const r = run();
    expect(r.status).toBe(0);
    expect(calls()).toEqual([
      "update status --json policy=external",
      "update repair --yes --json policy=external",
    ]);
    expect(r.stdout).toContain("failed (abandoned) run behind (run-7f3a)");
    expect(r.stdout).toContain("cleared (run-7f3a acknowledged");
    expect(r.stdout).not.toContain("WARN");
  });

  it.each([
    ["the last run succeeded", { lastRun: { runId: "run-1", status: "succeeded", steps: [] } }],
    ["there is no update history", {}],
    ["the abandoned run is already acknowledged", abandoned([{ step: "reconcile:acknowledged", status: "completed" }])],
    // The 2026.9.2-era shape heals by itself after 24 h (pinned docs: "No explicit repair is needed").
    ["the run is a legacy admission that expired", { lastRun: { runId: "run-1", status: "failed", reason: "legacy-driver-expired", steps: [] } }],
    ["the run failed for another reason", { lastRun: { runId: "run-1", status: "failed", reason: "install-failed", steps: [] } }],
    ["the status is not JSON", "Gateway is not running\n"],
    ["the status is empty", ""],
  ])("never repairs when %s", (_why, status) => {
    core(status);
    const r = run();
    expect(r.status).toBe(0);
    expect(calls()).toEqual(["update status --json policy=external"]);
    expect(r.stdout).toBe("");
  });

  it("reads the JSON past a line the CLI printed before it", () => {
    core(`Checking update history…\n${JSON.stringify(abandoned())}\n`);
    const r = run();
    expect(calls()).toContain("update repair --yes --json policy=external");
    expect(r.stdout).toContain("cleared");
  });

  it("never fails the update when the repair fails, and says the record is harmless", () => {
    core(abandoned(), "Stop the Gateway first (openclaw gateway stop --force)\n", 1);
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("    Stop the Gateway first");
    expect(r.stdout).toContain("WARN: OpenClaw update record: openclaw update repair did not clear run-7f3a (exit 1)");
    expect(r.stdout).toContain("harmless");
    expect(r.stdout).not.toContain("cleared (");
  });

  it("does not call a repair that acknowledged other runs a success for this one", () => {
    // Each repair records a run of its own, so only its reconciledRuns can tell.
    core(abandoned(), { status: "ok", mode: "repair", reconciledRuns: ["run-other"] });
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("did not clear run-7f3a (exit 0)");
  });

  it("takes the reconciled runs as objects too", () => {
    core(abandoned(), { status: "ok", reconciledRuns: [{ runId: "run-7f3a" }] });
    expect(run().stdout).toContain("cleared (run-7f3a");
  });

  it("prints no run ID that is not one plain word", () => {
    core(abandoned([], "run\n1; rm -rf /"), { status: "ok", reconciledRuns: ["x"] });
    const r = run();
    expect(r.stdout).toContain("(unnamed)");
    expect(r.stdout).not.toContain("rm -rf");
    // A repair that named some other run did not clear this one.
    expect(r.stdout).not.toContain("cleared (");
    expect(r.stdout).toContain("did not clear unnamed");
  });

  it("clears a run whose ID is not one plain word when the repair names that very ID", () => {
    // The ID is compared as the core wrote it; only the printed form is sanitised.
    const id = "run\n1; rm -rf /";
    core(abandoned([], id), { status: "ok", reconciledRuns: [id] });
    const r = run();
    expect(r.stdout).toContain("cleared (unnamed acknowledged");
    expect(r.stdout).not.toContain("rm -rf");
  });

  describe("a row the core still holds as running, beside a top-level abandonedRun", () => {
    // What a 4.4.0 box (core 2026.11.5) printed before the update (2026-11-30):
    // status reports confirmed driver loss and leaves the row to repair.
    const running = (runId = "903951d0") => ({
      activeRun: { runId, status: "running", phase: "validating", steps: [{ step: "validating", status: "in_progress" }] },
      lastRun: { runId, status: "running", phase: "validating", steps: [{ step: "validating", status: "in_progress" }] },
      abandonedRun: { runId, rule: "inactive-driver-dead", nextAction: "Run `openclaw update repair` before retrying the update." },
    });

    it("clears it with one repair, and says so", () => {
      core(running(), { status: "ok", mode: "finalize", reconciledRuns: ["903951d0"] });
      const r = run();
      expect(r.status).toBe(0);
      expect(calls()).toEqual([
        "update status --json policy=external",
        "update repair --yes --json policy=external",
      ]);
      expect(r.stdout).toContain("left a failed (abandoned) run behind (903951d0)");
      expect(r.stdout).toContain("cleared (903951d0 acknowledged");
    });

    it("takes no abandonedRun without a run ID", () => {
      core({ ...running(), abandonedRun: { runId: null, rule: "inactive-driver-dead" } });
      expect(run().stdout).toBe("");
      expect(calls()).toEqual(["update status --json policy=external"]);
    });

    it("never repairs a running update the core has not found abandoned", () => {
      const { abandonedRun: _gone, ...live } = running();
      core(live);
      expect(run().stdout).toBe("");
      expect(calls()).toEqual(["update status --json policy=external"]);
    });
  });

  describe("--check", () => {
    function check() {
      return spawnSync("bash", [SCRIPT, bin, "--check"], {
        encoding: "utf-8",
        env: testEnv({ PATH: "/usr/bin:/bin" }),
        timeout: 20_000,
      });
    }

    it("answers 0 for a record, silently, without repairing", () => {
      core({ lastRun: { runId: "r1", status: "running", steps: [] }, abandonedRun: { runId: "r1", rule: "inactive-driver-dead" } });
      const r = check();
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
      expect(calls()).toEqual(["update status --json policy=unset"]);
    });

    it("answers 1 for no record, and for no core", () => {
      core({ lastRun: { runId: "run-1", status: "succeeded", steps: [] } });
      expect(check().status).toBe(1);
      bin = path.join(dir, "missing");
      expect(check().status).toBe(1);
    });
  });

  it("does nothing, successfully, without a core to ask", () => {
    const r = run(path.join(dir, "missing"));
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("nothing to check");
  });
});
