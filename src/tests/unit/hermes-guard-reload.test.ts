import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv, testEnv } from "@/tests/helpers/env";

/**
 * An update that ships a new clawbox_staff_guard reaches the RUNNING dashboard:
 * the real register-mcp.sh and the real watcher over a temporary ~/.hermes, with
 * systemd and the restart stubbed.
 */

// Starts a real process (bash / python3).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const OURS = vi.hoisted(() => ["clawbox_email_directives", "clawbox_local_lean", "clawbox_staff_guard", "clawbox_spend_cap"]);
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  execFile: execFileMock,
}));
vi.mock("@/lib/hermes-dashboard-rpc", () => ({
  dashboardRpc: async (method: string) => (method === "plugins.list" ? { plugins: OURS.map((name) => ({ name })) } : null),
}));
const bounceMock = vi.hoisted(() => vi.fn());
const unitStateMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/hermes-dashboard-control", () => ({
  bounceHermesDashboard: bounceMock,
  hermesDashboardServing: async () => true,
  hermesDashboardUnitState: unitStateMock,
  hermesDashboardMainPid: async () => ({ read: true, pid: 1 }),
}));
vi.mock("@/lib/email-notify", () => ({ notifyOwner: async () => undefined }));

import {
  HERMES_PLUGIN_DEBOUNCE_MS,
  _resetHermesPluginReloadStateForTests,
  createHermesPluginWatcher,
  startHermesPluginWatcher,
} from "@/lib/hermes-plugin-reload";

const HOUR = 3_600_000;
const REPO = path.resolve(__dirname, "../../..");
const GUARD_FILES = ["__init__.py", "plugin.yaml", "staff_guard.py", "org-staff-policy.json"];
const CAN_RUN =
  process.platform !== "win32" && spawnSync("python3", ["-c", "import yaml"], { stdio: "ignore" }).status === 0;

let home: string;
let guardDir: string;
let restoreEnv: () => void;
/** When systemd says the dashboard started (its own monotonic clock), and how many times it does not answer first. */
let dashboardStartedMs: number;
let systemdTimeouts: number;
const monotonicMs = () => Number(process.hrtime.bigint()) / 1e6;

/** What clawbox-setup does at every start: this checkout's guard, installed by the real script. */
function registerMcp(extraEnv: Record<string, string> = {}): void {
  const r = spawnSync("bash", [path.join(REPO, "scripts/register-mcp.sh")], {
    encoding: "utf-8",
    env: testEnv({
      PATH: process.env.PATH ?? "",
      HOME: home,
      CLAWBOX_ROOT: REPO,
      HERMES_CONFIG: path.join(home, ".hermes", "config.yaml"),
      HERMES_BIN: path.join(home, "stub"),
      BUN_BIN: path.join(home, "stub"),
      CLAWBOX_EDITION_FILE: path.join(home, "edition.env"),
      ...extraEnv,
    }),
  });
  expect(r.status, r.stderr).toBe(0);
}

/** The guard as an earlier ClawBox left it: its files copied at `at`, and no record of a change. */
function earlierGuard(at: number, changed: Record<string, string> = {}): void {
  fs.rmSync(path.join(guardDir, "clawbox-changed-at"), { force: true });
  for (const name of GUARD_FILES) {
    if (name in changed) fs.writeFileSync(path.join(guardDir, name), changed[name]);
    fs.utimesSync(path.join(guardDir, name), at / 1000, at / 1000);
  }
}

/** A web server's life: a fresh watcher, ticked well past the debounce. */
function webServerStarts() {
  _resetHermesPluginReloadStateForTests();
  const clock = { ms: 0 };
  const watcher = createHermesPluginWatcher({ now: () => clock.ms });
  return async (ticks = 6) => {
    for (let i = 0; i < ticks; i++) {
      await watcher.tick();
      clock.ms += HERMES_PLUGIN_DEBOUNCE_MS + 1;
    }
  };
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-guard-reload-"));
  guardDir = path.join(home, ".hermes", "plugins", "clawbox_staff_guard");
  restoreEnv = saveEnv("HOME", "HERMES_HOME", "CLAWBOX_EDITION");
  process.env.HOME = home;
  delete process.env.HERMES_HOME;
  process.env.CLAWBOX_EDITION = "hermes";
  fs.mkdirSync(path.join(home, ".hermes"));
  fs.writeFileSync(path.join(home, "edition.env"), "CLAWBOX_EDITION=hermes\n");
  fs.writeFileSync(path.join(home, "stub"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const config = path.join(home, ".hermes", "config.yaml");
  fs.writeFileSync(config, "model:\n  default: m\n");
  if (CAN_RUN) {
    registerMcp();
    earlierGuard(Date.now() - HOUR);
    // Older than any dashboard here, also once a case sets the clock back.
    fs.utimesSync(config, (Date.now() - 24 * HOUR) / 1000, (Date.now() - 24 * HOUR) / 1000);
  }
  dashboardStartedMs = monotonicMs() - 10_000;
  systemdTimeouts = 0;
  execFileMock.mockReset().mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (e: Error | null, r?: { stdout: string }) => void) => {
    if (systemdTimeouts-- > 0) return cb(new Error("timed out"));
    cb(null, { stdout: `ExecMainStartTimestampMonotonic=${Math.round(dashboardStartedMs * 1_000)}\n` });
  });
  unitStateMock.mockReset().mockResolvedValue("running");
  bounceMock.mockReset().mockImplementation(async () => {
    dashboardStartedMs = monotonicMs();
    return "restarted";
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv();
  fs.rmSync(home, { recursive: true, force: true });
});

(CAN_RUN ? describe : describe.skip)("a new guard on a box whose dashboard keeps running", () => {
  for (const file of ["staff_guard.py", "org-staff-policy.json"]) {
    it(`restarts the dashboard once when ${file} changes under it`, async () => {
      earlierGuard(Date.now() - HOUR, { [file]: "{}" });
      const run = webServerStarts();
      await run();
      expect(bounceMock).not.toHaveBeenCalled();
      registerMcp();
      await run();
      expect(bounceMock).toHaveBeenCalledTimes(1);
    });
  }

  it("restarts it once on the first boot after the update, when nothing was recorded, and not at the next", async () => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    registerMcp();
    await webServerStarts()();
    expect(bounceMock).toHaveBeenCalledTimes(1);
    registerMcp();
    await webServerStarts()();
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  it("asks again on that boot when systemd does not say when the dashboard started", async () => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    registerMcp();
    systemdTimeouts = 3;
    await webServerStarts()(10);
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  /**
   * The real installer, slowed down: the dashboard starts `ms` before `file` is
   * replaced, or after it when negative, and the wall clock jumps by `jump` hours
   * between that replacement and the record of it.
   */
  function dashboardStartsBeforeCopy(ms: number, file = "staff_guard.py", jump = 0): void {
    fs.writeFileSync(path.join(home, "sitecustomize.py"), `
import os, time
replace, clock, copied = os.replace, time.monotonic_ns, []
wall, wall_ns = time.time, time.time_ns
def start():
    with open(${JSON.stringify(path.join(home, "started"))}, "w") as out:
        out.write(str(clock() / 1e6))
def slow_replace(src, dst):
    if not str(dst).endswith("/${file}"):
        return replace(src, dst)
    if ${ms} > 0:
        start()
        time.sleep(${Math.max(0, ms)} / 1000)
    replace(src, dst)
    copied.append(dst)
    time.time = lambda: wall() + ${jump} * 3600
    time.time_ns = lambda: wall_ns() + ${jump} * 3600 * 10**9
def slow_clock():
    now = clock()
    if ${ms} < 0 and copied:
        copied.clear()
        time.sleep(${Math.max(0, -ms)} / 1000)
        start()
        time.sleep(0.05)
    return now
os.replace, time.monotonic_ns = slow_replace, slow_clock
`);
    registerMcp({ PYTHONPATH: home });
    const now = Date.now;
    if (jump) vi.spyOn(Date, "now").mockImplementation(() => now() + jump * HOUR);
    dashboardStartedMs = Number(fs.readFileSync(path.join(home, "started"), "utf-8"));
    expect(dashboardStartedMs).toBeGreaterThan(0);
  }

  it.each([
    [1, "staff_guard.py"],
    [5, "staff_guard.py"],
    [100, "staff_guard.py"],
    [2, "org-staff-policy.json"],
  ])("restarts a dashboard that started %i ms before the new %s was copied", async (ms, file) => {
    earlierGuard(Date.now() - HOUR, { [file]: "{}" });
    dashboardStartsBeforeCopy(ms, file);
    await webServerStarts()();
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [1, "first look"],
    [1, "established watcher"],
    [-1, "first look"],
    [-1, "established watcher"],
  ])("goes by no wall clock: one that jumps %i h between the copy and its record (%s)", async (jump, who) => {
    for (const [ms, restarts] of [[1, 1], [-1, 0]]) {
      earlierGuard(Date.now() - 2 * HOUR, { "staff_guard.py": "old" });
      dashboardStartedMs = monotonicMs() - 10_000;
      bounceMock.mockClear();
      let run = webServerStarts();
      if (who === "established watcher") await run();
      dashboardStartsBeforeCopy(ms, "staff_guard.py", jump);
      if (who === "first look") run = webServerStarts();
      await run();
      expect(bounceMock, `started ${ms} ms before the copy`).toHaveBeenCalledTimes(restarts);
      vi.mocked(Date.now).mockRestore();
    }
  });

  it("restarts nothing for a guard that changed before this boot", async () => {
    fs.writeFileSync(path.join(guardDir, "clawbox-changed-at"), `another-boot ${monotonicMs()}\n`);
    await webServerStarts()();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it.each([
    [1, "first look"],
    [6, "first look"],
    [50, "first look"],
    [1, "established watcher"],
    [6, "established watcher"],
  ])("leaves a dashboard that started %i ms after the copy, also once the same file is copied again (%s)", async (ms, who) => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    const run = webServerStarts();
    if (who === "established watcher") await run();
    dashboardStartsBeforeCopy(-ms);
    await run(1);
    const code = path.join(guardDir, "staff_guard.py");
    fs.copyFileSync(code, `${code}.new`);
    fs.renameSync(`${code}.new`, code);
    await run();
    registerMcp();
    await webServerStarts()();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it("leaves a stopped dashboard that is started right after the copy, before the change is seen", async () => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    unitStateMock.mockResolvedValue("down");
    const run = webServerStarts();
    await run();
    dashboardStartsBeforeCopy(-50);
    unitStateMock.mockResolvedValue("running");
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it.each(["first look", "established watcher"])("waits for a copy that is under way, and the next start records one that was cut off (%s)", async (who) => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    const run = webServerStarts();
    if (who === "established watcher") await run();
    // Cut off after the last file that differs: nothing but the record says so.
    fs.copyFileSync(path.join(REPO, "scripts/hermes-plugins/clawbox_staff_guard/staff_guard.py"), path.join(guardDir, "staff_guard.py"));
    fs.writeFileSync(path.join(guardDir, "clawbox-changed-at"), "");
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
    registerMcp();
    await run();
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  it("restarts nothing for an identical guard, whoever copied it again and whenever", async () => {
    // An earlier ClawBox copied the same files anew after the dashboard started.
    earlierGuard(Date.now() - 1_000);
    registerMcp();
    const run = webServerStarts();
    await run();
    // Copied again under the watcher, and the next web server over that.
    earlierGuard(Date.now());
    await run();
    registerMcp();
    await webServerStarts()();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it("keeps the guard that runs when a failed copy took the files away", async () => {
    const run = webServerStarts();
    await run();
    fs.rmSync(guardDir, { recursive: true });
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it("restarts nothing while the dashboard is not running, at the first look or later", async () => {
    unitStateMock.mockResolvedValue("down");
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    registerMcp();
    const run = webServerStarts();
    await run();
    earlierGuard(Date.now(), { "staff_guard.py": "newer" });
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it.each([
    ["before the change is seen", 0, "running"],
    ["inside the debounce", 1, "running"],
    ["inside the debounce, still starting at its end", 1, "starting"],
  ])("restarts nothing when a stopped dashboard is started on the new guard %s", async (_when, ticksBefore, unit) => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    unitStateMock.mockResolvedValue("down");
    const run = webServerStarts();
    await run();
    registerMcp();
    await run(ticksBefore);
    unitStateMock.mockResolvedValue(unit);
    if (unit === "starting") await run(3);
    unitStateMock.mockResolvedValue("running");
    dashboardStartedMs = monotonicMs();
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it("restarts nothing when a stopped dashboard is started right after the first look", async () => {
    earlierGuard(Date.now() - HOUR, { "staff_guard.py": "old" });
    registerMcp();
    unitStateMock.mockResolvedValue("down");
    const run = webServerStarts();
    await run(1);
    unitStateMock.mockResolvedValue("running");
    dashboardStartedMs = monotonicMs();
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it("does not watch at all on an OpenClaw box", () => {
    process.env.CLAWBOX_EDITION = "openclaw";
    expect(startHermesPluginWatcher()).toBe(false);
    expect(bounceMock).not.toHaveBeenCalled();
  });
});
