import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

// The installer's copy of the boot guard (TASK-3410). scripts/gateway-pre-start.sh
// closes the directories OpenClaw 2026.12.x insists are private before a gateway
// START, but the install step reaches `openclaw doctor --fix` first — on a box
// provisioned with `umask 002` the doctor answers "No safe directory is
// available", records the migration incomplete and the update stops before any
// gateway could fix it. These run the REAL function out of install.sh, and pin
// that the step calls it before the doctor.

const INSTALL_SH = readFileSync(path.resolve(process.cwd(), "install.sh"), "utf-8");

/** The house pattern: lift the real function out of install.sh and run it. */
function shellFunction(name: string): string {
  const start = INSTALL_SH.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf("\n}", start);
  if (end < 0) throw new Error(`${name} has no closing brace`);
  const body = INSTALL_SH.slice(start, end + 2);
  const opens = (body.match(/\{/g) ?? []).length;
  const closes = (body.match(/\}/g) ?? []).length;
  if (opens !== closes) {
    throw new Error(`${name} was extracted truncated from install.sh (${opens} { vs ${closes} })`);
  }
  return body;
}

let dir: string;
let home: string;

function mode(p: string): number {
  return statSync(p).mode & 0o7777;
}

function run(tmpRoot: string): { status: number; stdout: string; stderr: string } {
  const program = [
    "set -euo pipefail",
    `CLAWBOX_HOME=${JSON.stringify(home)}`,
    `CLAWBOX_OPENCLAW_TMP_ROOT=${JSON.stringify(tmpRoot)}`,
    shellFunction("openclaw_private_dirs_fix"),
    "openclaw_private_dirs_fix",
  ].join("\n");
  const r = spawnSync("bash", ["-c", program], { encoding: "utf-8", timeout: 60_000 });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-install-dirs-"));
  home = path.join(dir, "home");
  mkdirSync(path.join(home, ".cache"), { recursive: true });
  mkdirSync(path.join(home, ".openclaw", "tmp"), { recursive: true });
  mkdirSync(path.join(dir, "tmp-root"), { recursive: true });
  for (const p of [home, path.join(home, ".cache"), path.join(home, ".openclaw"), path.join(home, ".openclaw", "tmp"), path.join(dir, "tmp-root")]) {
    chmodSync(p, 0o755);
  }
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("the install step closes the private directories before doctor", () => {
  it("is called before the doctor in step_openclaw_install", () => {
    const step = INSTALL_SH.slice(INSTALL_SH.indexOf("step_openclaw_install() {"));
    const call = step.indexOf("\n    openclaw_private_dirs_fix\n");
    const doctor = step.indexOf('openclaw doctor --fix');
    expect(call).toBeGreaterThan(-1);
    expect(doctor).toBeGreaterThan(-1);
    expect(call).toBeLessThan(doctor);
  });

  it("closes a 775 provisioning mode and says what it changed", () => {
    const tmpRoot = path.join(dir, "tmp-root");
    for (const p of [home, path.join(home, ".cache"), path.join(home, ".openclaw"), path.join(home, ".openclaw", "tmp"), tmpRoot]) {
      chmodSync(p, 0o775);
    }
    const r = run(tmpRoot);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    for (const p of [home, path.join(home, ".cache"), path.join(home, ".openclaw"), path.join(home, ".openclaw", "tmp"), tmpRoot]) {
      expect(mode(p)).toBe(0o755);
    }
    expect(r.stdout).toMatch(/was 775, now 755/);
  });

  it("leaves a sticky shared directory alone", () => {
    const tmpRoot = path.join(dir, "tmp-root");
    chmodSync(tmpRoot, 0o1777);
    const r = run(tmpRoot);
    expect(r.status).toBe(0);
    expect(mode(tmpRoot)).toBe(0o1777);
    expect(r.stdout).not.toContain(`${tmpRoot} was`);
  });

  it("is silent on a box that is already private", () => {
    const r = run(path.join(dir, "tmp-root"));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});
