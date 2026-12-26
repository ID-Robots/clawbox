import { spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * /setup-api/update/ubuntu (TASK-2756) over the real src/lib/os-updates.ts: who
 * may start an install, what refuses it, and what the status says from the
 * records the root step leaves.
 */
const box = vi.hoisted(() => ({
  owner: true,
  updateRunning: false,
  startsMeanwhile: false,
  startRootStep: vi.fn(),
  recordAudit: vi.fn(async () => {}),
}));
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: async () => box.owner }));
vi.mock("@/lib/route-auth", () => ({
  requireSession: async () => (box.owner ? null : new Response("{}", { status: 403 })),
}));
vi.mock("@/lib/audit-log", () => ({ auditActorOf: async () => "clawbox", recordAudit: box.recordAudit }));
vi.mock("@/lib/updater", () => ({
  startWouldOverlapUpdate: async () => box.updateRunning,
  updateOwned: () => box.updateRunning || box.startsMeanwhile,
}));
vi.mock("@/lib/root-step-runner", () => ({ startRootStep: box.startRootStep, rootStepImplementedHere: () => null }));
vi.mock("@/lib/root-step-journal", async (original) => ({
  ...(await original<typeof import("@/lib/root-step-journal")>()),
  readRootStepJournalTail: async () => "Setting up curl (7.2) ...\nError: GDBus.Error: Unit packagekit.service is masked.\n",
}));

let dir = "";
let route: typeof import("@/app/setup-api/update/ubuntu/route");
let lib: typeof import("@/lib/os-updates");
let log: typeof import("@/lib/update-raw-log");
const now = () => Math.floor(Date.now() / 1000);
const record = (action: "check" | "apply", over: Record<string, unknown>) =>
  fs.writeFileSync(path.join(dir, `${action}.json`), JSON.stringify({
    phase: "done", step: "finish", code: "", error: "", pid: 0, startedAt: now(), updatedAt: now(),
    packages: [{ name: "curl", from: "7.1", to: "7.2", security: true }], ...over,
  }));
const post = (action: string, headers: Record<string, string> = {}) => route.POST(new Request("http://clawbox.local/setup-api/update/ubuntu", {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ action }),
}));
const get = async () => (await (await route.GET(new Request("http://clawbox.local/setup-api/update/ubuntu"))).json()) as import("@/lib/os-updates").OsUpdateStatus;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ubuntu-route-"));
  vi.stubEnv("CLAWBOX_ROOT", dir);
  vi.stubEnv("CLAWBOX_OS_UPDATES_DIR", dir);
  vi.stubEnv("CLAWBOX_REBOOT_REQUIRED_FLAG", path.join(dir, "reboot-required"));
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("clawbox.osUpdates")];
  box.owner = true;
  box.updateRunning = false;
  box.startsMeanwhile = false;
  box.startRootStep.mockReset().mockImplementation(async () => { record("apply", {}); });
  box.recordAudit.mockClear();
  vi.resetModules();
  route = await import("@/app/setup-api/update/ubuntu/route");
  lib = await import("@/lib/os-updates");
  log = await import("@/lib/update-raw-log");
  log.setUpdateLogDepsForTests({ spawn: () => undefined });
});
afterEach(async () => {
  await log.settleUpdateLogForTests();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("POST /setup-api/update/ubuntu", () => {
  it("is refused while a ClawBox update runs, and starts no root step", async () => {
    box.updateRunning = true;
    const res = await post("apply");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "clawbox_update" });
    expect(box.startRootStep).not.toHaveBeenCalled();
  });

  it("is refused when a ClawBox update starts while the question is being answered", async () => {
    box.startsMeanwhile = true;
    const res = await post("apply");
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "clawbox_update" });
    expect(box.startRootStep).not.toHaveBeenCalled();
  });

  it("is refused while a factory reset runs, which ends in a reboot", async () => {
    const { resetFlight } = await import("@/lib/factory-reset");
    resetFlight().running = true;
    const res = await post("apply").finally(() => { resetFlight().running = false; });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "factory_reset" });
    expect(box.startRootStep).not.toHaveBeenCalled();
    expect((await post("apply")).status).toBe(200);
  });

  it("is the owner's, from the box's own pages, and takes only its two actions", async () => {
    expect((await post("apply", { "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect((await post("dist-upgrade")).status).toBe(400);
    box.owner = false;
    expect((await post("apply")).status).toBe(403);
    expect(box.startRootStep).not.toHaveBeenCalled();
  });

  it("runs one at a time, holds a ClawBox update back meanwhile, and logs who, what and how it ended", async () => {
    let finish = () => {};
    box.startRootStep.mockImplementation(() => new Promise<void>((resolve) => {
      record("apply", { phase: "running", step: "install" });
      finish = () => { record("apply", {}); resolve(); };
    }));
    expect((await post("apply")).status).toBe(200);
    await vi.waitFor(() => expect(box.startRootStep).toHaveBeenCalledWith("os_updates_apply", expect.anything()));
    expect(await (await post("apply")).json()).toMatchObject({ code: "running" });
    expect(lib.osUpdateRunning()).toBe(true);
    expect(lib.osUpdateInstalling()).toBe(true);
    expect((await get()).running).toMatchObject({ action: "apply", step: "install", detail: "Setting up curl (7.2) ..." });
    expect((await get()).apply).toBeNull();

    finish();
    await vi.waitFor(() => expect(lib.osUpdateRunning()).toBe(false));
    expect(box.startRootStep).toHaveBeenCalledTimes(1);
    expect(box.recordAudit).toHaveBeenCalledWith({ event: "update_start", actor: "clawbox", detail: { ubuntu: true } }, expect.anything());
    const run = await log.latestUpdateLog();
    expect(run).toMatchObject({ finished: true, outcome: "completed", flow: "ubuntu" });
    const text = fs.readFileSync(log.updateLogFile(run!.id)!, "utf8");
    expect(text).toContain("Ubuntu package updates, started by clawbox");
    expect(text).toMatch(/started \d{4}-\d\d-\d\dT/);
  });

  // libc6's own update re-executes systemd, and `systemctl start` fails under a
  // unit that runs on: seen on a board, where the log closed as "interrupted".
  it("follows an install to its end when the start call is cut off under it", async () => {
    const root = spawn("bash", ["-c", "read", "install.sh", "--step", "os_updates_apply"], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      box.startRootStep.mockImplementation(async () => {
        record("apply", { phase: "running", step: "install", pid: root.pid });
        throw new Error("Command failed: D-Bus connection terminated");
      });
      await post("apply");
      await vi.waitFor(() => expect(box.startRootStep).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(lib.osUpdateRunning()).toBe(true);
      expect(await log.latestUpdateLog()).toMatchObject({ finished: false });
      record("apply", { pid: root.pid });
    } finally {
      root.stdin.end("\n");
    }
    await vi.waitFor(async () => expect(await log.latestUpdateLog()).toMatchObject({ finished: true, outcome: "completed" }), { timeout: 10_000 });
    await vi.waitFor(() => expect(lib.osUpdateRunning()).toBe(false));
  });

  it("does not count a check as an install, which a restart has to wait for", async () => {
    let finish = () => {};
    box.startRootStep.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    record("check", { step: "finish", startedAt: now() - 60 });
    await post("check");
    expect(lib.osUpdateRunning()).toBe(true);
    // The last run's record says nothing of this one, which may start with a repair.
    expect(lib.osUpdateInstalling()).toBe(true);
    record("check", { phase: "running", step: "refresh" });
    expect(lib.osUpdateInstalling()).toBe(false);
    await vi.waitFor(() => expect(box.startRootStep).toHaveBeenCalled());
    finish();
    await vi.waitFor(() => expect(lib.osUpdateRunning()).toBe(false));
  });

  it("counts a check as one while it repairs what a cut install left", async () => {
    const root = spawn("bash", ["-c", "read -r _", "--step", "os_updates_check"], { stdio: ["pipe", "ignore", "ignore"] });
    try {
      await vi.waitFor(() => expect(fs.readFileSync(`/proc/${root.pid}/cmdline`, "utf8")).toContain("--step"));
      record("check", { phase: "running", step: "repair", pid: root.pid });
      expect(lib.osUpdateInstalling()).toBe(true);
      record("check", { phase: "running", step: "refresh", pid: root.pid });
      expect(lib.osUpdateInstalling()).toBe(false);
    } finally {
      root.stdin.end("\n");
    }
  });

  it("reports the apt lock from the step's record", async () => {
    box.startRootStep.mockImplementation(async () => {
      record("apply", { phase: "failed", code: "apt_locked", error: "The apt lock is held", packages: [] });
      throw new Error("Job failed");
    });
    await post("apply");
    await vi.waitFor(async () => expect((await get()).running).toBeNull());
    expect((await get()).apply).toMatchObject({ ok: false, code: "apt_locked", error: "The apt lock is held" });
    expect(await log.latestUpdateLog()).toMatchObject({ outcome: "failed" });
  });

  it("says so when the step could not be started, never the last run's answer", async () => {
    record("apply", { startedAt: now() - 900, updatedAt: now() - 600 });
    box.startRootStep.mockRejectedValue(Object.assign(new Error("run the repair command"), { rootStepUnavailable: true }));
    await post("apply");
    await vi.waitFor(async () => expect((await get()).running).toBeNull());
    expect((await get()).apply).toMatchObject({ ok: false, code: "not_started", error: "run the repair command" });
  });
});

describe("GET /setup-api/update/ubuntu", () => {
  it("answers what waits, and a restart from Ubuntu's own flag", async () => {
    record("check", {});
    expect(await get()).toMatchObject({ supported: true, running: null, rebootRequired: false, check: { ok: true, packages: [{ name: "curl" }] } });
    fs.writeFileSync(path.join(dir, "reboot-required"), "");
    expect((await get()).rebootRequired).toBe(true);
  });

  it("does not offer a list from before the last install", async () => {
    record("check", { updatedAt: now() - 60 });
    record("apply", { phase: "failed", code: "install" });
    expect((await get()).check).toBeNull();
    record("apply", { phase: "failed", code: "apt_locked" });
    expect((await get()).check).toMatchObject({ ok: true });
  });

  it("reads a run whose process is gone as cut short, not as running", async () => {
    record("apply", { phase: "running", step: "install", pid: process.pid });
    expect(await get()).toMatchObject({ running: null, apply: { ok: false, code: "interrupted" } });
    expect(lib.osUpdateRunning()).toBe(false);
  });
});
