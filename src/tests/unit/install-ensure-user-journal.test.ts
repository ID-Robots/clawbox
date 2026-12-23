/**
 * @vitest-environment node
 *
 * TASK-3179: on a cloud VM the clawbox account (build-image.sh's plain
 * useradd) was in no journal-reading group, so the web server read only its
 * own lines of a root step's journal, and the root-written reason an update
 * failed ("fatal: pack has 2 unresolved deltas") never reached the owner.
 * step_ensure_user puts the account in systemd-journal on a cloud VM, also
 * when it exists already; every other box is left as it was.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// Starts a real bash: see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const INSTALL_SH = readFileSync(path.join(process.cwd(), "install.sh"), "utf-8");
const NL = String.fromCharCode(10);

function extractShellFunction(name: string): string {
  const start = INSTALL_SH.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf(`${NL}}`, start);
  return INSTALL_SH.slice(start, end + 2);
}

const STEP = extractShellFunction("step_ensure_user");

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ensure-user-"));
  fs.mkdirSync(path.join(dir, "bin"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function stub(name: string, body: string) {
  const file = path.join(dir, "bin", name);
  fs.writeFileSync(file, `#!/bin/bash${NL}echo "${name} $*" >> "${dir}/calls"${NL}${body}${NL}`);
  fs.chmodSync(file, 0o755);
}

function run({ cloudVm, userExists, journalGroup }: { cloudVm: boolean; userExists: boolean; journalGroup: boolean }): string[] {
  stub("id", userExists ? "echo 1001" : "exit 1");
  stub("getent", `[ "$2" = systemd-journal ] && exit ${journalGroup ? 0 : 2}; exit 2`);
  stub("usermod", "exit 0");
  stub("useradd", "exit 0");
  stub("loginctl", "exit 0");
  const script = [
    "set -e",
    `CLAWBOX_USER=clawbox CLAWBOX_CLOUD_VM=${cloudVm ? 1 : 0}`,
    'is_cloud_vm() { [ "$CLAWBOX_CLOUD_VM" = "1" ]; }',
    STEP,
    "step_ensure_user",
  ].join(NL);
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf-8",
    env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}` } as unknown as NodeJS.ProcessEnv,
  });
  expect(r.status, r.stderr).toBe(0);
  const calls = path.join(dir, "calls");
  return fs.existsSync(calls) ? readFileSync(calls, "utf-8").trim().split(NL) : [];
}

describe("step_ensure_user and the journal (TASK-3179)", () => {
  it("adds an existing account to systemd-journal on a cloud VM", () => {
    expect(run({ cloudVm: true, userExists: true, journalGroup: true })).toContain("usermod -aG systemd-journal clawbox");
  });

  it("adds a new account to systemd-journal on a cloud VM too", () => {
    const calls = run({ cloudVm: true, userExists: false, journalGroup: true });
    expect(calls).toContain("useradd -m -s /bin/bash clawbox");
    expect(calls).toContain("usermod -aG systemd-journal clawbox");
  });

  it("leaves a box that is not a cloud VM as it was", () => {
    expect(run({ cloudVm: false, userExists: true, journalGroup: true }).filter((c) => c.startsWith("usermod"))).toEqual([]);
  });

  it("enables lingering on a cloud VM, so a coding run has a user manager to outlive the web server", () => {
    expect(run({ cloudVm: true, userExists: true, journalGroup: true })).toContain("loginctl enable-linger clawbox");
  });

  it("leaves lingering alone on a box that is not a cloud VM", () => {
    expect(run({ cloudVm: false, userExists: true, journalGroup: true }).filter((c) => c.startsWith("loginctl"))).toEqual([]);
  });

  it("does nothing where the system has no systemd-journal group", () => {
    expect(run({ cloudVm: true, userExists: true, journalGroup: false }).filter((c) => c.startsWith("usermod"))).toEqual([]);
  });
});
