/**
 * @vitest-environment node
 *
 * TASK-3179: a trial updates in place, and its trial units live outside the
 * checkout (scripts/trial/build-image.sh installs them once). step_post_update
 * runs step_trial_units, which installs them again from the new code — only on
 * a trial image (/etc/clawbox/trial-image) — so an update keeps the trial.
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

const STEP = extractShellFunction("step_trial_units");
const INSTALL_ROOT_FILE = extractShellFunction("install_root_file");
const TRIAL_FILES = [
  "clone-firstboot.sh", "pool-agent.mjs", "clawbox-trial-firstboot.service",
  "clawbox-trial-pool.service", "clawbox-trial-pool.path", "clawbox-trial-clawai.conf",
];

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "trial-units-"));
  fs.mkdirSync(path.join(dir, "bin"));
  for (const name of ["install", "systemctl", "mv", "rm"]) {
    // FAIL_ON: an install whose arguments contain it fails, as a full disk would.
    const fail = name === "install" ? `if [ -n "$FAIL_ON" ] && [[ "$*" == *"$FAIL_ON"* ]]; then exit 1; fi${NL}` : "";
    fs.writeFileSync(path.join(dir, "bin", name), `#!/bin/bash${NL}echo "${name} $*" >> "${dir}/calls"${NL}${fail}`);
    fs.chmodSync(path.join(dir, "bin", name), 0o755);
  }
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function run({ trialImage, srcHasTrial, failOn = "" }: { trialImage: boolean; srcHasTrial: boolean; failOn?: string }): { status: number; calls: string[] } {
  const src = path.join(dir, "src");
  fs.mkdirSync(path.join(src, "scripts", "trial"), { recursive: true });
  if (srcHasTrial) for (const f of TRIAL_FILES) fs.writeFileSync(path.join(src, "scripts", "trial", f), "x");
  const marker = path.join(dir, "trial-image");
  if (trialImage) fs.writeFileSync(marker, "TRIAL_IMAGE_BRANCH=feat\n");
  const script = [
    `SRC_DIR=${JSON.stringify(src)}`,
    `export FAIL_ON=${JSON.stringify(failOn)}`,
    INSTALL_ROOT_FILE,
    STEP.split("/etc/clawbox/trial-image").join(marker),
    "step_trial_units",
  ].join(NL);
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf-8",
    env: { PATH: `${path.join(dir, "bin")}:${process.env.PATH}` } as unknown as NodeJS.ProcessEnv,
  });
  const file = path.join(dir, "calls");
  return { status: r.status ?? -1, calls: fs.existsSync(file) ? readFileSync(file, "utf-8").trim().split(NL) : [] };
}

describe("step_trial_units (TASK-3179)", () => {
  it("installs the trial units from the new code on a trial image, as build-image.sh does", () => {
    const { status, calls } = run({ trialImage: true, srcHasTrial: true });
    expect(status).toBe(0);
    const t = path.join(dir, "src", "scripts", "trial");
    // Each through install_root_file: a staged copy renamed into place.
    const staged = (mode: string, from: string, to: string) => [`install -o root -g root -m ${mode} ${t}/${from} ${to}.new`, `mv -f ${to}.new ${to}`];
    expect(calls).toEqual([
      "install -d -m 0755 /usr/local/libexec/clawbox/trial",
      ...staged("0755", "clone-firstboot.sh", "/usr/local/libexec/clawbox/trial/clone-firstboot.sh"),
      ...staged("0644", "pool-agent.mjs", "/usr/local/libexec/clawbox/trial/pool-agent.mjs"),
      ...staged("0644", "clawbox-trial-firstboot.service", "/etc/systemd/system/clawbox-trial-firstboot.service"),
      ...staged("0644", "clawbox-trial-pool.service", "/etc/systemd/system/clawbox-trial-pool.service"),
      ...staged("0644", "clawbox-trial-pool.path", "/etc/systemd/system/clawbox-trial-pool.path"),
      "install -d -m 0755 /etc/systemd/system/clawbox-setup.service.d",
      ...staged("0644", "clawbox-trial-clawai.conf", "/etc/systemd/system/clawbox-setup.service.d/clawbox-trial-clawai.conf"),
      "install -d -m 0755 /etc/systemd/system/clawbox-gateway.service.d",
      ...staged("0644", "clawbox-trial-clawai.conf", "/etc/systemd/system/clawbox-gateway.service.d/clawbox-trial-clawai.conf"),
      "systemctl daemon-reload",
      "systemctl enable clawbox-trial-firstboot.service clawbox-trial-pool.path",
    ]);
  });

  it("leaves the working pool agent in place when its new copy cannot be written", () => {
    const { status, calls } = run({ trialImage: true, srcHasTrial: true, failOn: "pool-agent.mjs" });
    expect(status).toBe(1);
    const agent = "/usr/local/libexec/clawbox/trial/pool-agent.mjs";
    // Only the staged copy was written (and cleared); the target was never replaced or removed.
    expect(calls.filter((c) => c.includes(agent))).toEqual([
      `install -o root -g root -m 0644 ${path.join(dir, "src", "scripts", "trial")}/pool-agent.mjs ${agent}.new`,
      `rm -f ${agent}.new`,
    ]);
    expect(calls).not.toContain("systemctl daemon-reload");
  });

  it("does nothing on a box that is not a trial image", () => {
    expect(run({ trialImage: false, srcHasTrial: true })).toEqual({ status: 0, calls: [] });
  });

  it("fails, touching nothing, when the new code has no trial units", () => {
    expect(run({ trialImage: true, srcHasTrial: false })).toEqual({ status: 1, calls: [] });
  });

  it("keeps the refresh in step_post_update, after the unit files", () => {
    const post = extractShellFunction("step_post_update");
    expect(post).toMatch(/optional_step systemd_services step_systemd_services\n\s*optional_step trial_units step_trial_units\n/);
  });
});
