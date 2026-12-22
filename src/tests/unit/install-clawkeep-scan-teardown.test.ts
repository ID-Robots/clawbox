import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { testEnv } from "@/tests/helpers/env";

/**
 * TASK-3879: ClawKeep's experimental daily security scan is gone, and a box
 * that updated while it shipped has its timer enabled. install.sh and
 * install-x64.sh take both units down on update — timer disabled and stopped,
 * service stopped, files removed, systemd told — idempotently and silently on
 * a box that never had them; install.sh also removes the policy-rc.d of the
 * retired security_updates root step, but only when it is exactly the one that
 * step wrote. Driven against each script's own text: the registry line and the
 * function, lifted out and run with the system paths moved into a temp dir and
 * systemctl stubbed.
 */

// Real bash per case; see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const SCRIPTS = {
  "install.sh": fs.readFileSync(path.join(REPO, "install.sh"), "utf-8"),
  "install-x64.sh": fs.readFileSync(path.join(REPO, "install-x64.sh"), "utf-8"),
} as const;
type Script = keyof typeof SCRIPTS;

const TIMER = "clawbox-security-scan.timer";
const SERVICE = "clawbox-security-scan.service";

/** The file the retired step wrote, byte for byte (printf '%s\n' of its body). */
const OUR_POLICY = [
  "#!/bin/sh",
  "# ClawBox security_updates step: holds service starts back only while the step runs",
  "[ -e '/run/clawbox/security-updates.lock' ] || exit 0",
  "flock -n -E 101 '/run/clawbox/security-updates.lock' true 2>/dev/null",
  "[ $? -ne 101 ] || exit 101",
  "exit 0",
  "",
].join("\n");

function shellFunction(source: string, name: string): string {
  const start = source.indexOf(`\n${name}() {`);
  if (start < 0) throw new Error(`${name} not found`);
  const end = source.indexOf("\n}", start + 1);
  if (end < 0) throw new Error(`${name} has no closing brace`);
  const body = source.slice(start + 1, end + 2);
  const opens = (body.match(/\{/g) ?? []).length;
  const closes = (body.match(/\}/g) ?? []).length;
  if (opens !== closes) throw new Error(`${name} was extracted truncated (${opens} { vs ${closes} })`);
  return body;
}

function registryLine(source: string): string {
  const m = /^CLAWKEEP_SCAN_UNITS=\(.*\)$/m.exec(source);
  if (!m) throw new Error("CLAWKEEP_SCAN_UNITS not found");
  return m[0];
}

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-scan-teardown-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Result {
  status: number | null;
  out: string;
  calls: string[];
  unitDir: string;
  policy: string;
  lock: string;
}

/** remove_clawkeep_scan_units with /etc/systemd/system, the policy-rc.d and the lock moved into tmp. */
function run(script: Script, opts: { prelude?: string; systemctlFails?: boolean } = {}): Result {
  const unitDir = path.join(tmp, "etc-systemd");
  const policy = path.join(tmp, "policy-rc.d");
  const lock = path.join(tmp, "security-updates.lock");
  fs.mkdirSync(path.join(unitDir, "timers.target.wants"), { recursive: true });
  const source = SCRIPTS[script];
  const fn = shellFunction(source, "remove_clawkeep_scan_units")
    .replaceAll("/etc/systemd/system", unitDir)
    .replace('policy="/usr/sbin/policy-rc.d"', `policy=${JSON.stringify(policy)}`)
    .replace('lock="/run/clawbox/security-updates.lock"', `lock=${JSON.stringify(lock)}`);
  const registry = registryLine(source);
  // The two assignments above are the only system paths the function may keep
  // as text: the policy body names the production lock path, which is what the
  // file on a box says too.
  const stray = fn.replaceAll("/run/clawbox/security-updates.lock", "").match(/\/etc\/|\/usr\/sbin|\/run\//);
  if (stray) throw new Error(`a real system path survived the redirection: ${stray[0]}`);
  const log = path.join(tmp, "systemctl.log");
  const body = [
    "set -euo pipefail",
    `systemctl() { echo "$*" >> ${JSON.stringify(log)}; return ${opts.systemctlFails ? 1 : 0}; }`,
    registry,
    fn,
    opts.prelude ?? "",
    "remove_clawkeep_scan_units",
  ].join("\n");
  const r = spawnSync("bash", ["-c", body], { encoding: "utf-8", env: testEnv({ PATH: process.env.PATH ?? "" }), timeout: 20_000 });
  const calls = fs.existsSync(log) ? fs.readFileSync(log, "utf-8").split("\n").filter(Boolean) : [];
  return { status: r.status, out: `${r.stdout}${r.stderr}`, calls, unitDir, policy, lock };
}

/** A box that updated while the scan shipped: both units, the timer enabled, and an unrelated timer beside them. */
function installScanUnits(): { unitDir: string } {
  const unitDir = path.join(tmp, "etc-systemd");
  fs.mkdirSync(path.join(unitDir, "timers.target.wants"), { recursive: true });
  fs.writeFileSync(path.join(unitDir, TIMER), "[Timer]\nOnCalendar=daily\n");
  fs.writeFileSync(path.join(unitDir, SERVICE), "[Service]\nType=oneshot\n");
  fs.symlinkSync(path.join(unitDir, TIMER), path.join(unitDir, "timers.target.wants", TIMER));
  fs.writeFileSync(path.join(unitDir, "clawbox-heartbeat.timer"), "[Timer]\n");
  fs.symlinkSync(path.join(unitDir, "clawbox-heartbeat.timer"), path.join(unitDir, "timers.target.wants", "clawbox-heartbeat.timer"));
  return { unitDir };
}

describe.each(Object.keys(SCRIPTS) as Script[])("%s — the retired scan's units", (script) => {
  it("disables and stops them, removes both files and tells systemd, in that order", () => {
    const { unitDir } = installScanUnits();
    const r = run(script);
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(unitDir, TIMER))).toBe(false);
    expect(fs.existsSync(path.join(unitDir, SERVICE))).toBe(false);
    // The timer's link goes too, even where systemd was not there to remove it.
    expect(fs.lstatSync(path.join(unitDir, "timers.target.wants", TIMER), { throwIfNoEntry: false })).toBeUndefined();
    const disable = r.calls.indexOf(`disable --now ${TIMER}`);
    const stop = r.calls.indexOf(`stop ${SERVICE}`);
    const reload = r.calls.indexOf("daemon-reload");
    expect(disable).toBeGreaterThanOrEqual(0);
    expect(stop).toBeGreaterThan(disable);
    expect(reload).toBeGreaterThan(stop);
    expect(r.calls.some((c) => c.startsWith("reset-failed") && c.includes(SERVICE) && c.includes(TIMER))).toBe(true);
    expect(r.out).toMatch(/ClawKeep security scan removed/);
    // Nothing else of the box's was touched.
    expect(fs.existsSync(path.join(unitDir, "clawbox-heartbeat.timer"))).toBe(true);
    expect(fs.existsSync(path.join(unitDir, "timers.target.wants", "clawbox-heartbeat.timer"))).toBe(true);
  });

  it("is idempotent: a second run says nothing and asks systemd for nothing", () => {
    installScanUnits();
    expect(run(script).status).toBe(0);
    fs.rmSync(path.join(tmp, "systemctl.log"));
    const again = run(script);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toBe("");
    expect(again.calls).toEqual([]);
  });

  it("is silent and touches nothing on a box that never had them", () => {
    fs.mkdirSync(path.join(tmp, "etc-systemd"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "etc-systemd", "clawbox-heartbeat.timer"), "[Timer]\n");
    const r = run(script);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toBe("");
    expect(r.calls).toEqual([]);
    expect(fs.existsSync(path.join(tmp, "etc-systemd", "clawbox-heartbeat.timer"))).toBe(true);
  });

  it("finishes the job when only one of the two files is left", () => {
    const { unitDir } = installScanUnits();
    fs.rmSync(path.join(unitDir, TIMER));
    fs.rmSync(path.join(unitDir, "timers.target.wants", TIMER));
    const r = run(script);
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(unitDir, SERVICE))).toBe(false);
    expect(r.calls).toContain("daemon-reload");
  });

  it("still removes the files and succeeds where systemctl itself fails (systemd not running)", () => {
    const { unitDir } = installScanUnits();
    const r = run(script, { systemctlFails: true });
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(path.join(unitDir, TIMER))).toBe(false);
    expect(fs.existsSync(path.join(unitDir, SERVICE))).toBe(false);
    expect(fs.lstatSync(path.join(unitDir, "timers.target.wants", TIMER), { throwIfNoEntry: false })).toBeUndefined();
  });
});

describe("install.sh — the retired security_updates step's policy-rc.d", () => {
  const written = (p: string) => fs.writeFileSync(p, OUR_POLICY, { mode: 0o755 });

  it("removes the file with our exact body, which a hard stop can leave behind, and says so", () => {
    const policy = path.join(tmp, "policy-rc.d");
    written(policy);
    const r = run("install.sh");
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(policy)).toBe(false);
    expect(r.out).toMatch(/Removing a policy-rc\.d/);
    // No unit was there, so systemd was not asked about any.
    expect(r.calls).toEqual([]);
  });

  it("removes only that: another policy-rc.d, an edited copy, and a link are left alone, silently", () => {
    const policy = path.join(tmp, "policy-rc.d");
    for (const body of ["#!/bin/sh\nexit 101\n", OUR_POLICY + "echo extra\n", OUR_POLICY + "\n", OUR_POLICY.replace("exit 0", "exit 1")]) {
      fs.writeFileSync(policy, body, { mode: 0o755 });
      const r = run("install.sh");
      expect(r.status, r.out).toBe(0);
      expect(fs.readFileSync(policy, "utf-8")).toBe(body);
      expect(r.out).toBe("");
    }
    fs.rmSync(policy);
    const target = path.join(tmp, "elsewhere");
    fs.writeFileSync(target, OUR_POLICY);
    fs.symlinkSync(target, policy);
    const r = run("install.sh");
    expect(r.status, r.out).toBe(0);
    expect(fs.lstatSync(policy).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, "utf-8")).toBe(OUR_POLICY);
  });

  it("leaves it to a step that still holds the lock", () => {
    const policy = path.join(tmp, "policy-rc.d");
    const lock = path.join(tmp, "security-updates.lock");
    written(policy);
    fs.writeFileSync(lock, "");
    const r = run("install.sh", { prelude: `exec 8>${JSON.stringify(lock)}\nflock -n 8` });
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(policy)).toBe(true);
    // The lock file left by a finished step holds nothing: then it goes.
    const after = run("install.sh");
    expect(after.status, after.out).toBe(0);
    expect(fs.existsSync(policy)).toBe(false);
  });

  it("holds the step's lock while it removes the file", () => {
    const policy = path.join(tmp, "policy-rc.d");
    const lock = path.join(tmp, "security-updates.lock");
    const seen = path.join(tmp, "seen");
    written(policy);
    const r = run("install.sh", { prelude: `rm() { flock -n ${JSON.stringify(lock)} true && echo free > ${JSON.stringify(seen)} || echo held > ${JSON.stringify(seen)}; command rm "$@"; }` });
    expect(r.status, r.out).toBe(0);
    expect(fs.readFileSync(seen, "utf-8").trim()).toBe("held");
    expect(fs.existsSync(policy)).toBe(false);
  });

  it("install-x64.sh keeps no policy-rc.d logic: the root step it belonged to never ran on a PC", () => {
    expect(shellFunction(SCRIPTS["install-x64.sh"], "remove_clawkeep_scan_units")).not.toMatch(/policy-rc\.d/);
    expect(fs.readFileSync(path.join(REPO, "scripts/x64-migration/clawbox-x64-root-step.sh"), "utf-8")).not.toMatch(/security_updates/);
  });
});

describe("where the teardown runs", () => {
  it("install.sh: step_systemd_services (every update) takes the units down, before it can stop on anything else", () => {
    const body = shellFunction(SCRIPTS["install.sh"], "step_systemd_services");
    expect(body).toMatch(/\n  remove_clawkeep_scan_units\n/);
    expect(body.indexOf("remove_clawkeep_scan_units")).toBeLessThan(body.indexOf("install_root_libexec ||"));
  });

  it("install-x64.sh: step_apt_update (the step every update runs) and step_systemd_services both do", () => {
    for (const step of ["step_apt_update", "step_systemd_services"]) {
      expect(shellFunction(SCRIPTS["install-x64.sh"], step), step).toMatch(/\n  remove_clawkeep_scan_units\n/);
    }
  });
});

describe("what is gone", () => {
  it("neither installer registers, writes, enables or dispatches the scan any more", () => {
    for (const [name, source] of Object.entries(SCRIPTS)) {
      // The teardown is the only place the units are named, and it only ever removes them.
      const lines = source.split("\n").filter((l) => /clawbox-security-scan/.test(l) && !l.trim().startsWith("#"));
      for (const l of lines) {
        expect(l, name).toMatch(/^CLAWKEEP_SCAN_UNITS=|systemctl (disable --now|stop)|rm -f/);
      }
      expect(source, name).not.toMatch(/systemctl enable[^\n]*clawbox-security-scan/);
      expect(source, name).not.toMatch(/step_security_updates|SECURITY_FIX/);
    }
    const install = SCRIPTS["install.sh"];
    const dispatch = /DISPATCH_STEPS=\(([\s\S]*?)\n\)/.exec(install)?.[1] ?? "";
    expect(dispatch).toContain("systemd_services");
    expect(dispatch).not.toContain("security_updates");
  });

  it("config/ ships no unit for it, and no root-step list names its step", () => {
    expect(fs.existsSync(path.join(REPO, "config", TIMER))).toBe(false);
    expect(fs.existsSync(path.join(REPO, "config", SERVICE))).toBe(false);
    for (const f of ["config/clawbox-root-step.sh", "config/clawbox-run-root-step.sh", "src/lib/root-steps.ts"]) {
      expect(fs.readFileSync(path.join(REPO, f), "utf-8"), f).not.toMatch(/security_updates/);
    }
  });

  it("the web server has no route for the old scan or its timer's tick", () => {
    const base = path.join(REPO, "src/app/setup-api/clawkeep");
    expect(fs.existsSync(path.join(base, "security-scan"))).toBe(false);
    expect(fs.existsSync(path.join(base, "repair/route.ts"))).toBe(true);
    expect(fs.readFileSync(path.join(REPO, "src/proxy.ts"), "utf-8")).not.toMatch(/security-scan/);
  });
});
