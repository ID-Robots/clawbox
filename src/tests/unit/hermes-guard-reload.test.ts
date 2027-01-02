import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";

/**
 * An update that ships a new clawbox_staff_guard reaches the RUNNING dashboard:
 * the real watcher over a real ~/.hermes, with systemd and the restart stubbed.
 */

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  execFile: execFileMock,
}));
vi.mock("@/lib/hermes-dashboard-rpc", () => ({
  dashboardRpc: async (method: string) => (method === "plugins.list" ? { plugins: [{ name: "clawbox_staff_guard" }] } : null),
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
let home: string;
let guardDir: string;
let restoreEnv: () => void;
let dashboardStartedAt: number;

/** The guard as register-mcp.sh installs it, its files written at `at`. */
function installGuard(code: string, at: number, table = "{}"): void {
  fs.mkdirSync(guardDir, { recursive: true });
  const files = { "__init__.py": "init", "plugin.yaml": "name: clawbox_staff_guard", "staff_guard.py": code, "org-staff-policy.json": table };
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(guardDir, name), text);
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
  installGuard("old", Date.now() - HOUR);
  fs.writeFileSync(path.join(home, ".hermes", "config.yaml"), "plugins:\n  enabled:\n    - clawbox_staff_guard\n");
  dashboardStartedAt = Date.now() - 10_000;
  execFileMock.mockReset().mockImplementation((_bin: string, _args: string[], _opts: unknown, cb: (e: null, r: { stdout: string }) => void) => {
    const monotonicUsec = Math.round((os.uptime() * 1_000 - (Date.now() - dashboardStartedAt)) * 1_000);
    cb(null, { stdout: `ExecMainStartTimestampMonotonic=${monotonicUsec}\n` });
  });
  unitStateMock.mockReset().mockResolvedValue("running");
  bounceMock.mockReset().mockImplementation(async () => {
    dashboardStartedAt = Date.now();
    return "restarted";
  });
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(home, { recursive: true, force: true });
});

describe("a new guard on a box whose dashboard keeps running", () => {
  it("restarts the dashboard once when the guard's code changes under it", async () => {
    const run = webServerStarts();
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
    installGuard("new", Date.now() - 1_000);
    await run();
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  it("restarts it once when only the policy table changes", async () => {
    const run = webServerStarts();
    await run();
    installGuard("old", Date.now() - 1_000, '{"hermes":{}}');
    await run();
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  it("restarts it once on the first boot after the update, when nothing was recorded, and not at the next", async () => {
    installGuard("new", Date.now() - 1_000);
    await webServerStarts()();
    expect(bounceMock).toHaveBeenCalledTimes(1);
    await webServerStarts()();
    expect(bounceMock).toHaveBeenCalledTimes(1);
  });

  it("restarts nothing for an identical guard, copied again or left alone", async () => {
    const run = webServerStarts();
    await run();
    installGuard("old", Date.now() - 1_000);
    await run();
    // The next web server, over the files register-mcp.sh left alone.
    installGuard("old", Date.now() - HOUR);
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

  it("restarts nothing while the dashboard is not running, nor once it was started on the new guard", async () => {
    unitStateMock.mockResolvedValue("down");
    installGuard("new", Date.now() - 1_000);
    const run = webServerStarts();
    await run();
    installGuard("newer", Date.now());
    await run();
    unitStateMock.mockResolvedValue("running");
    await run();
    expect(bounceMock).not.toHaveBeenCalled();
  });

  it("does not watch at all on an OpenClaw box", () => {
    process.env.CLAWBOX_EDITION = "openclaw";
    installGuard("new", Date.now() - 1_000);
    expect(startHermesPluginWatcher()).toBe(false);
    expect(bounceMock).not.toHaveBeenCalled();
  });
});
