import { spawn, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Real bash processes: both ceilings (test-timeout-hygiene.test.ts).
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * install.sh `step_security_updates` — the security scan's auto fix
 * (TASK-3301), run for real in bash against stub apt/dpkg tools: only
 * packages from a `-security` pocket are installed, held and excluded ones
 * (NVIDIA/L4T, kernel, boot loaders) never are, a busy apt is skipped without
 * a single apt call, and a plan that would change anything else installs
 * nothing.
 */

const INSTALL_SH = fs.readFileSync(path.join(__dirname, "../../../install.sh"), "utf-8");

function sliceOf(source: string, start: string, end: string): string {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a);
  if (a < 0 || b < 0) throw new Error(`markers not found: ${start} … ${end}`);
  return source.slice(a, b);
}

const STEP = sliceOf(INSTALL_SH, "# ── Security updates: the ClawKeep security scan's auto fix", "is_safe_git_ref() {");

const UPGRADABLE = [
  "Listing... Done",
  "openssl/jammy-updates,jammy-security 3.0.2-0ubuntu1.19 arm64 [upgradable from: 3.0.2-0ubuntu1.18]",
  "libssl3/jammy-security 3.0.2-0ubuntu1.19 arm64 [upgradable from: 3.0.2-0ubuntu1.18]",
  "curl/jammy-updates 7.81.0-1ubuntu1.20 arm64 [upgradable from: 7.81.0-1ubuntu1.18]",
  "nvidia-l4t-core/jammy-security 36.4.4-1 arm64 [upgradable from: 36.4.3-1]",
  "linux-image-5.15.0-1-generic/jammy-security 5.15.0-2 arm64 [upgradable from: 5.15.0-1]",
  "grub-efi-arm64/jammy-security 2.06-3 arm64 [upgradable from: 2.06-2]",
  "libheld/jammy-security 2.0 arm64 [upgradable from: 1.0]",
].join("\n");

let dir: string;
let bin: string;
let log: string;
let record: string;
let lock: string;

function stub(name: string, body: string) {
  fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-security-step-"));
  bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(dir, "versions"));
  log = path.join(dir, "calls.log");
  record = path.join(dir, "run", "security-fixes.json");
  lock = path.join(dir, "run", "security-updates.lock");
  for (const [pkg, v] of Object.entries({ openssl: "3.0.2-0ubuntu1.18", libssl3: "3.0.2-0ubuntu1.18" })) {
    fs.writeFileSync(path.join(dir, "versions", pkg), v);
  }
  fs.writeFileSync(path.join(dir, "upgradable.txt"), UPGRADABLE);
  fs.writeFileSync(path.join(dir, "dpkg-status"), "Package: openssl\nStatus: install ok installed\n");
  stub("fuser", `[ -e "${dir}/busy" ] && exit 0; exit 1`);
  // Between the "is a policy there" check and the write: a file appearing there.
  stub("flock", `[ -f "${dir}/appears" ] && [ "$1" = -n ] && [ "$2" = 9 ] && cat "${dir}/appears" > "${dir}/policy-rc.d"; exec /usr/bin/flock "$@"`);
  stub("apt", `cat "${dir}/upgradable.txt"`);
  stub("apt-mark", `[ "$1" = showhold ] && echo libheld; exit 0`);
  stub("dpkg-query", `f="${dir}/versions/\${@: -1}"; [ -f "$f" ] && cat "$f"; exit 0`);
  stub("apt-get", [
    `case " $* " in`,
    `  *" update "*) exit 0 ;;`,
    // The simulation: every package asked for, plus whatever the test planted.
    `  *" -s "*) for p in "$@"; do case "$p" in -*|install|Debug::*) ;; *) echo "Inst \${p%%=*} [1] (2 Ubuntu:22.04/jammy-security [arm64])" ;; esac; done; [ -f "${dir}/extra" ] && cat "${dir}/extra"; [ -f "${dir}/frontend-ran" ] && echo "Package: other" >> "${dir}/dpkg-status"; exit 0 ;;`,
    // apt's DPkg::Pre-Invoke hooks run before dpkg; one that fails installs nothing.
    `  *" install "*) [ -f "${dir}/frontend-late" ] && echo "Package: late" >> "${dir}/dpkg-status"; [ -f "${dir}/frontend-upgraded" ] && { echo "Package: late" >> "${dir}/dpkg-status"; echo "3.0.2-0ubuntu1.19" > "${dir}/versions/openssl"; }; for a in "$@"; do case "$a" in DPkg::Pre-Invoke::=*) sh -c "\${a#DPkg::Pre-Invoke::=}" || exit 100 ;; esac; done; [ -x "${dir}/policy-rc.d" ] && cp "${dir}/policy-rc.d" "${dir}/policy-copy"; [ -x "${dir}/policy-rc.d" ] && { sh "${dir}/policy-rc.d" ssh restart; [ $? -eq 101 ]; } && echo held > "${dir}/policy-seen"; for p in "$@"; do p="\${p%%=*}"; [ -f "${dir}/versions/$p" ] && echo "3.0.2-0ubuntu1.19" > "${dir}/versions/$p"; done; exit 0 ;;`,
    `esac`,
  ].join("\n"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function runStep(env: Record<string, string> = {}): { status: number; out: string } {
  // The lock's descriptor never outlives the step, whichever way it returned.
  const script = `set -euo pipefail\n${STEP}\nstep_security_updates\nif { : >&9; } 2>/dev/null; then echo "fd 9 left open" >&2; exit 9; fi\n`;
  const r = spawnSync("bash", ["-c", script], {
    encoding: "utf-8",
    env: { PATH: `${bin}:/usr/bin:/bin`, NODE_ENV: process.env.NODE_ENV, CLAWBOX_SECURITY_FIXES_RECORD: record, CLAWBOX_POLICY_RC_D: path.join(dir, "policy-rc.d"), CLAWBOX_DPKG_STATUS: path.join(dir, "dpkg-status"), CLAWBOX_SECURITY_FIX_LOCK: lock, ...env },
  });
  return { status: r.status ?? -1, out: `${r.stdout}${r.stderr}` };
}

const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, "utf-8") : "");
const readRecord = () => JSON.parse(fs.readFileSync(record, "utf-8"));

describe("step_security_updates", () => {
  it("installs only the security pocket's packages, skipping held and excluded ones, and records old → new", () => {
    const r = runStep();
    expect(r.status, r.out).toBe(0);
    const installs = calls().split("\n").filter((l) => l.startsWith("apt-get ") && / install /.test(l) && !/ -s /.test(l));
    expect(installs).toHaveLength(1);
    // The exact versions the simulation planned, and nothing removed.
    expect(installs[0]).toMatch(/ --no-remove openssl=3\.0\.2-0ubuntu1\.19 libssl3=3\.0\.2-0ubuntu1\.19$/);
    for (const never of ["curl", "nvidia-l4t-core", "linux-image", "grub-efi-arm64", "libheld"]) expect(installs[0]).not.toContain(never);
    // Non-interactive, keeping existing config files, never waiting on a lock.
    expect(installs[0]).toContain("-o DPkg::Lock::Timeout=0");
    expect(installs[0]).toContain("--force-confold");
    const rec = readRecord();
    expect(rec.status).toBe("applied");
    expect(rec.fixes).toEqual([
      { package: "openssl", from: "3.0.2-0ubuntu1.18", to: "3.0.2-0ubuntu1.19" },
      { package: "libssl3", from: "3.0.2-0ubuntu1.18", to: "3.0.2-0ubuntu1.19" },
    ]);
    expect(rec.skipped).toEqual([
      { package: "nvidia-l4t-core", reason: "excluded" },
      { package: "linux-image-5.15.0-1-generic", reason: "excluded" },
      { package: "grub-efi-arm64", reason: "excluded" },
      { package: "libheld", reason: "held" },
    ]);
    expect(typeof rec.atMs).toBe("number");
    // No service restarted while apt ran, and the policy is gone afterwards.
    expect(fs.existsSync(path.join(dir, "policy-seen"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "policy-rc.d"))).toBe(false);
  });

  const liveInstalls = () => calls().split("\n").filter((l) => l.startsWith("apt-get ") && / install /.test(l) && !/ -s /.test(l));

  it("installs nothing beside a policy-rc.d it did not write, and leaves that one alone", () => {
    fs.writeFileSync(path.join(dir, "policy-rc.d"), "#!/bin/sh\nexit 101\n", { mode: 0o755 });
    expect(runStep().status).toBe(0);
    expect(liveInstalls()).toEqual([]);
    const rec = readRecord();
    expect(rec).toMatchObject({ status: "failed", fixes: [] });
    expect(rec.failures.join(" ")).toContain("policy-rc.d ClawBox did not write");
    expect(fs.readFileSync(path.join(dir, "policy-rc.d"), "utf-8")).toBe("#!/bin/sh\nexit 101\n");
  });

  it("removes its own policy-rc.d that a hard stop left behind, never another one", () => {
    const policy = path.join(dir, "policy-rc.d");
    const ours = `#!/bin/sh\n# ClawBox security_updates step: holds service starts back only while the step runs\n[ -e '${lock}' ] || exit 0\nflock -n -E 101 '${lock}' true 2>/dev/null\n[ $? -ne 101 ] || exit 101\nexit 0\n`;
    fs.writeFileSync(policy, ours, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "upgradable.txt"), "Listing... Done\n");
    expect(runStep().status).toBe(0);
    expect(fs.existsSync(policy)).toBe(false);
    fs.writeFileSync(policy, `${ours}# local addition\n`, { mode: 0o755 });
    expect(runStep().status).toBe(0);
    expect(fs.readFileSync(policy, "utf-8")).toBe(`${ours}# local addition\n`);
  });

  it("runs no apt install when the policy-rc.d cannot be put in place", () => {
    // A regular file where the policy's folder should be: the write fails for
    // any UID, root included.
    const notADir = path.join(dir, "not-a-dir");
    fs.writeFileSync(notADir, "");
    const r = runStep({ CLAWBOX_POLICY_RC_D: path.join(notADir, "policy-rc.d") });
    expect(r.status, r.out).toBe(0);
    expect(calls().split("\n").some((l) => l.startsWith("apt-get ") && / install /.test(l) && !/ -s /.test(l))).toBe(false);
    const rec = readRecord();
    expect(rec.status).toBe("failed");
    expect(rec.failures.join(" ")).toContain("policy");
  });

  it("runs no apt install beside a service-specific policy-rc.d that denies other names but allows ssh", () => {
    const policy = '#!/bin/sh\ncase "$1" in ssh|ssh.service) exit 0 ;; esac\nexit 101\n';
    fs.writeFileSync(path.join(dir, "policy-rc.d"), policy, { mode: 0o755 });
    expect(runStep().status).toBe(0);
    expect(liveInstalls()).toEqual([]);
    const rec = readRecord();
    expect(rec).toMatchObject({ status: "failed", fixes: [] });
    expect(rec.failures.join(" ")).toContain("policy-rc.d ClawBox did not write");
    expect(fs.readFileSync(path.join(dir, "policy-rc.d"), "utf-8")).toBe(policy);
    expect(fs.statSync(path.join(dir, "policy-rc.d")).mode & 0o777).toBe(0o755);
  });

  it("installs nothing when another package manager changed dpkg's state after the simulation", () => {
    // Another frontend ran, and let go of the lock, between plan and install.
    fs.writeFileSync(path.join(dir, "frontend-ran"), "");
    expect(runStep().status).toBe(0);
    expect(liveInstalls()).toEqual([]);
    const rec = readRecord();
    expect(rec).toMatchObject({ status: "failed", fixes: [] });
    expect(rec.failures.join(" ")).toContain("installed packages changed");
    // Its own policy-rc.d is gone again.
    expect(fs.existsSync(path.join(dir, "policy-rc.d"))).toBe(false);
  });

  it("installs nothing when dpkg's state changed after its last check, refused by apt's own hook under the lock", () => {
    // Another frontend ran in the window between the step's comparison and
    // apt taking dpkg's lock.
    fs.writeFileSync(path.join(dir, "frontend-late"), "");
    expect(runStep().status).toBe(0);
    expect(fs.readFileSync(path.join(dir, "versions", "openssl"), "utf-8")).toBe("3.0.2-0ubuntu1.18");
    const rec = readRecord();
    expect(rec).toMatchObject({ status: "failed", fixes: [] });
    expect(rec.failures.join(" ")).toContain("installed packages changed");
    expect(rec.failures.join(" ")).not.toContain("apt-get did not install");
    expect(fs.existsSync(path.join(dir, "policy-rc.d"))).toBe(false);
  });

  it("leaves a policy-rc.d that holds nothing back once the step that wrote it is gone", () => {
    // A power cut or SIGKILL leaves the file: with no step running it must
    // allow every service start, without waiting for another run.
    expect(runStep().status).toBe(0);
    expect(fs.existsSync(path.join(dir, "policy-seen"))).toBe(true);
    const leftover = path.join(dir, "policy-copy");
    const r = spawnSync("sh", [leftover, "ssh", "restart"], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv });
    expect(r.status).toBe(0);
    // With no lock file (a reboot emptied /run) it allows and creates none, so
    // no lock file other accounts could open is ever made by the policy.
    fs.rmSync(lock);
    expect(spawnSync("sh", [leftover, "ssh", "restart"], { encoding: "utf-8", env: { PATH: "/usr/bin:/bin" } as unknown as NodeJS.ProcessEnv }).status).toBe(0);
    expect(fs.existsSync(lock)).toBe(false);
  });

  it("does not overwrite a policy-rc.d that appears after its check, and counts it as foreign", () => {
    fs.writeFileSync(path.join(dir, "appears"), "#!/bin/sh\nexit 0\n");
    expect(runStep().status).toBe(0);
    expect(liveInstalls()).toEqual([]);
    expect(fs.readFileSync(path.join(dir, "policy-rc.d"), "utf-8")).toBe("#!/bin/sh\nexit 0\n");
    expect(readRecord().failures.join(" ")).toContain("policy-rc.d ClawBox did not write");
  });

  it("skips a busy apt or dpkg without calling apt at all", () => {
    fs.writeFileSync(path.join(dir, "busy"), "");
    const r = runStep();
    expect(r.status, r.out).toBe(0);
    expect(calls()).not.toMatch(/^apt/m);
    expect(readRecord()).toMatchObject({ status: "busy", fixes: [] });
  });

  it("installs nothing when the plan would change more than those packages", () => {
    fs.writeFileSync(path.join(dir, "extra"), "Inst libnew (1.0 Ubuntu:22.04/jammy-updates [arm64])\nRemv oldthing [2.0]\n");
    const r = runStep();
    expect(r.status, r.out).toBe(0);
    expect(calls().split("\n").some((l) => l.startsWith("apt-get ") && / install /.test(l) && !/ -s /.test(l))).toBe(false);
    const rec = readRecord();
    expect(rec.status).toBe("failed");
    expect(rec.fixes).toEqual([]);
    expect(rec.failures[0]).toContain("libnew");
  });

  it("removes nothing and installs nothing while another run holds the lock, and takes the leftover once it is let go", async () => {
    // A live run has written its policy and holds the lock; apt has not taken
    // its own locks yet, so only the step's lock tells it is live.
    const policy = path.join(dir, "policy-rc.d");
    const ours = `#!/bin/sh\n# ClawBox security_updates step: holds service starts back only while the step runs\n[ -e '${lock}' ] || exit 0\nflock -n -E 101 '${lock}' true 2>/dev/null\n[ $? -ne 101 ] || exit 101\nexit 0\n`;
    fs.writeFileSync(policy, ours, { mode: 0o755 });
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    // Its own process group: the lock is let go only once every holder of the descriptor is gone.
    const holder = spawn("/usr/bin/flock", [lock, "-c", "echo held; exec sleep 60"], { stdio: ["ignore", "pipe", "ignore"], detached: true });
    try {
      await new Promise<void>((resolve) => holder.stdout!.once("data", () => resolve()));
      const r = runStep();
      expect(r.status, r.out).toBe(0);
      expect(fs.readFileSync(policy, "utf-8")).toBe(ours);
      expect(liveInstalls()).toEqual([]);
      expect(calls()).not.toMatch(/^apt/m);
      expect(readRecord()).toMatchObject({ status: "busy", fixes: [] });
    } finally {
      const exited = new Promise((resolve) => holder.once("exit", resolve));
      process.kill(-holder.pid!, "SIGKILL");
      await exited;
    }
    // The holder is gone (a hard stop lets go of the lock with it): the policy
    // is a leftover now, removed, and the updates go in.
    const r = runStep();
    expect(r.status, r.out).toBe(0);
    expect(fs.existsSync(policy)).toBe(false);
    expect(readRecord()).toMatchObject({ status: "applied" });
    expect(liveInstalls()).toHaveLength(1);
  });

  it("creates its lock root-only (0600), and makes an existing one so before taking it", () => {
    expect(runStep().status).toBe(0);
    expect(fs.statSync(lock).mode & 0o777).toBe(0o600);
    fs.chmodSync(lock, 0o666);
    expect(runStep().status).toBe(0);
    expect(fs.statSync(lock).mode & 0o777).toBe(0o600);
    // The record stays readable by the web server.
    expect(fs.statSync(record).mode & 0o777).toBe(0o644);
  });

  it("credits nothing after a refusal before apt ran, even a candidate another package manager upgraded meanwhile", () => {
    fs.writeFileSync(path.join(dir, "frontend-upgraded"), "");
    expect(runStep().status).toBe(0);
    // Moved by the other package manager, not by this step.
    expect(fs.readFileSync(path.join(dir, "versions", "openssl"), "utf-8").trim()).toBe("3.0.2-0ubuntu1.19");
    const rec = readRecord();
    expect(rec).toMatchObject({ status: "failed", fixes: [] });
    expect(rec.failures.join(" ")).toContain("installed packages changed");
  });

  it("names the systemd invocation that wrote the record, and nothing else there", () => {
    expect(runStep({ INVOCATION_ID: "0123456789abcdef0123456789abcdef" }).status).toBe(0);
    expect(readRecord().invocation).toBe("0123456789abcdef0123456789abcdef");
    expect(runStep({ INVOCATION_ID: "not-an-id\"" }).status).toBe(0);
    expect(readRecord().invocation).toBe("");
  });

  it("says there was nothing to do when no security update is pending", () => {
    fs.writeFileSync(path.join(dir, "upgradable.txt"), "Listing... Done\ncurl/jammy-updates 2 arm64 [upgradable from: 1]\n");
    const r = runStep();
    expect(r.status, r.out).toBe(0);
    expect(readRecord()).toMatchObject({ status: "nothing", fixes: [], skipped: [] });
  });
});
