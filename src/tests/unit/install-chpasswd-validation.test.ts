import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { accountOnlyHome, CAN_LOCK_HOME, unlockTree } from "../helpers/account-only-home";

/**
 * TASK-445 audit, GAP 2b — the root side of the password change validates what
 * it consumes.
 *
 * `step_chpasswd` reads `$PROJECT_DIR/data/.chpasswd-input` and pipes it into
 * `/usr/sbin/chpasswd` as root. `$PROJECT_DIR/data` is clawbox-writable — the
 * web server, the in-UI terminal and the agent's shell all run as clawbox — so
 * the record is attacker-choosable. Every guard on it lived on the
 * UNPRIVILEGED side (src/lib/chpasswd.ts), which is no guard at all: dropping
 *
 *     printf 'root:<new>\n' > /home/clawbox/clawbox/data/.chpasswd-input
 *
 * and starting the granted unit set ROOT's password.
 *
 * These tests run the real `step_chpasswd` out of install.sh with
 * /usr/sbin/chpasswd redirected to a recorder, and assert what actually reaches
 * it.
 */

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const INSTALL_SH = fs.readFileSync(path.join(REPO, "install.sh"), "utf-8");

const CAN_RUN =
  process.platform !== "win32"
  && spawnSync("bash", ["-c", "true"], { stdio: "ignore" }).status === 0;
const d = CAN_RUN ? describe : describe.skip;

function shellFunction(name: string): string {
  const start = INSTALL_SH.indexOf(`${name}() {`);
  if (start < 0) throw new Error(`${name} not found in install.sh`);
  const end = INSTALL_SH.indexOf("\n}", start);
  if (end < 0) throw new Error(`${name} has no closing brace`);
  return INSTALL_SH.slice(start, end + 2);
}

/**
 * systemd runs a system unit as root unless User= names somebody else; `root`,
 * `0` and an empty value all name root (the last assignment wins), and
 * DynamicUser=yes is a transient user. Same rule as root-steps.test.ts.
 */
function unitRunsAsRoot(unit: string): boolean {
  if (/^DynamicUser=yes$/m.test(unit)) return false;
  const users = [...unit.matchAll(/^User=(.*)$/gm)].map((m) => m[1].trim());
  const user = users.at(-1) ?? "";
  return user === "" || user === "root" || user === "0";
}

let tmp: string;
let project: string;
let inputFile: string;
let seen: string;

/** Run the real step_chpasswd against the temp tree. */
function runStep() {
  const body = shellFunction("step_chpasswd")
    .replace("/usr/sbin/chpasswd", `${tmp}/fake-chpasswd`);
  const script = [
    "set -uo pipefail",
    `PROJECT_DIR="${project}"`,
    `CLAWBOX_ETC="${tmp}/etc"`,
    `ROOT_LIBEXEC_DIR="${tmp}/libexec"`,
    'CLAWBOX_USER="clawbox"',
    // The service account removes the input file: here, this suite's user.
    'as_clawbox() { "$@"; }',
    body,
    "step_chpasswd",
  ].join("\n");
  return spawnSync("bash", ["-c", script], { encoding: "utf-8" });
}

const fedToChpasswd = () => (fs.existsSync(seen) ? fs.readFileSync(seen, "utf-8") : "");

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-chpasswd-"));
  project = path.join(tmp, "project");
  inputFile = path.join(project, "data", ".chpasswd-input");
  seen = path.join(tmp, "seen");
  fs.mkdirSync(path.join(project, "data"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "fake-chpasswd"), `#!/usr/bin/env bash\ncat > "${seen}"\n`, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

d("install.sh::step_chpasswd", () => {
  it("changes the clawbox user's password", () => {
    fs.writeFileSync(inputFile, "clawbox:hunter2\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status).toBe(0);
    expect(fedToChpasswd()).toBe("clawbox:hunter2\n");
    expect(fs.existsSync(inputFile), "the plaintext record must be scrubbed").toBe(false);
  });

  it("keeps a password containing colons intact — chpasswd splits on the first one", () => {
    fs.writeFileSync(inputFile, "clawbox:a:b:c\n", { mode: 0o600 });
    expect(runStep().status).toBe(0);
    expect(fedToChpasswd()).toBe("clawbox:a:b:c\n");
  });

  it("REFUSES a record naming root", () => {
    // The escalation, in one line.
    fs.writeFileSync(inputFile, "root:pwned\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status).toBe(64);
    expect(r.stderr).toMatch(/only clawbox may be changed here/);
    expect(fedToChpasswd()).toBe("");
  });

  it("REFUSES a record naming any other account", () => {
    for (const user of ["nvidia", "ubuntu", "sshd", ""]) {
      fs.writeFileSync(inputFile, `${user}:pwned\n`, { mode: 0o600 });
      const r = runStep();
      expect(r.status, `${user} was accepted`).toBe(64);
      expect(fedToChpasswd()).toBe("");
    }
  });

  it("REFUSES a second record smuggled in after a valid one", () => {
    fs.writeFileSync(inputFile, "clawbox:fine\nroot:pwned\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status).toBe(64);
    expect(r.stderr).toMatch(/exactly one record/);
    expect(fedToChpasswd()).toBe("");
  });

  it("REFUSES a carriage return", () => {
    fs.writeFileSync(inputFile, "clawbox:pw\r\n", { mode: 0o600 });
    expect(runStep().status).toBe(64);
    expect(fedToChpasswd()).toBe("");
  });

  it("REFUSES a record with no password", () => {
    for (const record of ["clawbox\n", "clawbox:\n"]) {
      fs.writeFileSync(inputFile, record, { mode: 0o600 });
      const r = runStep();
      expect(r.status, `${JSON.stringify(record)} was accepted`).toBe(64);
      expect(r.stderr).toMatch(/no password/);
    }
  });

  it("REFUSES a symlinked input file", () => {
    fs.symlinkSync("/etc/shadow", inputFile);
    const r = runStep();
    expect(r.status).toBe(64);
    expect(r.stderr).toMatch(/symlink/);
    expect(fedToChpasswd()).toBe("");
  });

  it("scrubs the rejected record instead of leaving it for the next run", () => {
    fs.writeFileSync(inputFile, "root:pwned\n", { mode: 0o600 });
    runStep();
    expect(fs.existsSync(inputFile)).toBe(false);
  });

  it("still says so when there is nothing to do", () => {
    const r = runStep();
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/not found/);
  });

  it("does no git or network work — the acceptance criterion, asserted on the source", () => {
    const body = shellFunction("step_chpasswd");
    expect(body).not.toMatch(/\bgit\b|curl|wget|fetch/);
  });
});

/**
 * The step-input files sit in data/, the service account's, so the account
 * removes them; root only reads the one record. Run against a checkout only
 * `as_clawbox` can write to (src/tests/helpers/account-only-home.ts), under
 * `set -euo pipefail` as a dispatched step: a root `rm` there fails with
 * EACCES, and a root command on a checkout path is logged.
 */
(CAN_RUN && CAN_LOCK_HOME ? describe : describe.skip)("the step-input files are removed as the service account", () => {
  const userInput = () => path.join(project, "data", ".user-add-input");

  function runLocked(call: string, prelude = "") {
    const aux = path.join(tmp, "aux");
    fs.mkdirSync(aux, { recursive: true });
    const account = accountOnlyHome(project, aux);
    const script = [
      "set -euo pipefail",
      `PROJECT_DIR=${JSON.stringify(project)}`,
      'CLAWBOX_USER="clawbox"',
      account.shell,
      prelude,
      shellFunction("step_chpasswd").replace("/usr/sbin/chpasswd", `${tmp}/fake-chpasswd`),
      shellFunction("read_user_step_input"),
      "__ao_lock",
      call,
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
    unlockTree(project);
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, rootInHome: account.rootInHome(), asClawbox: account.asClawbox() };
  }
  const failRm = 'eval "$(declare -f as_clawbox | sed \'1s/^as_clawbox /__real_as_clawbox /\')"\n'
    + 'as_clawbox() { [ "$1" = rm ] && return 1; __real_as_clawbox "$@"; }';

  it("step_chpasswd reads the record once as root, then the account removes the file", () => {
    fs.writeFileSync(inputFile, "clawbox:hunter2\n", { mode: 0o600 });
    const r = runLocked("step_chpasswd");
    expect(r.status, r.stderr).toBe(0);
    expect(fedToChpasswd()).toBe("clawbox:hunter2\n");
    expect(fs.existsSync(inputFile)).toBe(false);
    expect(r.asClawbox).toEqual([`rm -f -- ${inputFile}`]);
    // Root's one read of the record; nothing that changes the checkout.
    expect(r.rootInHome).toEqual([`cat ${inputFile}`]);
  });

  // TASK-1572: a sticker-password request that outlived its step would turn
  // the wizard's next password into the sticker one, so it fails closed too.
  it("step_chpasswd changes no password while a device request it could not remove stays on disk", () => {
    const request = path.join(project, "data", ".chpasswd-device");
    fs.writeFileSync(request, "device\n", { mode: 0o600 });
    const r = runLocked("step_chpasswd", failRm);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe(`Error: could not remove ${request}; the password was not changed\n`);
    expect(r.rootInHome).toEqual([]);
    expect(fedToChpasswd()).toBe("");
    expect(fs.existsSync(request)).toBe(true);
  });

  it("step_chpasswd still refuses a symlinked input file with 64, and the account removes the link", () => {
    fs.symlinkSync("/etc/shadow", inputFile);
    const r = runLocked("step_chpasswd");
    expect(r.status).toBe(64);
    expect(r.stderr).toBe("Error: password input file is a symlink; refusing\n");
    expect(fs.lstatSync(inputFile, { throwIfNoEntry: false })).toBeUndefined();
    expect(r.rootInHome).toEqual([]);
    expect(fedToChpasswd()).toBe("");
  });

  // Fails closed, as root's bare `rm` did under errexit: a password change
  // must not leave its plaintext record behind, and the routes scrub it only
  // when the step fails.
  it("step_chpasswd changes no password while a record it could not remove stays on disk", () => {
    fs.writeFileSync(inputFile, "clawbox:hunter2\n", { mode: 0o600 });
    const r = runLocked("step_chpasswd", failRm);
    expect(r.status).toBe(1);
    expect(fedToChpasswd()).toBe("");
    expect(r.stderr).toBe(`Error: could not remove ${inputFile}; the password was not changed\n`);
    // No root removal stands in for the account's: root only read the record.
    expect(r.rootInHome).toEqual([`cat ${inputFile}`]);
    expect(fs.existsSync(inputFile)).toBe(true);

    fs.rmSync(inputFile, { force: true });
    fs.symlinkSync("/etc/shadow", inputFile);
    const link = runLocked("step_chpasswd", failRm);
    expect(link.status).toBe(64);
    expect(link.stderr).toBe("Error: password input file is a symlink; refusing\n");
    expect(link.rootInHome).toEqual([]);
    expect(fs.lstatSync(inputFile).isSymbolicLink()).toBe(true);
  });

  // As step_user_add and step_user_remove capture it: only the record reaches
  // stdout, and a refusal's exit code comes through `|| exit $?`.
  const capture = () => `record="$(read_user_step_input ${JSON.stringify(userInput())})" || exit $?\nprintf '[%s]' "$record"`;

  it("read_user_step_input hands back only the record, and the account removes the file", () => {
    fs.writeFileSync(userInput(), "alice:pw\n", { mode: 0o600 });
    const r = runLocked(capture());
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("[alice:pw]");
    expect(r.stderr).toBe("");
    expect(fs.existsSync(userInput())).toBe(false);
    expect(r.asClawbox).toEqual([`rm -f -- ${userInput()}`]);
    expect(r.rootInHome).toEqual([`cat ${userInput()}`]);
  });

  it("read_user_step_input refuses a symlink with 64 and a second record with 64, removing each as the account", () => {
    fs.symlinkSync("/etc/shadow", userInput());
    const link = runLocked(capture());
    expect(link.status).toBe(64);
    expect(link.stdout).toBe("");
    expect(link.stderr).toBe("Error: user input file is a symlink; refusing\n");
    expect(fs.lstatSync(userInput(), { throwIfNoEntry: false })).toBeUndefined();
    expect(link.rootInHome).toEqual([]);

    fs.writeFileSync(userInput(), "alice:pw\nroot:x\n", { mode: 0o600 });
    const two = runLocked(capture());
    expect(two.status).toBe(64);
    expect(two.stdout).toBe("");
    expect(two.stderr).toBe("Error: user input must be exactly one record\n");
    expect(fs.existsSync(userInput())).toBe(false);
  });

  it("read_user_step_input still hands back the record, with a warning on stderr, when the removal fails", () => {
    fs.writeFileSync(userInput(), "alice:pw\n", { mode: 0o600 });
    const r = runLocked(capture(), failRm);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe("[alice:pw]");
    expect(r.stderr).toBe(`  Warning: could not remove ${userInput()}\n`);
    // No root removal stands in for the account's: root only read the record.
    expect(r.rootInHome).toEqual([`cat ${userInput()}`]);
    expect(fs.existsSync(userInput())).toBe(true);

    fs.rmSync(userInput());
    const missing = runLocked(capture());
    expect(missing.status).toBe(1);
    expect(missing.stderr).toBe("Error: user input file not found\n");
  });
});

/**
 * The same defect class as GAP 2b, and it had two other live members.
 *
 * `$PROJECT_DIR/data` is written by the web server, i.e. by the clawbox user,
 * and install.sh runs as root from a NOPASSWD grant. `source`ing anything in
 * there is therefore arbitrary ROOT code execution for anything that can already
 * run code as clawbox — and both of these were reachable:
 *
 *   * `data/hostname.env` was `.`-sourced by read_configured_hostname, which the
 *     granted `clawbox-root-update@set_hostname.service` runs;
 *   * `data/network.env` was sourced at the TOP of install.sh, i.e. on every
 *     root run of the script, `--step chpasswd` included;
 *   * `data/hotspot.env` was sourced by scripts/start-ap.sh, which
 *     clawbox-ap.service runs with no `User=` and the granted
 *     `clawbox-root-update@restart_ap.service` restarts.
 *
 * The rule is now: root parses these files, never evaluates them.
 */
d("root never evaluates a clawbox-writable data file", () => {
  const PAYLOAD = "x=$(id -u > PWNFILE)";

  function runHostname(fileBody: string) {
    const script = [
      "set -uo pipefail",
      `PROJECT_DIR="${project}"`,
      shellFunction("read_untrusted_env_value"),
      shellFunction("validate_hostname"),
      shellFunction("read_configured_hostname"),
      "read_configured_hostname",
    ].join("\n");
    fs.mkdirSync(path.join(project, "data"), { recursive: true });
    fs.writeFileSync(path.join(project, "data", "hostname.env"), fileBody);
    return spawnSync("bash", ["-c", script], { encoding: "utf-8", cwd: tmp });
  }

  it("reads a plain HOSTNAME assignment", () => {
    expect(runHostname("HOSTNAME=kitchen\n").stdout.trim()).toBe("kitchen");
  });

  it("does not execute a command substitution planted in hostname.env", () => {
    const r = runHostname(`${PAYLOAD.replace("PWNFILE", path.join(tmp, "pwned"))}\nHOSTNAME=kitchen\n`);
    expect(fs.existsSync(path.join(tmp, "pwned")), "root executed data/hostname.env").toBe(false);
    expect(r.stdout.trim()).toBe("kitchen");
  });

  it("falls back to the default rather than taking a value it cannot vouch for", () => {
    // The old code would have run this; the parser rejects the shape instead.
    expect(runHostname("HOSTNAME=$(id -un)\n").stdout.trim()).toBe("clawbox");
    expect(runHostname("HOSTNAME=`id -un`\n").stdout.trim()).toBe("clawbox");
    expect(runHostname("HOSTNAME='kitchen; id'\n").stdout.trim()).toBe("clawbox");
  });

  it("ignores a symlinked env file", () => {
    fs.mkdirSync(path.join(project, "data"), { recursive: true });
    const target = path.join(tmp, "elsewhere.env");
    fs.writeFileSync(target, "HOSTNAME=elsewhere\n");
    const link = path.join(project, "data", "hostname.env");
    fs.rmSync(link, { force: true });
    fs.symlinkSync(target, link);
    const script = [
      "set -uo pipefail",
      `PROJECT_DIR="${project}"`,
      shellFunction("read_untrusted_env_value"),
      shellFunction("validate_hostname"),
      shellFunction("read_configured_hostname"),
      "read_configured_hostname",
    ].join("\n");
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
    expect(r.stdout.trim()).toBe("clawbox");
  });

  it("install.sh sources nothing that lives under the clawbox-writable data/", () => {
    // The root-owned /etc/clawbox/*.env files are still sourced, and that is
    // fine — root owns them. What must never come back is `source` on anything
    // resolving into $PROJECT_DIR.
    const CLAWBOX_WRITABLE = ["$PROJECT_DIR", "$IFACE_ENV", "$hostname_env", "/home/clawbox/"];
    for (const line of INSTALL_SH.split("\n")) {
      const m = /^\s*(?:\.|source)\s+(\S.*)$/.exec(line);
      if (!m) continue;
      for (const needle of CLAWBOX_WRITABLE) {
        expect(m[1], `install.sh sources a clawbox-writable path: ${line.trim()}`).not.toContain(needle);
      }
    }
  });

  it("no root-capable script sources anything under the clawbox-writable data/", () => {
    // The whole class, asserted once. Every one of these runs as root somewhere:
    // start-ap.sh and ap-watchdog.sh from units with no `User=`, both reachable
    // through the granted clawbox-root-update@restart_ap.service.
    //
    // launch-browser.sh is deliberately NOT here: its state file is under
    // $HOME/.cache, so the root path reads /root's copy, not clawbox's, and the
    // clawbox path is the clawbox user reading its own file.
    for (const name of ["start-ap.sh", "ap-watchdog.sh", "stop-ap.sh"]) {
      const file = path.join(REPO, "scripts", name);
      if (!fs.existsSync(file)) continue;
      for (const line of fs.readFileSync(file, "utf-8").split("\n")) {
        if (/^\s*#/.test(line)) continue;
        const m = /(?:^|[;&|(]|\s)(?:\.|source)\s+(\S+)/.exec(line);
        if (!m) continue;
        expect(m[1], `${name} sources a clawbox-writable path: ${line.trim()}`)
          .not.toMatch(/data\/|HOTSPOT_ENV|CONFIG_FILE|\$ROOT/);
      }
    }
  });

  it("no root-run unit loads an EnvironmentFile under the clawbox-writable tree", () => {
    // The residual of this audit's data/network.env finding (security scan #8):
    // install.sh stopped sourcing the file, but clawbox-ap.service and
    // clawbox-ap-watchdog.service — both root, both ExecStarting a bash script
    // — still loaded it as EnvironmentFile=. systemd checks neither ownership
    // nor variable names, so one `BASH_ENV=/home/clawbox/x.sh` line in that
    // file ran as root before the script's first line, on the watchdog's next
    // 20-second tick. The units load the root-owned /etc/clawbox/network.env
    // now, which step_network_setup writes beside the data/ copy.
    const configDir = path.join(REPO, "config");
    const units = fs.readdirSync(configDir).filter((f) => /\.(service|timer)$/.test(f));
    expect(units.length).toBeGreaterThan(0);
    // No exemptions: clawbox-heartbeat.service, which loaded its credential
    // from data/ into root's curl (ProtectHome does not stop an LD_PRELOAD
    // line — it only forces the .so outside /home), runs as `User=clawbox`
    // now and is skipped below like every other user unit. "Has a User= line"
    // is NOT that test — `User=root` has one — so the value is parsed; and the
    // whole value is checked, since `EnvironmentFile="/home/clawbox/…"` is a
    // quoted path that starts with a quote.
    for (const unit of units) {
      const text = fs.readFileSync(path.join(configDir, unit), "utf-8");
      if (!unitRunsAsRoot(text)) continue;
      for (const m of text.matchAll(/^EnvironmentFile=(.+)$/gm)) {
        expect(m[1], `${unit} loads a clawbox-writable environment: ${m[0]}`).not.toContain("/home/clawbox");
      }
    }
    for (const unit of ["clawbox-ap.service", "clawbox-ap-watchdog.service"]) {
      const text = fs.readFileSync(path.join(configDir, unit), "utf-8");
      expect(text).toMatch(/^EnvironmentFile=-\/etc\/clawbox\/network\.env$/m);
    }
    // ...and that file is really written, root-owned, by the network step.
    expect(shellFunction("step_network_setup")).toContain("> /etc/clawbox/network.env");
  });

  it("ap-watchdog.sh reads the disable flag without executing the file", () => {
    // It runs as ROOT on a timer (clawbox-ap-watchdog.service has no User=), so
    // `. "$HOTSPOT_ENV"` was arbitrary root code execution on a schedule: plant
    // the payload as clawbox, wait for the next tick.
    const script = fs.readFileSync(path.join(REPO, "scripts", "ap-watchdog.sh"), "utf-8");
    const body = script.split("read_env_value() {")[1].split("\n}")[0];
    const envFile = path.join(tmp, "hotspot.env");
    const pwned = path.join(tmp, "pwned-watchdog").replace(/\\/g, "/");
    fs.writeFileSync(envFile, `x=$(id -u > ${pwned})\nHOTSPOT_DISABLED=1\n`);
    const r = spawnSync("bash", ["-c", [
      "set -uo pipefail",
      `read_env_value() {${body}\n}`,
      `read_env_value "${envFile.replace(/\\/g, "/")}" HOTSPOT_DISABLED`,
    ].join("\n")], { encoding: "utf-8" });
    expect(fs.existsSync(pwned), "root executed data/hotspot.env").toBe(false);
    expect(r.stdout).toBe("1");
  });

  it("start-ap.sh parses hotspot.env instead of sourcing it", () => {
    // It runs as root: clawbox-ap.service and clawbox-ap-watchdog.service carry
    // no `User=`, and clawbox-root-update@restart_ap.service is granted.
    const startAp = fs.readFileSync(path.join(REPO, "scripts", "start-ap.sh"), "utf-8");
    expect(startAp).not.toMatch(/source\s+"\$HOTSPOT_ENV"/);
    expect(startAp).toContain("read_env_value");

    const script = [
      "set -uo pipefail",
      fs.readFileSync(path.join(REPO, "scripts", "start-ap.sh"), "utf-8")
        .split("read_env_value() {")[1]
        .split("\n}")[0]
        .replace(/^/, "read_env_value() {") + "\n}",
      `read_env_value "${path.join(tmp, "hotspot.env").replace(/\\/g, "/")}" HOTSPOT_PASSWORD`,
    ].join("\n");
    fs.writeFileSync(
      path.join(tmp, "hotspot.env"),
      `x=$(id -u > ${path.join(tmp, "pwned-ap").replace(/\\/g, "/")})\nHOTSPOT_PASSWORD="p a$s w'ord"\n`,
    );
    const r = spawnSync("bash", ["-c", script], { encoding: "utf-8" });
    expect(fs.existsSync(path.join(tmp, "pwned-ap")), "root executed data/hotspot.env").toBe(false);
    // A WiFi PSK may contain almost anything, so the value is passed through
    // whole — it is only ever an argv element for nmcli, never evaluated.
    expect(r.stdout).toBe("p a$s w'ord");
  });
});

d("step_chpasswd — provisioned boxes get their sticker password back (TASK-1572)", () => {
  const etc = () => path.join(tmp, "etc");
  const request = () => path.join(project, "data", ".chpasswd-device");
  function fakeDeviceSecret() {
    fs.mkdirSync(path.join(tmp, "libexec"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "libexec", "device-secret.sh"),
      `#!/usr/bin/env bash\necho "device-secret $*" >> "${tmp}/device-calls"\n`, { mode: 0o755 });
  }
  const deviceCalls = () => (fs.existsSync(path.join(tmp, "device-calls")) ? fs.readFileSync(path.join(tmp, "device-calls"), "utf-8") : "");

  it("refuses the device request on a box that was not provisioned, and feeds chpasswd nothing", () => {
    fakeDeviceSecret();
    fs.writeFileSync(request(), "device\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status).toBe(66);
    expect(fs.existsSync(request())).toBe(false);
    expect(fedToChpasswd()).toBe("");
    expect(deviceCalls()).toBe("");
  });

  it("sets the sticker password on a provisioned box", () => {
    fakeDeviceSecret();
    fs.mkdirSync(etc(), { recursive: true });
    fs.writeFileSync(path.join(etc(), "provisioned"), "provisioned\n");
    fs.writeFileSync(request(), "device\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status).toBe(0);
    expect(deviceCalls()).toContain("device-secret set-password");
    expect(fedToChpasswd()).toBe("");
    expect(fs.existsSync(request())).toBe(false);
  });

  it("a record beside a leftover request wins: the owner's password, not the sticker one", () => {
    fakeDeviceSecret();
    fs.mkdirSync(etc(), { recursive: true });
    fs.writeFileSync(path.join(etc(), "provisioned"), "provisioned\n");
    fs.writeFileSync(request(), "device\n", { mode: 0o600 });
    fs.writeFileSync(inputFile, "clawbox:owner-chosen\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status, r.stderr).toBe(0);
    expect(fedToChpasswd()).toBe("clawbox:owner-chosen\n");
    expect(deviceCalls()).toBe("");
    expect(fs.existsSync(request())).toBe(false);
    expect(fs.existsSync(inputFile)).toBe(false);
  });

  it("an owner's own password clears the sticker-password marker", () => {
    fs.mkdirSync(etc(), { recursive: true });
    fs.writeFileSync(path.join(etc(), "password-is-device"), "P 2026-10-15\n");
    fs.writeFileSync(inputFile, "clawbox:owner-chosen\n", { mode: 0o600 });
    const r = runStep();
    expect(r.status).toBe(0);
    expect(fs.existsSync(path.join(etc(), "password-is-device"))).toBe(false);
  });
});
