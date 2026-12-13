/**
 * @vitest-environment node
 *
 * TASK-3179: a trial image's checkout had a cut history with no shallow marker
 * (cloned from a mirror of a shallow checkout), so every clone's update failed
 * at `git fetch origin` ("fatal: pack has 2 unresolved deltas").
 * scripts/trial/build-image.sh's verify_checkout, run before the cleanup and
 * the poweroff, refuses a shallow checkout, a cut history and an origin that
 * does not answer, against real git repositories.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Starts real bash and git: see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SCRIPT = readFileSync(path.join(process.cwd(), "scripts", "trial", "build-image.sh"), "utf-8");
const NL = String.fromCharCode(10);

function extractShellFunction(name: string): string {
  const start = SCRIPT.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in build-image.sh`);
  const end = SCRIPT.indexOf(`${NL}}`, start);
  return SCRIPT.slice(start, end + 2);
}

const VERIFY = extractShellFunction("verify_checkout");

let tmp: string;
let upstream: string;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
    cwd, encoding: "utf-8", env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "build-image-checkout-")));
  upstream = path.join(tmp, "upstream");
  fs.mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(upstream, "file.txt"), `version ${i}${NL}`.repeat(50 * i));
    git(upstream, "add", "-A");
    git(upstream, "commit", "-q", "-m", `commit ${i}`);
  }
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function verify(checkout: string): { status: number; out: string } {
  const script = [
    "set -euo pipefail",
    `PROJECT_DIR=${JSON.stringify(checkout)} CLAWBOX_USER=clawbox`,
    'say() { echo "[build-image] $*"; }',
    'die() { echo "[build-image] Error: $*" >&2; exit 1; }',
    // runuser in the image; the test's own account here.
    'as_clawbox() { "$@"; }',
    VERIFY,
    "verify_checkout",
  ].join(NL);
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf-8", env: { NODE_ENV: "test", PATH: process.env.PATH ?? "", HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" },
  });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

describe("build-image.sh verify_checkout (TASK-3179)", () => {
  it("passes a full clone whose origin answers", () => {
    const checkout = path.join(tmp, "full");
    git(tmp, "clone", "-q", upstream, checkout);
    const r = verify(checkout);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("history is whole and git fetch origin");
  });

  it("refuses a shallow clone", () => {
    const checkout = path.join(tmp, "shallow");
    git(tmp, "clone", "-q", "--depth", "1", `file://${upstream}`, checkout);
    const r = verify(checkout);
    expect(r.status).toBe(1);
    expect(r.out).toContain("the checkout is shallow");
  });

  it("refuses a cut history with no shallow marker", () => {
    const checkout = path.join(tmp, "cut");
    git(tmp, "clone", "-q", "--depth", "1", `file://${upstream}`, checkout);
    fs.rmSync(path.join(checkout, ".git", "shallow"));
    expect(git(checkout, "rev-parse", "--is-shallow-repository")).toBe("false");
    const r = verify(checkout);
    expect(r.status).toBe(1);
    expect(r.out).toContain("git fsck --connectivity-only failed");
  });

  it("refuses a checkout whose origin does not answer", () => {
    const checkout = path.join(tmp, "gone");
    git(tmp, "clone", "-q", upstream, checkout);
    git(checkout, "remote", "set-url", "origin", path.join(tmp, "no-such-repo"));
    const r = verify(checkout);
    expect(r.status).toBe(1);
    expect(r.out).toContain(`git fetch origin (${path.join(tmp, "no-such-repo")}) failed as clawbox`);
  });
});

// An image was made without Claude Code, and its trial VMs had a Coding Agent
// that could not start: verify_tools stops the build before the cleanup.
describe("build-image.sh verify_tools", () => {
  const TOOLS = extractShellFunction("verify_tools");

  function verifyTools(has: { claude: boolean; claudeDs: boolean; cloudflared: boolean }) {
    const home = path.join(tmp, "home");
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    const cloudflared = path.join(tmp, "cloudflared");
    for (const [file, present] of [[path.join(home, ".local", "bin", "claude-ds"), has.claudeDs], [cloudflared, has.cloudflared]] as const) {
      if (present) fs.writeFileSync(file, "#!/bin/sh\n", { mode: 0o755 });
    }
    const script = [
      "set -euo pipefail",
      `CLAWBOX_HOME=${JSON.stringify(home)} CLAWBOX_USER=clawbox PROJECT_DIR=/home/clawbox/clawbox`,
      'say() { echo "[build-image] $*"; }',
      'die() { echo "[build-image] Error: $*" >&2; exit 1; }',
      // The login shell's answer for `command -v claude`.
      `runuser() { [ "$*" = "-l clawbox -c command -v claude" ] && ${has.claude ? "echo /home/clawbox/.local/bin/claude" : "return 1"}; }`,
      TOOLS.replaceAll("/usr/local/bin/cloudflared", cloudflared),
      "verify_tools",
      "echo REACHED-STEP-5",
    ].join(NL);
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8", env: { NODE_ENV: "test", PATH: process.env.PATH ?? "" } });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
  }

  it("lets a VM with all three through to the snapshot step", () => {
    const r = verifyTools({ claude: true, claudeDs: true, cloudflared: true });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("REACHED-STEP-5");
  });

  it.each([
    ["claude", { claude: false, claudeDs: true, cloudflared: true }, "claude (not found by clawbox's login shell)"],
    ["claude-ds", { claude: true, claudeDs: false, cloudflared: true }, "/.local/bin/claude-ds"],
    ["cloudflared", { claude: true, claudeDs: true, cloudflared: false }, "cloudflared"],
  ])("stops before the snapshot step when %s is missing, and says so", (_name, has, said) => {
    const r = verifyTools(has);
    expect(r.status).toBe(1);
    expect(r.out).not.toContain("REACHED-STEP-5");
    expect(r.out).toContain(said);
    expect(r.out).toContain("do not snapshot this VM");
  });

  it("runs before step 5 cleans the VM", () => {
    expect(SCRIPT.indexOf("\nverify_tools\n")).toBeGreaterThan(-1);
    expect(SCRIPT.indexOf("\nverify_tools\n")).toBeLessThan(SCRIPT.indexOf('say "5/5'));
  });
});

// TASK-3413: a boot systemd takes for the first one (/etc/machine-id missing or
// "uninitialized"; the image's empty one is not) enables every unit no preset
// disables. write_clone_preset runs against a fake systemctl that answers
// list-unit-files as systemd does: every unit file off in the image is kept
// off, and none that is on (the cloud VM's tunnel) is listed.
describe("build-image.sh write_clone_preset (TASK-3413)", () => {
  // UNIT FILE, STATE, VENDOR PRESET on a trial image.
  const UNIT_FILES = [
    ["clawbox-ap.service", "disabled", "enabled"],
    ["clawbox-browser.service", "disabled", "enabled"],
    ["clawbox-embed.service", "static", "-"],
    ["clawbox-setup.service", "enabled", "enabled"],
    ["clawbox-trial-firstboot.service", "enabled", "enabled"],
    ["clawbox-tunnel.service", "enabled", "enabled"],
    ["clawbox-wifi-failover.service", "disabled", "enabled"],
    ["emergency.service", "static", "-"],
    ["rsync.service", "disabled", "enabled"],
    ["serial-getty@.service", "disabled", "enabled"],
    ["ssh.service", "enabled", "enabled"],
    ["ssh.socket", "disabled", "enabled"],
    ["sshd.service", "alias", "-"],
    ["systemd-networkd.service", "enabled", "enabled"],
  ];
  // A header and a count unless --no-legend; the rows --state= names.
  const FAKE_SYSTEMCTL = String.raw`systemctl() {
  [ "$1" = list-unit-files ] || { echo "unexpected: systemctl $*" >&2; return 1; }
  local a state="" legend=1
  for a in "$@"; do case "$a" in --state=*) state="$a" ;; --no-legend) legend=0 ;; esac; done
  [ "$legend" = 0 ] || echo "UNIT FILE                              STATE           VENDOR PRESET"
  awk -v s="$state" 'BEGIN { sub("^--state=", "", s); s = "," s "," } s == ",," || index(s, "," $2 ",")' "$TABLE"
  [ "$legend" = 0 ] || printf '\n%s unit files listed.\n' "$(wc -l < "$TABLE")"
}`;

  function writePreset(systemctlWorks = true) {
    const table = path.join(tmp, "unit-files");
    fs.writeFileSync(table, UNIT_FILES.map(([unit, state, preset]) => `${unit.padEnd(39)}${state.padEnd(16)}${preset}${NL}`).join(""));
    const preset = path.join(tmp, "system-preset", "40-clawbox-trial-image.preset");
    const script = [
      "set -euo pipefail",
      `CLONE_PRESET=${JSON.stringify(preset)} TABLE=${JSON.stringify(table)}`,
      'say() { echo "[build-image] $*"; }',
      'die() { echo "[build-image] Error: $*" >&2; exit 1; }',
      systemctlWorks ? FAKE_SYSTEMCTL : 'systemctl() { echo "Failed to connect to bus" >&2; return 1; }',
      extractShellFunction("write_clone_preset"),
      "write_clone_preset",
      "echo REACHED-CLEANUP",
    ].join(NL);
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
    return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}`, preset };
  }

  it("keeps every unit file that is off in the image off on a clone, and lists none that is on", () => {
    const r = writePreset();
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("REACHED-CLEANUP");
    const text = readFileSync(r.preset, "utf-8");
    expect(text.split(NL)).toEqual([
      "disable clawbox-ap.service",
      "disable clawbox-browser.service",
      "disable clawbox-wifi-failover.service",
      "disable rsync.service",
      "disable serial-getty@.service",
      "disable ssh.socket",
      "",
    ]);
    expect(text).not.toContain("clawbox-tunnel.service");
    expect(fs.statSync(r.preset).mode & 0o777).toBe(0o644);
    expect(r.out).toContain("off in the image stay off on a clone");
  });

  it("stops before anything is cleaned when systemctl cannot list the unit files", () => {
    const r = writePreset(false);
    expect(r.status).toBe(1);
    expect(r.out).not.toContain("REACHED-CLEANUP");
    expect(r.out).toContain("do not snapshot this VM");
    expect(fs.existsSync(r.preset)).toBe(false);
  });

  it("runs first in step 5, before the machine id is emptied, from a file read ahead of 90-systemd.preset", () => {
    const call = SCRIPT.indexOf("\nwrite_clone_preset\n");
    expect(call).toBeGreaterThan(SCRIPT.indexOf('say "5/5'));
    expect(call).toBeLessThan(SCRIPT.indexOf("clone-firstboot.sh\" --wipe"));
    expect(call).toBeLessThan(SCRIPT.indexOf(": > /etc/machine-id"));
    const name = /^CLONE_PRESET=\/etc\/systemd\/system-preset\/(\S+\.preset)$/m.exec(SCRIPT)?.[1] ?? "";
    expect(name).not.toBe("");
    expect(name < "90-systemd.preset").toBe(true);
  });
});
