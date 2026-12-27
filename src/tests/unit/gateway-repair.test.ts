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
    doctor: vi.fn(async () => { calls.push("doctor"); return "completed"; }),
    restartGateway: vi.fn(async () => { calls.push("restartGateway"); }),
    clawboxHealthy: vi.fn(async () => { calls.push("clawboxHealthy"); return true; }),
    restartClawbox: vi.fn(async () => { calls.push("restartClawbox"); }),
    backupConfig: vi.fn(async () => { calls.push("backup"); return "openclaw.json.bak"; }),
    isOpenclaw: vi.fn(async () => true),
    restartInFlight: vi.fn(() => false),
    updateRunning: vi.fn(async () => false),
    ...over,
  };
}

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
    const report = await runRepair("owner", d).done;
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
    const recordFile = path.join(DATA_DIR, "gateway-repair.json");
    fs.rmSync(recordFile, { recursive: true, force: true });
    try {
      let onDisk: unknown = null;
      const d = deps({
        clawboxHealthy: vi.fn(async () => false),
        restartClawbox: vi.fn(async () => { onDisk = await readLastRepair(); }),
      });
      await runRepair("owner", d).done;
      expect(onDisk).toMatchObject({ trigger: "owner", steps: [{ id: "doctor" }, { id: "restartGateway" }, { id: "restartClawbox" }] });
    } finally {
      fs.rmSync(recordFile, { recursive: true, force: true });
    }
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

  it("restarts ClawBox even when the repair record cannot be written", async () => {
    const recordFile = path.join(DATA_DIR, "gateway-repair.json");
    fs.rmSync(recordFile, { recursive: true, force: true });
    // A non-empty folder where the record goes: the rename onto it fails.
    fs.mkdirSync(path.join(recordFile, "x"), { recursive: true });
    try {
      const d = deps({ clawboxHealthy: vi.fn(async () => false) });
      await runRepair("owner", d).done;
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
