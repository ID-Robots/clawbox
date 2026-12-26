import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * "Repair now" and an update never run together (TASK-3883): both stop the
 * gateway and migrate OpenClaw's state. The real updater, repair and route over
 * the real markers in data/config.json; only the box's commands are stood in for.
 */

const h = vi.hoisted(() => ({ doctor: vi.fn(async () => "completed"), config: `${process.env.CLAWBOX_ROOT}/data/fixture-openclaw.json` }));

// Every command parks for ever: an update that started stays running.
vi.mock("child_process", () => ({ exec: vi.fn(), execFile: vi.fn(), spawn: vi.fn() }));
vi.mock("@/lib/openclaw-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/openclaw-config")>()),
  CONFIG_PATH: h.config,
  runOpenclawDoctorFix: h.doctor,
  restartGateway: vi.fn(async () => undefined),
}));
vi.mock("@/lib/port-probe", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/port-probe")>()),
  // The gateway is down until doctor has been at it.
  isPortOpen: vi.fn(async () => h.doctor.mock.calls.length > 0),
}));
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: vi.fn(async () => true) }));
vi.mock("@/lib/same-origin", () => ({ isSameOriginRequest: vi.fn(() => true) }));

import { POST } from "@/app/setup-api/clawkeep/repair/route";
import { setMany } from "@/lib/config-store";
import { isRepairRunning, runRepair } from "@/lib/gateway-repair";
import * as updater from "@/lib/updater";

const THIS_BOOT = readFileSync("/proc/sys/kernel/random/boot_id", "utf-8").trim();
/** Past any kernel's pid_max: a process that is not there. */
const DEAD_PID = 2 ** 30;

/** What an update whose web server died leaves in data/config.json. */
const leftByAnUpdate = (over: { bootId?: string; at?: Date }) => setMany({
  update_in_progress: true,
  update_lock_holder: { pid: DEAD_PID, bootId: over.bootId ?? THIS_BOOT, startedTicks: "1", at: (over.at ?? new Date()).toISOString() },
});

const pressRepair = () => POST(new Request("http://localhost/setup-api/clawkeep/repair", { method: "POST", body: JSON.stringify({ action: "repair" }) }));

async function expectRefused(res: Response) {
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({ code: "update_in_progress", error: expect.stringMatching(/update is running/i) });
  await vi.waitFor(() => expect(isRepairRunning()).toBe(false));
  expect(h.doctor).not.toHaveBeenCalled();
}

async function expectRepairs(res: Response) {
  expect(res.status).toBe(202);
  await vi.waitFor(() => expect(isRepairRunning()).toBe(false));
  expect(h.doctor).toHaveBeenCalledOnce();
}

const clearMarkers = () => setMany({ update_in_progress: undefined, update_lock_holder: undefined, update_needs_continuation: undefined });

beforeEach(async () => {
  mkdirSync(path.dirname(h.config), { recursive: true });
  writeFileSync(h.config, "{}");
  h.doctor.mockClear();
  await clearMarkers();
});

afterEach(async () => {
  updater.resetUpdateState();
  await clearMarkers();
});

describe("a repair asked for during an update", () => {
  it("is refused while the update runs in this web server", async () => {
    expect(updater.startUpdate()).toEqual({ started: true });
    await expectRefused(await pressRepair());
  });

  it("is refused while the update waits for its second half after restarting ClawBox", async () => {
    await setMany({ update_needs_continuation: "build-1" });
    await expectRefused(await pressRepair());
  });

  it("is refused while a step of the update outlives the web server that started it", async () => {
    await leftByAnUpdate({});
    await expectRefused(await pressRepair());
  });
});

describe("an update asked for during a repair", () => {
  it("does not start, and starts once the repair is over", async () => {
    let finishDoctor: (outcome: string) => void = () => {};
    h.doctor.mockImplementationOnce(() => new Promise((resolve) => { finishDoctor = resolve; }));
    const { done } = runRepair("owner");
    const refusal = { started: false, error: expect.stringMatching(/being repaired/) };
    // From the very press, before the repair has looked at anything.
    expect(updater.startUpdate()).toEqual(refusal);
    await vi.waitFor(() => expect(h.doctor).toHaveBeenCalledOnce());
    expect(updater.startUpdate()).toEqual(refusal);
    expect(updater.startOpenclawUpdate()).toEqual(refusal);
    expect(updater.getUpdateState().phase).not.toBe("running");

    finishDoctor("completed");
    await done;
    expect(updater.startUpdate()).toEqual({ started: true });
  });
});

describe("what a crash left behind", () => {
  it("does not hold a repair off once the box has restarted since the update", async () => {
    await leftByAnUpdate({ bootId: "another-boot" });
    await expectRepairs(await pressRepair());
  });

  it("does not hold a repair off once the dead update is older than its longest step", async () => {
    await leftByAnUpdate({ at: new Date(Date.now() - 21 * 60_000) });
    await expectRepairs(await pressRepair());
  });

  it("does not hold an update off after a repair that failed", async () => {
    h.doctor.mockRejectedValueOnce(new Error("doctor was killed"));
    await expectRepairs(await pressRepair());
    expect(updater.startUpdate()).toEqual({ started: true });
  });
});
