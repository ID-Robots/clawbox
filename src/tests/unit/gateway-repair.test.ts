import { describe, expect, it, vi } from "vitest";

// The real doctor, restart and unit reads are what the deps stand in for.
vi.mock("@/lib/openclaw-config", () => ({
  CONFIG_PATH: "/nonexistent/openclaw.json",
  restartGateway: vi.fn(),
  runOpenclawDoctorFix: vi.fn(),
}));

import fs from "node:fs";
import path from "node:path";

import { DATA_DIR } from "@/lib/config-store";
import {
  checkGateway,
  cleanLogLine,
  detectStuck,
  errorLines,
  isRepairRunning,
  readLastRepair,
  runRepair,
  type RepairDeps,
} from "@/lib/gateway-repair";

/** A gateway that answers once `healthyAfter` calls of `probe` have been made (Infinity = never). */
function deps(over: Partial<RepairDeps> & { healthyAfter?: number } = {}): RepairDeps & { calls: string[] } {
  const calls: string[] = [];
  let probes = 0;
  const healthyAfter = over.healthyAfter ?? Infinity;
  return {
    calls,
    probe: vi.fn(async () => { probes += 1; return probes > healthyAfter; }),
    unitState: vi.fn(async () => ({ failed: false, breaker: false, looping: false })),
    doctor: vi.fn(async () => { calls.push("doctor"); return "completed"; }),
    restartGateway: vi.fn(async () => { calls.push("restartGateway"); }),
    clawboxHealthy: vi.fn(async () => { calls.push("clawboxHealthy"); return true; }),
    restartClawbox: vi.fn(async () => { calls.push("restartClawbox"); }),
    backupConfig: vi.fn(async () => { calls.push("backup"); return "openclaw.json.bak"; }),
    sleep: vi.fn(async () => undefined),
    isOpenclaw: vi.fn(async () => true),
    restartInFlight: vi.fn(() => false),
    ...over,
  };
}

describe("detectStuck", () => {
  it("is not stuck as soon as one health check answers", async () => {
    const d = deps({ healthyAfter: 1 });
    expect(await detectStuck(d)).toEqual({ stuck: false });
    expect(d.probe).toHaveBeenCalledTimes(2);
  });

  it("is stuck after three failed checks about 30 s apart", async () => {
    const d = deps();
    expect(await detectStuck(d)).toEqual({ stuck: true, reason: "no_answer" });
    expect(d.probe).toHaveBeenCalledTimes(3);
    expect(d.sleep).toHaveBeenCalledTimes(2);
    expect(d.sleep).toHaveBeenCalledWith(30_000);
  });

  it("is not stuck while ClawBox itself is restarting the gateway", async () => {
    const d = deps({ restartInFlight: vi.fn(() => true) });
    expect(await detectStuck(d)).toEqual({ stuck: false });
  });

  it("is stuck at once when the unit failed or its restart breaker tripped", async () => {
    const failed = deps({ unitState: vi.fn(async () => ({ failed: true, breaker: false, looping: false })) });
    expect(await detectStuck(failed)).toEqual({ stuck: true, reason: "unit_failed" });
    expect(failed.probe).not.toHaveBeenCalled();
    const loop = deps({ unitState: vi.fn(async () => ({ failed: false, breaker: true, looping: true })) });
    expect(await detectStuck(loop)).toEqual({ stuck: true, reason: "restart_loop" });
  });
});

describe("runRepair", () => {
  it("runs no step on a healthy gateway", async () => {
    const d = deps({ healthyAfter: 0 });
    const report = await runRepair("owner", d).done;
    expect(report).toMatchObject({ healthyBefore: true, healthyAfter: true, steps: [] });
    expect(d.calls).toEqual([]);
  });

  it("runs the steps in order and stops as soon as the gateway answers", async () => {
    // probe 1 = before, 2 = after doctor (still down), 3 = after the restart (up).
    const d = deps({ healthyAfter: 2 });
    const report = await runRepair("owner", d).done;
    expect(d.calls).toEqual(["backup", "doctor", "restartGateway"]);
    expect(report?.steps).toEqual([
      { id: "doctor", status: "ok", detail: "completed", healthyAfter: false },
      { id: "restartGateway", status: "ok", healthyAfter: true },
    ]);
    expect(report).toMatchObject({ healthyBefore: false, healthyAfter: true, configBackup: "openclaw.json.bak" });
    expect(await readLastRepair()).toMatchObject({ trigger: "owner", healthyAfter: true });
  });

  it("stops after doctor when that alone brought it back", async () => {
    const d = deps({ healthyAfter: 1 });
    const report = await runRepair("scan", d).done;
    expect(d.calls).toEqual(["backup", "doctor"]);
    expect(report?.steps.map((s) => s.id)).toEqual(["doctor"]);
  });

  it("restarts ClawBox only when its own health check fails", async () => {
    const healthyClawbox = deps();
    const a = await runRepair("owner", healthyClawbox).done;
    expect(healthyClawbox.calls).toEqual(["backup", "doctor", "restartGateway", "clawboxHealthy"]);
    expect(a?.steps.at(-1)).toMatchObject({ id: "restartClawbox", status: "skipped" });

    const sickClawbox = deps({ clawboxHealthy: vi.fn(async () => false) });
    const b = await runRepair("owner", sickClawbox).done;
    expect(sickClawbox.restartClawbox).toHaveBeenCalledTimes(1);
    expect(b?.steps.map((s) => s.id)).toEqual(["doctor", "restartGateway", "restartClawbox"]);
  });

  it("never stops a gateway ClawBox is in the middle of restarting", async () => {
    const d = deps({ restartInFlight: vi.fn(() => true) });
    const report = await runRepair("owner", d).done;
    expect(report).toMatchObject({ healthyBefore: false, steps: [], note: "restart_in_flight" });
    expect(d.calls).toEqual([]);
  });

  it("writes what it knows before restarting ClawBox, which ends the process", async () => {
    const order: string[] = [];
    const d = deps({
      clawboxHealthy: vi.fn(async () => false),
      restartClawbox: vi.fn(async () => { order.push("restartClawbox"); }),
    });
    await runRepair("scan", d, { beforeClawboxRestart: async (r) => { order.push(`saved:${r.steps.map((s) => s.id).join(",")}`); } }).done;
    expect(order).toEqual(["saved:doctor,restartGateway,restartClawbox", "restartClawbox"]);
  });

  it("does not run doctor when openclaw.json could not be copied first", async () => {
    const d = deps({ healthyAfter: 2, backupConfig: vi.fn(async () => { throw new Error("EACCES"); }) });
    const report = await runRepair("owner", d).done;
    expect(d.doctor).not.toHaveBeenCalled();
    expect(report?.steps[0]).toMatchObject({ id: "doctor", status: "skipped" });
    expect(d.restartGateway).toHaveBeenCalledTimes(1);
  });

  it("is single-flight: a second Repair now joins the one running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const d = deps({ healthyAfter: 1, doctor: vi.fn(async () => { await gate; return "completed"; }) });
    const first = runRepair("owner", d);
    const second = runRepair("owner", d);
    expect(first.started).toBe(true);
    expect(second.started).toBe(false);
    expect(isRepairRunning()).toBe(true);
    release();
    expect(await second.done).toBe(await first.done);
    expect(d.doctor).toHaveBeenCalledTimes(1);
    expect(isRepairRunning()).toBe(false);
  });

  it("a scan joining a running repair still saves its result before ClawBox restarts", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const order: string[] = [];
    const d = deps({
      doctor: vi.fn(async () => { await gate; return "completed"; }),
      clawboxHealthy: vi.fn(async () => false),
      restartClawbox: vi.fn(async () => { order.push("restartClawbox"); }),
    });
    const owner = runRepair("owner", d);
    const scan = runRepair("scan", d, { beforeClawboxRestart: async () => { order.push("scan saved"); } });
    expect(scan.started).toBe(false);
    release();
    await scan.done;
    expect(order).toEqual(["scan saved", "restartClawbox"]);
    expect(await scan.done).toBe(await owner.done);
  });

  it("a scan joining while the repair's record is written is still saved before ClawBox restarts", async () => {
    let writing!: () => void;
    const recordWriting = new Promise<void>((r) => { writing = r; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    let releaseJoined!: () => void;
    const joinedGate = new Promise<void>((r) => { releaseJoined = r; });
    const order: string[] = [];
    const d = deps({
      clawboxHealthy: vi.fn(async () => false),
      restartClawbox: vi.fn(async () => { order.push("restartClawbox"); }),
    });
    const owner = runRepair("scan", d, { beforeClawboxRestart: async () => { writing(); await firstGate; order.push("first saved"); } });
    await recordWriting;
    const joined = runRepair("scan", d, { beforeClawboxRestart: async () => { await joinedGate; order.push("joined saved"); } });
    expect(joined.started).toBe(false);
    releaseFirst();
    // The first save is done; the joined one still runs: no restart yet.
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["first saved"]);
    releaseJoined();
    await owner.done;
    expect(order).toEqual(["first saved", "joined saved", "restartClawbox"]);
    expect(await joined.done).toBe(await owner.done);
  });

  it("a scan joining the moment the checkpoints are drained starts no save of its own before the restart is asked for", async () => {
    // The process-wide repair state: join from the very continuation that
    // marks the restart as begun, the boundary a joining scan used to fall in.
    const store = (globalThis as unknown as Record<symbol, Map<string, { restarting: unknown }>>)[Symbol.for("clawbox.process-store")].get("gateway-repair")!;
    const order: string[] = [];
    const d = deps({
      clawboxHealthy: vi.fn(async () => false),
      restartClawbox: vi.fn(async () => { order.push("restartClawbox"); }),
    });
    let joined: ReturnType<typeof runRepair> | null = null;
    let value = store.restarting;
    Object.defineProperty(store, "restarting", {
      configurable: true,
      get: () => value,
      set: (v) => {
        value = v;
        if (v && !joined) {
          queueMicrotask(() => {
            joined = runRepair("scan", d, {
              beforeClawboxRestart: async () => {
                order.push("joined save begun");
                await new Promise((r) => setTimeout(r, 5));
                order.push("joined saved");
              },
            });
          });
        }
      },
    });
    try {
      const owner = runRepair("scan", d, { beforeClawboxRestart: async () => { order.push("first saved"); } });
      await owner.done;
      await joined!.done;
    } finally {
      Object.defineProperty(store, "restarting", { configurable: true, enumerable: true, writable: true, value });
    }
    // Never a save begun while the restart was not yet asked for and left behind.
    expect(order).toEqual(["first saved", "restartClawbox", "joined save begun", "joined saved"]);
  });

  it("a scan joining after the restart began saves its result at once, then waits for the repair", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let restartAsked!: () => void;
    const asked = new Promise<void>((r) => { restartAsked = r; });
    const d = deps({
      clawboxHealthy: vi.fn(async () => false),
      restartClawbox: vi.fn(async () => { restartAsked(); await gate; }),
    });
    const owner = runRepair("owner", d);
    await asked;
    const saved: string[] = [];
    const scan = runRepair("scan", d, { beforeClawboxRestart: async (r) => { saved.push(r.steps.map((s) => s.id).join(",")); } });
    expect(scan.started).toBe(false);
    await Promise.resolve();
    expect(saved).toEqual(["doctor,restartGateway,restartClawbox"]);
    release();
    expect(await scan.done).toBe(await owner.done);
  });

  it("tries the scan's checkpoint even when the repair record cannot be written", async () => {
    const recordFile = path.join(DATA_DIR, "gateway-repair.json");
    fs.rmSync(recordFile, { recursive: true, force: true });
    // A non-empty folder where the record goes: the rename onto it fails.
    fs.mkdirSync(path.join(recordFile, "x"), { recursive: true });
    try {
      const saved: string[] = [];
      const d = deps({ clawboxHealthy: vi.fn(async () => false) });
      await runRepair("scan", d, { beforeClawboxRestart: async () => { saved.push("scan"); } }).done;
      expect(saved).toEqual(["scan"]);
      expect(d.restartClawbox).toHaveBeenCalledTimes(1);
    } finally {
      fs.rmSync(recordFile, { recursive: true, force: true });
    }
  });

  it("runs no doctor when ClawBox began restarting the gateway while openclaw.json was copied", async () => {
    let inFlight = false;
    const d = deps({
      restartInFlight: vi.fn(() => inFlight),
      backupConfig: vi.fn(async () => { inFlight = true; return "openclaw.json.bak"; }),
    });
    const report = await runRepair("owner", d).done;
    expect(d.doctor).not.toHaveBeenCalled();
    expect(report).toMatchObject({ steps: [], note: "restart_in_flight" });
  });

  it("is not available on a box that does not run OpenClaw", async () => {
    const d = deps({ isOpenclaw: vi.fn(async () => false) });
    expect(await runRepair("owner", d).done).toBeNull();
    expect(d.probe).not.toHaveBeenCalled();
  });
});

describe("checkGateway (the scan's part)", () => {
  it("healthy: no repair step runs", async () => {
    const d = deps({ healthyAfter: 0 });
    const check = await checkGateway(true, d);
    expect(check).toMatchObject({ available: true, stuck: false, repair: null });
    expect(d.calls).toEqual([]);
  });

  it("stuck with auto fixes off: reported, nothing repaired", async () => {
    const d = deps();
    const check = await checkGateway(false, d);
    expect(check).toMatchObject({ available: true, stuck: true, reason: "no_answer", repair: null });
    expect(d.calls).toEqual([]);
  });

  it("stuck with auto fixes on: the repair runs", async () => {
    // 3 failed detection probes, then before (down), after doctor (down), after restart (up).
    const d = deps({ healthyAfter: 5 });
    const check = await checkGateway(true, d);
    expect(check.stuck).toBe(true);
    expect(check.repair?.healthyAfter).toBe(true);
    expect(d.calls).toEqual(["backup", "doctor", "restartGateway"]);
  });

  it("on Hermes: not available, no detection", async () => {
    const d = deps({ isOpenclaw: vi.fn(async () => false) });
    const check = await checkGateway(true, d);
    expect(check).toMatchObject({ available: false, stuck: false, repair: null });
    expect(d.probe).not.toHaveBeenCalled();
  });
});

describe("log lines", () => {
  it("keeps error lines only, newest last, with credentials redacted", () => {
    const text = [
      "Dec 08 info: all good",
      "Dec 08 startup trace: plugin loadFailedCount=0.0",
      "Dec 08 error: auth failed for token sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      "Dec 08 warn: retrying",
      "Dec 08 Error: listen EADDRINUSE 127.0.0.1:18789",
    ].join("\n");
    const lines = errorLines(text, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("EADDRINUSE");
    expect(errorLines(text, 10).join("\n")).not.toContain("loadFailedCount");
    const redacted = errorLines(text, 10).join("\n");
    expect(redacted).not.toContain("sk-ant-api03-AAAA");
    // The cap, plus the one-character ellipsis sanitizeText marks a cut with.
    expect(cleanLogLine("x".repeat(1000)).length).toBeLessThanOrEqual(301);
  });
});
