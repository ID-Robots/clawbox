import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Starts real processes (bash, a stub ssh that runs the "remote" command with
// bash, git, and run.sh end to end): vitest's 5 s test default is not enough.
// See src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// scripts/nano-tests/vm-ci.sh is the `nano-ci` the on-device suite talks to
// when the box is a cloud VM rather than a lab board (TASK-3414): the same
// verbs and exit codes, over plain SSH, with the address, the key and any
// state taken from the environment — the repository is public, so nothing
// about a VM may be written in the file. These run the real script under bash
// with a stub `ssh` (and `scp`, `curl`) first on PATH. The stub logs every
// call and runs the command string the way the VM's login shell would, in a
// home folder of the stub VM's own, so run.sh's suite claim and a fixture
// test go through the helper end to end. The VM's address is from RFC 5737.

const ROOT = process.cwd();
const HELPER = path.resolve(ROOT, "scripts/nano-tests/vm-ci.sh");
const RUN = path.resolve(ROOT, "scripts/nano-tests/run.sh");
const ADDRESS = "203.0.113.7";

const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const canRun = process.platform === "linux" && ["bash", "jq", "timeout", "git", "base64"].every((c) => has(c, ["--version"]));

const SSH_STUB = `#!/usr/bin/env bash
opts=()
while [ $# -gt 0 ] && [[ $1 == -* ]]; do opts+=("$1" "$2"); shift 2; done
dest=$1
shift
cmd="$*"
printf 'ssh\\t%s\\t%s\\t%s\\n' "\${opts[*]}" "$dest" "$(printf '%s' "$cmd" | base64 -w0)" >> "$STUB_LOG"
if [ -n "\${STUB_SSH_DOWN:-}" ]; then echo "ssh: connect to host \${dest#*@} port 22: Connection refused" >&2; exit 255; fi
# rebuild's hops into the VM's /tmp are answered here, never run on this host.
case "$dest" in
  clawbox@*)
    case "$cmd" in
      *"cat /tmp/nano-ci-want-sha"*) echo "\${STUB_WANT_FILE:-}"; exit 0 ;;
    esac
    ;;
  root@*)
    case "$cmd" in
      *"setsid nohup"*) exit 0 ;;
      *"cat /tmp/rebuild-box.done"*) echo "\${STUB_REBUILD_RC-0}"; exit 0 ;;
      *"/tmp/rebuild-box.out"*) printf '=== DONE stub\\nforce-update rc=0\\n'; exit 0 ;;
    esac
    ;;
esac
cd "$STUB_HOME" || exit 1
HOME=$STUB_HOME PATH="$STUB_VM_BIN:$PATH" exec bash -c "$cmd"
`;
const SCP_STUB = `#!/usr/bin/env bash
printf 'scp\\t%s\\n' "$*" >> "$STUB_LOG"
`;
const CURL_STUB = `#!/usr/bin/env bash
printf 'curl\\t%s\\n' "$*" >> "$STUB_LOG"
# An HTTP error answer: curl exits 22 only when asked to fail on one.
if [ "\${STUB_HTTP:-200}" -ge 400 ]; then case " $* " in *" -f "* | *" -sf "* | *" --fail "*) exit 22 ;; esac; fi
exit "\${STUB_CURL_RC:-0}"
`;
// On the stub VM only: the units' state and the checkout's commit.
const VM_SYSTEMCTL = `#!/usr/bin/env bash
echo "\${STUB_UNIT_STATE:-active}"
`;
const VM_GIT = `#!/usr/bin/env bash
case "$*" in
  *"rev-parse --short HEAD"*) echo "\${STUB_HEAD:0:7}" ;;
  *"rev-parse HEAD"*) echo "$STUB_HEAD" ;;
  *) exit 1 ;;
esac
`;

let work = "";
let log = "";
let key = "";
let repo = "";
let branchHead = "";
const WANT = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "fedcba9876543210fedcba9876543210fedcba98";

const writeExec = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
};

beforeAll(() => {
  if (!canRun) return;
  work = fs.mkdtempSync(path.join(os.tmpdir(), "vm-ci-test-"));
  writeExec(path.join(work, "bin/ssh"), SSH_STUB);
  writeExec(path.join(work, "bin/scp"), SCP_STUB);
  writeExec(path.join(work, "bin/curl"), CURL_STUB);
  writeExec(path.join(work, "vm-bin/systemctl"), VM_SYSTEMCTL);
  writeExec(path.join(work, "vm-bin/git"), VM_GIT);
  fs.mkdirSync(path.join(work, "vm-home/clawbox"), { recursive: true });
  key = path.join(work, "key");
  fs.writeFileSync(key, "not a real key\n", { mode: 0o600 });
  log = path.join(work, "calls.log");
  // The repository `rebuild` reads the branch's head from: a local one.
  repo = path.join(work, "repo");
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf-8" });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  fs.mkdirSync(repo);
  git("init", "-q", "-b", "feature/x");
  git("commit", "-q", "--allow-empty", "-m", "head");
  branchHead = git("rev-parse", "HEAD");
});

afterAll(() => {
  if (work) fs.rmSync(work, { recursive: true, force: true });
});

type Call = { tool: string; opts: string; dest: string; cmd: string; args: string };

function helper(args: string[], extra: Record<string, string | undefined> = {}) {
  fs.writeFileSync(log, "");
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: `${path.join(work, "bin")}:${process.env.PATH}`,
    HOME: work,
    LANG: "C.UTF-8",
    STUB_LOG: log,
    STUB_HOME: path.join(work, "vm-home"),
    STUB_VM_BIN: path.join(work, "vm-bin"),
    STUB_HEAD: WANT,
    VM_CI_KEY: key,
    NANO_IP: ADDRESS,
    VM_CI_POLL_S: "0",
    VM_CI_REPO_URL: repo,
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const r = spawnSync("bash", [HELPER, ...args], { env, encoding: "utf-8", timeout: 25_000 });
  const calls: Call[] = fs.readFileSync(log, "utf-8").split("\n").filter(Boolean).map((line) => {
    const f = line.split("\t");
    return f[0] === "ssh"
      ? { tool: "ssh", opts: f[1], dest: f[2], cmd: Buffer.from(f[3] ?? "", "base64").toString("utf-8"), args: "" }
      : { tool: f[0], opts: "", dest: "", cmd: "", args: f.slice(1).join("\t") };
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls };
}

describe.skipIf(!canRun)("scripts/nano-tests/vm-ci.sh", () => {
  it("names no VM: no address, key, state folder or home folder in the file", () => {
    const text = fs.readFileSync(HELPER, "utf-8");
    expect(text).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    expect(text).not.toMatch(/\.ssh\//);
    expect(text).not.toMatch(/\.local\/state/);
    // This host's home (a key, a state folder); `~/clawbox` is the VM's checkout.
    expect(text).not.toMatch(/\$HOME|~\/\./);
    expect(text.replace(/\/home\/clawbox\b/g, "")).not.toMatch(/\/home\/|\/Users\//);
    expect(text).not.toMatch(/hetzner/i);
    expect(fs.statSync(HELPER).mode & 0o111, "the helper is not executable: NANO_CI=<it> needs it to be").not.toBe(0);
  });

  it("runs `ssh` as clawbox with the key from VM_CI_KEY and hands back the remote exit status", () => {
    const r = helper(["ssh", "vm1", 'echo "on the VM in $HOME"; exit 7']);
    expect(r.status).toBe(7);
    expect(r.stdout.trim()).toBe(`on the VM in ${path.join(work, "vm-home")}`);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].dest).toBe(`clawbox@${ADDRESS}`);
    expect(r.calls[0].opts).toContain(`-i ${key}`);
    expect(r.calls[0].opts).toContain("-F /dev/null");
    expect(r.calls[0].opts).toContain("-o IdentitiesOnly=yes");
    expect(r.calls[0].opts).toContain("-o BatchMode=yes");
    expect(r.calls[0].opts).toContain("-o LogLevel=ERROR");
  });

  it("runs `sudo` as root through bash -c, its arguments as one command line", () => {
    const r = helper(["sudo", "vm1", "echo", "a", "'b  c'", ";", "exit 3"]);
    expect(r.status).toBe(3);
    expect(r.stdout.trim()).toBe("a b  c");
    expect(r.calls[0].dest).toBe(`root@${ADDRESS}`);
    expect(r.calls[0].cmd).toMatch(/^bash -c /);
  });

  it("copies with `scp` to clawbox on the VM", () => {
    const r = helper(["scp", "vm1", "local.txt", "remote/dir/x.txt"]);
    expect(r.status).toBe(0);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].tool).toBe("scp");
    expect(r.calls[0].args).toContain(`-i ${key}`);
    expect(r.calls[0].args).toMatch(new RegExp(`local\\.txt clawbox@${ADDRESS.replace(/\./g, "\\.")}:remote/dir/x\\.txt$`));
  });

  it("reports `health` as nano-ci does: both units active and the dashboard answering", () => {
    const ok = helper(["health", "vm1"]);
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe(`gw=active setup=active sha=${WANT.slice(0, 7)}`);
    expect(ok.calls.filter((c) => c.tool === "curl").map((c) => c.args)).toEqual([`-sf -m 10 -o /dev/null http://${ADDRESS}/`]);

    const down = helper(["health", "vm1"], { STUB_UNIT_STATE: "failed" });
    expect(down.status).toBe(1);
    expect(down.stdout).toContain("gw=failed setup=failed");
    expect(down.calls.some((c) => c.tool === "curl"), "curl ran although the units were not active").toBe(false);

    const silent = helper(["health", "vm1"], { STUB_CURL_RC: "7" });
    expect(silent.status).toBe(7);

    // Both units up but the dashboard answering 503: not healthy yet.
    const unavailable = helper(["health", "vm1"], { STUB_HTTP: "503" });
    expect(unavailable.status).toBe(22);
  });

  it("takes the address from VM_CI_STATE/<name>.host when NANO_IP is not set", () => {
    const state = path.join(work, "state");
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, "standing.host"), "4711 198.51.100.9\n");
    const r = helper(["ssh", "standing", "true"], { NANO_IP: undefined, VM_CI_STATE: state });
    expect(r.status).toBe(0);
    expect(r.calls[0].dest).toBe("clawbox@198.51.100.9");
    const ip = helper(["ip", "standing"], { NANO_IP: undefined, VM_CI_STATE: state });
    expect(ip.stdout.trim()).toBe("198.51.100.9");
  });

  it("refuses with exit 2, before any ssh, without a key, an address, a sane name or a sane address", () => {
    for (const [args, extra, says] of [
      [["ssh", "vm1", "true"], { VM_CI_KEY: undefined }, "VM_CI_KEY is not set"],
      [["ssh", "vm1", "true"], { NANO_IP: undefined }, "no address for vm1"],
      [["ssh", "vm1", "true"], { NANO_IP: undefined, VM_CI_STATE: path.join(work, "nowhere") }, "no address for vm1"],
      [["ssh", "a;b", "true"], {}, "bad name"],
      [["ssh", "vm1", "true"], { NANO_IP: "-oProxyCommand=touch_x" }, "is not an address"],
      [["health", "vm1"], { VM_CI_KEY: "" }, "VM_CI_KEY is not set"],
    ] as const) {
      const r = helper([...args], extra);
      expect(r.status, `${args.join(" ")} ${JSON.stringify(extra)}`).toBe(2);
      expect(r.stderr).toContain(says);
      expect(r.calls, `${args.join(" ")} reached ssh`).toEqual([]);
    }
  });

  it("checks host keys against VM_CI_KNOWN_HOSTS when it is set, and not at all otherwise", () => {
    const hosts = path.join(work, "known_hosts");
    const kept = helper(["ssh", "vm1", "true"], { VM_CI_KNOWN_HOSTS: hosts });
    expect(kept.calls[0].opts).toContain(`-o UserKnownHostsFile=${hosts}`);
    expect(kept.calls[0].opts).toContain("-o StrictHostKeyChecking=accept-new");
    const unchecked = helper(["ssh", "vm1", "true"]);
    expect(unchecked.calls[0].opts).toContain("-o UserKnownHostsFile=/dev/null");
    expect(unchecked.calls[0].opts).toContain("-o StrictHostKeyChecking=no");
  });

  it("answers reserve, recycle, release and cleanup with 0 and touches nothing", () => {
    for (const verb of [["reserve", "TASK-1: purpose"], ["recycle", "vm1", "--full"], ["release", "vm1"], ["cleanup", "vm1"]]) {
      const r = helper(verb, { NANO_IP: undefined, VM_CI_KEY: undefined });
      expect(r.status, verb.join(" ")).toBe(0);
      expect(r.calls).toEqual([]);
    }
  });

  it("prints its usage and exits 2 for a verb it does not know", () => {
    for (const verb of [[], ["frobnicate", "vm1"]]) {
      const r = helper(verb);
      expect(r.status).toBe(2);
      expect(r.stdout).toContain("vm-ci.sh");
      expect(r.calls).toEqual([]);
    }
  });

  describe("rebuild", () => {
    it("starts force-update and post_update for the branch detached on the VM, and exits 0 on the commit under test", () => {
      const r = helper(["rebuild", "vm1", "feature/x", WANT]);
      expect(r.status, r.stdout + r.stderr).toBe(0);
      expect(r.stdout).toContain(`[nano-ci] board runs the commit under test ${WANT.slice(0, 12)}`);
      expect(r.stdout).toContain("[nano-ci] === DONE stub");
      const launch = r.calls.find((c) => c.cmd.includes("setsid nohup"));
      expect(launch?.dest).toBe(`root@${ADDRESS}`);
      expect(launch?.cmd).toContain("env CLAWBOX_BRANCH=feature/x bash scripts/force-update.sh");
      expect(launch?.cmd).toContain("bash /home/clawbox/clawbox/install.sh --step post_update");
    });

    it("the detached job ends with the status of the phase that failed, and runs no post_update after a failed force-update", () => {
      const r = helper(["rebuild", "vm1", "feature/x", WANT]);
      const cmd = r.calls.find((c) => c.cmd.includes("setsid nohup"))!.cmd;
      const body = cmd.slice(cmd.indexOf("<<INNER\n") + "<<INNER\n".length, cmd.indexOf("\nINNER\n"));
      // The file as the VM's shell writes it out of the unquoted here-doc.
      const written = spawnSync("bash", ["-c", `cat <<INNER\n${body}\nINNER`], { encoding: "utf-8" }).stdout;
      const box = path.join(work, "rebuild-box");
      fs.rmSync(box, { recursive: true, force: true });
      writeExec(path.join(box, "scripts/force-update.sh"), 'echo "force-update ran"; exit "${FU_RC:-0}"\n');
      writeExec(path.join(box, "install.sh"), 'echo "post_update ran"; exit "${PU_RC:-0}"\n');
      const script = path.join(box, "rebuild-box.sh");
      fs.writeFileSync(script, written.replaceAll("/home/clawbox/clawbox", box));
      const run = (env: Record<string, string>) => spawnSync("bash", [script], { env: { NODE_ENV: "test", PATH: process.env.PATH, ...env }, encoding: "utf-8" });

      const fine = run({});
      expect(fine.status, fine.stdout).toBe(0);
      expect(fine.stdout).toContain("=== DONE");
      const update = run({ FU_RC: "5" });
      expect(update.status).toBe(5);
      expect(update.stdout).toContain("force-update rc=5");
      expect(update.stdout).not.toContain("post_update ran");
      const post = run({ PU_RC: "6" });
      expect(post.status).toBe(6);
      expect(post.stdout).toContain("post_update rc=6");
    });

    it("exits 3 on the commit under test when the rebuild failed or never finished", () => {
      const failed = helper(["rebuild", "vm1", "feature/x", WANT], { STUB_REBUILD_RC: "1" });
      expect(failed.status, failed.stdout + failed.stderr).toBe(3);
      expect(failed.stdout).toContain(`board at ${WANT} (rc=1), wanted ${WANT}`);
      // No marker before the deadline: the job may still be running.
      const unfinished = helper(["rebuild", "vm1", "feature/x", WANT], { STUB_REBUILD_RC: "", VM_CI_REBUILD_WAIT_S: "1", VM_CI_POLL_S: "1" });
      expect(unfinished.status, unfinished.stdout + unfinished.stderr).toBe(3);
      // A failed rebuild is not a branch that moved on either.
      const moved = helper(["rebuild", "vm1", "feature/x", WANT], { STUB_HEAD: branchHead, STUB_REBUILD_RC: "1" });
      expect(moved.status, moved.stdout + moved.stderr).toBe(3);
    });

    it("exits 4 when the branch moved on and the VM is on its new head", () => {
      const r = helper(["rebuild", "vm1", "feature/x", WANT], { STUB_HEAD: branchHead });
      expect(r.status, r.stdout + r.stderr).toBe(4);
      expect(r.stdout).toContain(`feature/x moved on to ${branchHead.slice(0, 12)}`);
    });

    it("exits 3 when the VM is on neither the commit under test nor the branch's head", () => {
      const r = helper(["rebuild", "vm1", "feature/x", WANT], { STUB_HEAD: OTHER, STUB_REBUILD_RC: "1" });
      expect(r.status, r.stdout + r.stderr).toBe(3);
      expect(r.stdout).toContain(`board at ${OTHER} (rc=1), wanted ${WANT}`);
    });

    it("exits with the job's own status when no commit is asked for", () => {
      // No sha argument: the VM's /tmp/nano-ci-want-sha is asked, here in a
      // stub home where the command finds none.
      const r = helper(["rebuild", "vm1", "feature/x"], { STUB_REBUILD_RC: "5" });
      expect(r.status).toBe(5);
    });

    it("refuses a branch or a sha it cannot pass on, with exit 2", () => {
      expect(helper(["rebuild", "vm1", "bad;branch", WANT]).status).toBe(2);
      const short = helper(["rebuild", "vm1", "feature/x", "abc123"]);
      expect(short.status).toBe(2);
      expect(short.stderr).toContain("sha must be 40 hex");
      expect(short.calls.some((c) => c.cmd.includes("setsid nohup"))).toBe(false);
    });
  });

  it("carries run.sh end to end as NANO_CI: the suite claim and a test's own hop go through it", () => {
    const tests = path.join(work, "tests");
    fs.mkdirSync(tests, { recursive: true });
    fs.writeFileSync(path.join(tests, "10-pong.sh"), [
      "#!/usr/bin/env bash",
      'out=$("$NANO_CI" ssh "$NANO_SERIAL" "echo pong")',
      'if [ "$out" = pong ]; then echo "ok - the VM answered at $NANO_IP"; else echo "not ok - the VM said: $out"; fi',
      "",
    ].join("\n"));
    const results = path.join(work, "results");
    fs.writeFileSync(log, "");
    const env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      PATH: `${path.join(work, "bin")}:${process.env.PATH}`,
      HOME: work,
      LANG: "C.UTF-8",
      TMPDIR: os.tmpdir(),
      STUB_LOG: log,
      STUB_HOME: path.join(work, "vm-home"),
      STUB_VM_BIN: path.join(work, "vm-bin"),
      NANO_CI: HELPER,
      VM_CI_KEY: key,
      NANO_IP: ADDRESS,
      NANO_TESTS_DIR: tests,
      NANO_SHA: WANT,
      NANO_RUN_ID: "vm-ci-test",
    };
    const r = spawnSync("bash", [RUN, "--results", results, "vm-gh1-1"], { env, encoding: "utf-8", timeout: 25_000 });
    const output = `${r.stdout}\n${r.stderr}`;
    expect(r.status, output).toBe(0);
    expect(output).toMatch(/^ok 1 - 10-pong/m);
    const summary = JSON.parse(fs.readFileSync(path.join(results, "summary.json"), "utf-8"));
    expect(summary).toMatchObject({ serial: "vm-gh1-1", passed: 1, failed: 0 });
    // The address reaches the published log only as the placeholder.
    const testLog = fs.readFileSync(path.join(results, "10-pong.log"), "utf-8");
    expect(testLog).toContain("the VM answered at <board-ip>");
    expect(testLog).not.toContain(ADDRESS);
    const hops = fs.readFileSync(log, "utf-8").split("\n").filter((l) => l.startsWith("ssh\t"));
    // The claim taken, the test's own hop, the claim given back.
    expect(hops.length).toBeGreaterThanOrEqual(3);
    for (const hop of hops) expect(hop.split("\t")[2]).toBe(`clawbox@${ADDRESS}`);
    expect(fs.existsSync(path.join(work, "vm-home/.cache/clawbox-nano-tests/suite.claim")), "the suite claim was not given back").toBe(false);
  });
});
