import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

// The installer's copy of the boot guard (TASK-3410). scripts/gateway-pre-start.sh
// closes the directories OpenClaw 2026.12.x insists are private before a gateway
// START, but the install step reaches `openclaw doctor --fix` first — on a box
// provisioned with `umask 002` the doctor answers "No safe directory is
// available", the migration is recorded incomplete and the update stops before
// any gateway could fix it. These run the block OUT OF THE SHIPPED STEP and pin
// that it sits before the doctor inside step_openclaw_install.

const INSTALL_SH = readFileSync(path.resolve(process.cwd(), "install.sh"), "utf-8");

// Starts a real process (bash): vitest's 5 s test and 10 s hook defaults are not
// enough on a loaded CI runner. See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const FROM = "# ── The directories the core insists are private (before doctor) ";
const TO = "# ── End of the private-directory check ";

/** The shipped block, out of install.sh rather than a copy of it. */
function block(): string {
  const start = INSTALL_SH.indexOf(FROM);
  const end = INSTALL_SH.indexOf(TO, start);
  if (start < 0 || end < 0) throw new Error("the private-directory block is not in install.sh");
  return INSTALL_SH.slice(start, end);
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
    // `local` is a function builtin: the block lives inside step_openclaw_install.
    // install.sh runs the stat/chmod through as_clawbox so root never chmods a
    // path the account can rename; run it as the same user here.
    "as_clawbox() { \"$@\"; }",
    `wrapper() {\n${block()}\n}`,
    "wrapper",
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
  it("sits inside step_openclaw_install, before the doctor", () => {
    const step = INSTALL_SH.slice(INSTALL_SH.indexOf("step_openclaw_install() {"));
    const at = step.indexOf(FROM);
    const doctor = step.indexOf("openclaw doctor --fix");
    expect(at).toBeGreaterThan(-1);
    expect(doctor).toBeGreaterThan(-1);
    expect(at).toBeLessThan(doctor);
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

  it("never runs the stat or the chmod as root", () => {
    // A root chmod on a path under the clawbox home is a rename race: the block
    // must go through as_clawbox, which the block itself states.
    const b = block();
    expect(b).toContain("as_clawbox stat -c %a");
    expect(b).toContain("as_clawbox chmod go-w");
    expect(b).not.toMatch(/^\s*chmod go-w/m);
    expect(b).not.toMatch(/^\s*stat -c/m);
  });

  it("is silent on a box that is already private", () => {
    const r = run(path.join(dir, "tmp-root"));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});
