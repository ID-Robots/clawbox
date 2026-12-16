import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

import { testEnv } from "@/tests/helpers/env";

// Starts a real process (bash): vitest's 5 s test and 10 s hook defaults are not
// enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The boot guard that closes the directories OpenClaw 2026.12.x insists are
// private.
//
// The failure it was written for (a customer box, 2026-12-10): the box was
// provisioned with `umask 002`, so ~/.cache and ~/.openclaw/tmp were created at
// 775. The 2026.12.6 upgrade began checking those ancestors, refused to start,
// and the box showed only a login page; because the gateway never started, the
// agent-database migration stayed "1 of 2" and every later update answered
// "recorded the migration as incomplete (degraded)".
//
// It runs the BLOCK OUT OF THE SHIPPED SCRIPT rather than a copy, like every
// other gateway-pre-start suite, so a drift between the two fails here.
//
// The shapes pinned:
//
//   the mode the core wants — a 775 directory (group-writable, no sticky bit)
//                            is closed to the group and named on stdout.
//   the owner's sticky bit  — 1777 /tmp-style directories are exactly what the
//                            core accepts, so they are left alone.
//   nothing to say          — a 700 directory is not touched, and a clean box
//                            prints nothing: this runs on every boot.
//   a symlink is not ours   — chmod on a link would change a target the core
//                            never checked, so links are skipped.
//   never a failed boot     — a chmod that cannot land is a WARN, not an exit:
//                            this is an ExecStartPre and a box with a warning
//                            still has an agent.

const SCRIPT = path.resolve(process.cwd(), "scripts/gateway-pre-start.sh");
const hasBash = spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0;
const d = hasBash ? describe : describe.skip;

/** The shipped block, out of the real script rather than a copy of it. */
function block(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const from = "# ── The directories the core insists are private ";
  const to = "# ── End of the private-directory check ";
  const start = src.indexOf(from);
  const end = src.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error("the private-directory block is not in gateway-pre-start.sh");
  return src.slice(start, end);
}

let dir: string;
let home: string;
let stateDir: string;
let tmpRoot: string;

function run(extraEnv: Record<string, string> = {}): { status: number; stdout: string; stderr: string } {
  const program = [
    "set -euo pipefail",
    `CLAWBOX_HOME_DIR=${JSON.stringify(home)}`,
    `OPENCLAW_STATE_DIR=${JSON.stringify(stateDir)}`,
    `CLAWBOX_OPENCLAW_TMP_ROOT=${JSON.stringify(tmpRoot)}`,
    block(),
  ].join("\n");
  const r = spawnSync("bash", ["-c", program], {
    encoding: "utf-8",
    env: testEnv({ PATH: process.env.PATH ?? "/usr/bin:/bin", ...extraEnv }),
    timeout: 60_000,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function mode(p: string): number {
  return statSync(p).mode & 0o7777;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "clawbox-private-dirs-"));
  home = path.join(dir, "home");
  stateDir = path.join(home, ".openclaw");
  tmpRoot = path.join(dir, "openclaw-tmp");
  mkdirSync(path.join(home, ".cache"), { recursive: true });
  mkdirSync(path.join(stateDir, "tmp"), { recursive: true });
  mkdirSync(tmpRoot, { recursive: true });
  // Known start for every directory the block looks at: mkdir inherits the
  // runner's umask, and a 775 state dir from it would be the block's own
  // business, not the mode the case under test means to set.
  for (const p of [home, path.join(home, ".cache"), stateDir, path.join(stateDir, "tmp"), tmpRoot]) {
    chmodSync(p, 0o755);
  }
  // The provisioning umask this guard exists for.
  chmodSync(home, 0o775);
  chmodSync(path.join(home, ".cache"), 0o775);
  chmodSync(path.join(stateDir, "tmp"), 0o775);
  chmodSync(tmpRoot, 0o775);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

d("private directories before the gateway starts", () => {
  it("closes every group-writable ancestor of the temp root and says so", () => {
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    for (const p of [home, path.join(home, ".cache"), path.join(stateDir, "tmp"), tmpRoot]) {
      expect(mode(p)).toBe(0o755);
    }
    expect(r.stdout).toContain(home);
    expect(r.stdout).toMatch(/was 775, now 755/);
  });

  it("leaves a sticky world-writable directory alone, as the core does", () => {
    chmodSync(tmpRoot, 0o1777);
    const r = run();
    expect(r.status).toBe(0);
    expect(mode(tmpRoot)).toBe(0o1777);
    expect(r.stdout).not.toContain(`${tmpRoot} was`);
  });

  it("is silent on a box that is already private", () => {
    for (const p of [home, path.join(home, ".cache"), stateDir, path.join(stateDir, "tmp"), tmpRoot]) {
      chmodSync(p, 0o755);
    }
    const r = run();
    expect(r.status).toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });

  it("skips a symlinked directory instead of chmodding something it never checked", () => {
    rmSync(tmpRoot, { recursive: true, force: true });
    const target = path.join(dir, "elsewhere");
    mkdirSync(target);
    chmodSync(target, 0o775);
    spawnSync("ln", ["-s", target, tmpRoot]);
    const r = run();
    expect(r.status).toBe(0);
    expect(mode(target)).toBe(0o775);
    expect(r.stdout).not.toContain(`${tmpRoot} was`);
  });

  it("does not fail the boot when the mode cannot be changed", () => {
    // A chmod that answers EPERM for this one directory: a `chmod` first on
    // PATH fails for it and passes every other call through, so the block runs
    // for real and only that directory is refused. (A directory owned by
    // another user is the same shape, but a test that runs as root in a
    // container can chmod it anyway, which is how this case used to skip.)
    chmodSync(tmpRoot, 0o775);
    const bin = path.join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      path.join(bin, "chmod"),
      `#!/bin/sh\nfor a in "$@"; do if [ "$a" = ${JSON.stringify(tmpRoot)} ]; then echo "chmod: cannot change" >&2; exit 1; fi; done\nexec /bin/chmod "$@"\n`,
      { mode: 0o755 },
    );
    const r = run({ PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}` });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("could not be changed");
    expect(mode(tmpRoot)).toBe(0o775);
  });
});
