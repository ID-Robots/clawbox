import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { RUN_STATUSES } from "@/lib/coding-agent-status";
import { testEnv } from "@/tests/helpers/env";

/**
 * TASK-2490. A customer gateway stayed alive and silent for seven hours: the
 * process never exited, so `Restart=always` had nothing to catch, and Settings >
 * Harness said "OpenClaw is not running" until somebody rebooted the box.
 * scripts/gateway-watchdog.sh is the root oneshot clawbox-gateway-watchdog.timer
 * runs once a minute to restart such a gateway, and these EXECUTE it, against
 * stubbed systemctl / curl / logger and a fake data/config.json, moving its
 * monotonic clock run by run. What is asserted is what it asked systemd to do
 * and what it wrote to the journal — never its source text.
 */

// Real bash per run, several runs per case: see src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

const REPO = path.resolve(__dirname, "../../..");
const WATCHDOG = path.join(REPO, "scripts", "gateway-watchdog.sh");
const GUARD = path.join(REPO, "scripts", "gateway-unit-guard.sh");
const hasBash = spawnSync("bash", ["--version"], { stdio: "ignore" }).status === 0;
const hasPython = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

beforeAll(() => {
  // Unconditional: a runner without them would report green while proving nothing.
  if (!hasBash || !hasPython) throw new Error("bash and python3 are required: these tests execute the shipped script");
});

let box: string;
let libexec: string;
let runDir: string;
let root: string;

/** The unit as `systemctl show` reports it. */
interface Unit {
  active?: string;
  sub?: string;
  pid?: number;
  invocation?: string;
  /** Seconds since boot at which the unit became active. */
  enteredAt?: number;
  freezer?: string;
}

function setUnit(u: Unit = {}): void {
  const lines = [
    `ActiveState=${u.active ?? "active"}`,
    `SubState=${u.sub ?? "running"}`,
    `MainPID=${u.pid ?? 4242}`,
    `InvocationID=${u.invocation ?? "inv-a"}`,
    `ActiveEnterTimestampMonotonic=${(u.enteredAt ?? 100) * 1_000_000}`,
    `FreezerState=${u.freezer ?? "running"}`,
  ];
  fs.writeFileSync(path.join(box, "props"), `${lines.join("\n")}\n`);
}

function setConfig(cfg: Record<string, unknown> | null): void {
  const file = path.join(root, "data", "config.json");
  if (cfg === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify(cfg));
}

/** One curl exit code per call, the last one repeating. 0 is any HTTP answer. */
function setCurl(...codes: number[]): void {
  fs.writeFileSync(path.join(box, "curl-rcs"), codes.join("\n") + "\n");
  fs.rmSync(path.join(box, "curl-calls"), { force: true });
}

function write(name: string, body: string, mode = 0o755): void {
  fs.writeFileSync(path.join(box, "bin", name), body, { mode });
}

beforeEach(() => {
  box = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-gw-watchdog-"));
  libexec = path.join(box, "libexec");
  runDir = path.join(box, "run");
  root = path.join(box, "clawbox");
  for (const d of [libexec, runDir, path.join(root, "data"), path.join(box, "bin")]) fs.mkdirSync(d, { recursive: true });
  // The installed shape: the script and its guard side by side, the guard
  // found from the script's own directory.
  fs.copyFileSync(WATCHDOG, path.join(libexec, "gateway-watchdog.sh"));
  fs.copyFileSync(GUARD, path.join(libexec, "gateway-unit-guard.sh"));
  fs.writeFileSync(path.join(box, "load-state"), "loaded\n");
  fs.writeFileSync(path.join(box, "try-restart-rc"), "0\n");
  setUnit();
  setConfig({ setup_complete: true });
  setCurl(0);

  write(
    "systemctl",
    `#!/usr/bin/env bash
B=${JSON.stringify(box)}
echo "$*" >> "$B/systemctl.log"
case " $* " in
  *" LoadState "*) [ -f "$B/load-state" ] && cat "$B/load-state"; exit 0 ;;
  *" Environment "*) [ -f "$B/environment-fails" ] && exit 1; [ -f "$B/environment" ] && cat "$B/environment"; exit 0 ;;
  *" list-units "*) [ -f "$B/list-units-fails" ] && exit 1; [ -f "$B/root-steps" ] && cat "$B/root-steps"; exit 0 ;;
  *" list-jobs "*)
    [ -f "$B/list-jobs-fails" ] && exit 1
    # After an accepted restart: the job query fails once, if asked to.
    if [ -f "$B/list-jobs-fails-once" ] && grep -q try-restart "$B/systemctl.log"; then rm -f "$B/list-jobs-fails-once"; exit 1; fi
    [ -f "$B/jobs" ] && cat "$B/jobs"
    # The job an accepted try-restart queued, seen once, by the run that asked.
    if [ -f "$B/jobs-once" ]; then cat "$B/jobs-once"; rm -f "$B/jobs-once"; fi
    exit 0 ;;
  *" try-restart "*)
    rc=$(cat "$B/try-restart-rc")
    if [ "$rc" = 0 ] && [ ! -f "$B/restart-noop" ]; then
      echo "77 clawbox-gateway.service restart running" > "$B/jobs-once"
    fi
    exit "$rc" ;;
  *" show "*)
    # After an accepted restart: the status query fails once, if asked to.
    if [ -f "$B/show-fails-once" ] && grep -q try-restart "$B/systemctl.log"; then rm -f "$B/show-fails-once"; exit 1; fi
    cat "$B/props"; exit 0 ;;
esac
exit 0
`,
  );
  write(
    "curl",
    `#!/usr/bin/env bash
B=${JSON.stringify(box)}
echo "$*" >> "$B/curl.log"
n=$(( $(cat "$B/curl-calls" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$B/curl-calls"
total=$(grep -c . "$B/curl-rcs")
[ "$n" -le "$total" ] || n=$total
[ -f "$B/curl-sleep" ] && sleep "$(cat "$B/curl-sleep")"
exit "$(sed -n "\${n}p" "$B/curl-rcs")"
`,
  );
  write(
    "logger",
    `#!/usr/bin/env bash
while [ $# -gt 0 ]; do case "$1" in -t) shift 2 ;; --) shift; break ;; *) break ;; esac; done
echo "$*" >> ${JSON.stringify(path.join(box, "journal"))}
`,
  );
});

afterEach(() => {
  fs.rmSync(box, { recursive: true, force: true });
});

function journal(): string {
  try {
    return fs.readFileSync(path.join(box, "journal"), "utf-8");
  } catch {
    return "";
  }
}

function restarts(): string[] {
  try {
    return fs
      .readFileSync(path.join(box, "systemctl.log"), "utf-8")
      .split("\n")
      .filter((l) => l.includes("try-restart"));
  } catch {
    return [];
  }
}

/** Forget the restarts asked for so far (systemctl's log and the hourly cap). */
function restartsReset(): void {
  fs.rmSync(path.join(box, "systemctl.log"), { force: true });
  fs.rmSync(path.join(runDir, "gateway-watchdog.restarts"), { force: true });
}

function curlCalls(): number {
  try {
    return fs.readFileSync(path.join(box, "curl.log"), "utf-8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

/** One timer run, `now` seconds after boot. */
function runAt(now: number, env: Record<string, string> = {}) {
  const r = spawnSync("bash", [path.join(libexec, "gateway-watchdog.sh")], {
    encoding: "utf-8",
    timeout: 30_000,
    env: testEnv({
      PATH: `${path.join(box, "bin")}:${process.env.PATH ?? ""}`,
      CLAWBOX_ROOT: root,
      CLAWBOX_RUN_DIR: runDir,
      CLAWBOX_GATEWAY_MAINTENANCE_GUARD: path.join(box, "maintenance"),
      CLAWBOX_WATCHDOG_CLOCK: String(now),
      CLAWBOX_WATCHDOG_PROC: path.join(box, "proc"),
      // One attempt per run unless a case is about the retries: each retry
      // sleeps a quarter of a second.
      CLAWBOX_WATCHDOG_PROBE_ATTEMPTS: "1",
      ...env,
    }),
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  return r;
}

/** Timer runs a minute apart from `start`, the gateway silent throughout. */
function silentFor(start: number, runs: number): number {
  let t = start;
  for (let i = 0; i < runs; i++) {
    runAt(t);
    t += 60;
  }
  return t;
}

const T0 = 1_000; // well past the default 300 s start-up grace of a unit up since 100 s

describe("gateway liveness watchdog — when it restarts", () => {
  it("does nothing and writes nothing while the gateway answers", () => {
    setCurl(0);
    for (let t = T0; t < T0 + 600; t += 60) runAt(t);
    expect(restarts()).toEqual([]);
    expect(journal()).toBe("");
    expect(fs.existsSync(path.join(runDir, "gateway-watchdog.state"))).toBe(false);
  });

  it("probes the gateway's base URL the way harnessHealthy does: any HTTP answer is alive", () => {
    runAt(T0);
    const call = fs.readFileSync(path.join(box, "curl.log"), "utf-8").trim();
    expect(call).toContain("http://127.0.0.1:18789/");
    // No -f / --fail: a 401, 404 or 500 is a server that is up.
    expect(call.split(/\s+/)).not.toContain("-f");
    expect(call).not.toMatch(/--fail\b/);
    expect(call).toContain("--max-time 5");
  });

  it("honours GATEWAY_PORT like src/lib/harness.ts", () => {
    runAt(T0, { GATEWAY_PORT: "18800" });
    expect(fs.readFileSync(path.join(box, "curl.log"), "utf-8")).toContain("http://127.0.0.1:18800/");
  });

  it("otherwise probes the port the gateway's own unit gives it", () => {
    // A root oneshot inherits no GATEWAY_PORT; a unit that moves the gateway
    // (install-x64.sh's) says so in its Environment.
    fs.writeFileSync(path.join(box, "environment"), "HOME=/home/clawbox OPENCLAW_GATEWAY_PORT=18999 NODE_ENV=production\n");
    runAt(T0, { GATEWAY_PORT: "" });
    expect(fs.readFileSync(path.join(box, "curl.log"), "utf-8")).toContain("http://127.0.0.1:18999/");
  });

  it("a probe that could not run at all (no curl) is not a failed probe", () => {
    setCurl(127);
    silentFor(T0, 8);
    expect(restarts()).toEqual([]);
    const said = journal().split("\n").filter(Boolean);
    // Said once, not once a minute.
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/the probe itself could not run \(curl exit 127\)/);
  });

  it("restarts only after five consecutive failed probes spanning four minutes, and logs each one", () => {
    setCurl(28);
    silentFor(T0, 4); // T0 .. T0+180
    expect(restarts()).toEqual([]);
    const counted = journal().split("\n").filter((l) => l.includes("did not answer HTTP"));
    expect(counted).toHaveLength(4);
    expect(counted[0]).toMatch(/no answer within 5s, main process 4242/);
    expect(counted[3]).toMatch(/failed probe 4, unresponsive for 180s/);

    runAt(T0 + 240);
    expect(restarts()).toHaveLength(1);
    // try-restart: never starts a stopped unit; --job-mode=fail: never replaces
    // a stop someone else queued; --no-block: never waits on the gateway.
    expect(restarts()[0]).toMatch(/--no-block/);
    expect(restarts()[0]).toMatch(/--job-mode=fail/);
    expect(restarts()[0]).toMatch(/try-restart clawbox-gateway\.service/);
    expect(journal()).toMatch(/RESTARTING clawbox-gateway\.service: no HTTP answer on port 18789 for 240s across 5 consecutive probes/);
    // The record is cleared with the request: the new gateway starts at zero.
    expect(fs.existsSync(path.join(runDir, "gateway-watchdog.state"))).toBe(false);
  });

  it("five failures inside two minutes are not yet a sustained outage", () => {
    setCurl(7);
    for (let t = T0; t <= T0 + 120; t += 30) runAt(t); // 5 runs, 120 s
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/connection refused/);
    runAt(T0 + 240);
    expect(restarts()).toHaveLength(1);
  });

  it("one answered probe clears the count, and says so", () => {
    setCurl(28);
    silentFor(T0, 4);
    setCurl(0);
    runAt(T0 + 240);
    expect(journal()).toMatch(/answers HTTP again on port 18789 after 4 failed probe\(s\) over 240s — not restarting/);
    setCurl(28);
    silentFor(T0 + 300, 4); // a fresh run of failures: four is not five
    expect(restarts()).toEqual([]);
  });

  it("a gateway that answers slowly but answers is never restarted", () => {
    // The incident's 48 s DeepSeek 500s and the llama.cpp fallback live behind
    // the gateway's HTTP server, not in front of it: the probe still answers,
    // just not instantly.
    fs.writeFileSync(path.join(box, "curl-sleep"), "0.3");
    setCurl(0);
    for (let t = T0; t < T0 + 900; t += 60) runAt(t);
    expect(restarts()).toEqual([]);
    expect(journal()).toBe("");
  });

  it("retries within one run, so a single slow attempt is not a failed probe", () => {
    setCurl(28, 28, 0);
    runAt(T0, { CLAWBOX_WATCHDOG_PROBE_ATTEMPTS: "3" });
    expect(curlCalls()).toBe(3);
    expect(journal()).toBe("");
  });

  it("a restarted gateway (new invocation) starts the count again", () => {
    setCurl(28);
    silentFor(T0, 4);
    setUnit({ invocation: "inv-b", enteredAt: T0 + 200 });
    // Past the new invocation's grace: T0+200+300.
    silentFor(T0 + 520, 4);
    expect(restarts()).toEqual([]);
  });

  it("failures with a long gap between them are not consecutive", () => {
    setCurl(28);
    silentFor(T0, 4);
    // The timer did not run for ten minutes (an update held it, a stop came and went).
    silentFor(T0 + 780, 4);
    expect(restarts()).toEqual([]);
  });

  it("gives a freshly started gateway its start-up grace before it probes it", () => {
    setUnit({ enteredAt: T0 - 60 });
    setCurl(7);
    for (let t = T0; t < T0 + 240; t += 60) runAt(t);
    expect(curlCalls()).toBe(0);
    expect(journal()).toBe("");
  });

  it("caps restarts at two an hour, says so once, and restarts again once the hour has passed", () => {
    setCurl(28);
    let t = silentFor(T0, 5);
    expect(restarts()).toHaveLength(1);
    // The restarted gateway hangs again straight after its grace.
    setUnit({ invocation: "inv-b", enteredAt: t });
    t = silentFor(t + 300, 5);
    expect(restarts()).toHaveLength(2);
    setUnit({ invocation: "inv-c", enteredAt: t });
    t = silentFor(t + 300, 10);
    expect(restarts()).toHaveLength(2);
    const refusals = journal().split("\n").filter((l) => l.startsWith("NOT restarting"));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatch(/already restarted 2 time\(s\) in the last 3600s/);
    // Still silent, a minute at a time: the cap lets one more through once the
    // first restart is an hour old, and not a run before.
    let at = t;
    while (restarts().length < 3 && at < T0 + 5_000) {
      runAt(at);
      at += 60;
    }
    expect(restarts()).toHaveLength(3);
    expect(at - 60).toBeGreaterThanOrEqual(T0 + 240 + 3600);
    expect(at - 60).toBeLessThan(T0 + 240 + 3600 + 60);
  });

  it("does not count a restart systemd accepted but never ran (the unit stopped meanwhile)", () => {
    fs.writeFileSync(path.join(box, "restart-noop"), "");
    setCurl(28);
    silentFor(T0, 5);
    expect(restarts()).toHaveLength(1);
    expect(journal()).not.toMatch(/RESTARTING/);
    expect(journal()).toMatch(/nothing was restarted: it is active with no job queued/);
    expect(fs.readFileSync(path.join(runDir, "gateway-watchdog.restarts"), "utf-8").trim()).toBe("");
  });

  it.each([
    ["an empty invocation from a failed status query", "show-fails-once"],
    ["an empty job list from a failed job query", "list-jobs-fails-once"],
  ])("%s is not evidence of a restart, nor of none", (_, fault) => {
    fs.writeFileSync(path.join(box, "restart-noop"), "");
    fs.writeFileSync(path.join(box, fault), "");
    setCurl(28);
    silentFor(T0, 5);
    expect(journal()).not.toMatch(/RESTARTING/);
    expect(journal()).toMatch(/could not confirm it: systemctl did not answer afterwards/);
    expect(fs.readFileSync(path.join(runDir, "gateway-watchdog.restarts"), "utf-8").trim()).toBe("");
    // Unknown is not "nothing happened": the failed probes stay on record, so
    // the next silent run asks again at once.
    const record = fs.readFileSync(path.join(runDir, "gateway-watchdog.state"), "utf-8").trim().split(" ");
    expect(record[0]).toBe("inv-a");
    expect(record[3]).toBe("5");
    fs.rmSync(path.join(box, "restart-noop"));
    runAt(T0 + 300);
    expect(restarts()).toHaveLength(2);
    expect(journal()).toMatch(/RESTARTING clawbox-gateway\.service: no HTTP answer on port 18789 for 300s across 6 consecutive probes/);
  });

  it("withdraws the restart from the cap when systemd refuses it", () => {
    fs.writeFileSync(path.join(box, "try-restart-rc"), "1\n");
    setCurl(28);
    silentFor(T0, 5);
    expect(journal()).toMatch(/systemd refused the request/);
    expect(fs.readFileSync(path.join(runDir, "gateway-watchdog.restarts"), "utf-8").trim()).toBe("");
    fs.writeFileSync(path.join(box, "try-restart-rc"), "0\n");
    runAt(T0 + 300);
    expect(journal()).toMatch(/RESTARTING/);
  });
});

describe("gateway liveness watchdog — when it stands down", () => {
  /** Four failed probes on record, then the condition, then two more runs. */
  function interruptedBy(setup: () => void): void {
    setCurl(28);
    silentFor(T0, 4);
    setup();
    runAt(T0 + 240);
    runAt(T0 + 300);
  }

  it.each(["masked", "not-found"])("does nothing at all on a %s gateway unit (Hermes, no gateway)", (state) => {
    fs.writeFileSync(path.join(box, "load-state"), `${state}\n`);
    setCurl(7);
    for (let t = T0; t < T0 + 600; t += 60) runAt(t);
    expect(curlCalls()).toBe(0);
    expect(restarts()).toEqual([]);
    expect(journal()).toBe("");
  });

  it("stands down when systemctl cannot say whether the unit is loaded", () => {
    interruptedBy(() => fs.rmSync(path.join(box, "load-state")));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/systemctl did not answer for its load state — cleared 4 failed probe\(s\)/);
  });

  it.each([
    ["inactive", "dead"],
    ["deactivating", "stop-sigterm"],
    ["activating", "start-pre"],
    ["activating", "auto-restart"],
    ["failed", "failed"],
  ])("never touches a unit that is %s/%s — stopped on purpose, starting or restarting", (active, sub) => {
    interruptedBy(() => setUnit({ active, sub }));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(new RegExp(`it is ${active}/${sub}, not running`));
  });

  it("never touches a frozen gateway", () => {
    interruptedBy(() => setUnit({ freezer: "frozen" }));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/its cgroup is frozen/);
  });

  it("steps aside for a job already queued on the unit", () => {
    interruptedBy(() => fs.writeFileSync(path.join(box, "jobs"), "123 clawbox-gateway.service stop running\n"));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/a job is already queued/);
  });

  it("stands down while setup is not complete", () => {
    interruptedBy(() => setConfig({ setup_complete: false }));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/setup is not complete/);
  });

  it("stands down when data/config.json is missing, unparsable or not a plain file", () => {
    interruptedBy(() => setConfig(null));
    expect(journal()).toMatch(/data\/config\.json could not be read/);
    fs.writeFileSync(path.join(root, "data", "config.json"), "{not json");
    silentFor(T0 + 360, 6);
    const elsewhere = path.join(box, "elsewhere.json");
    fs.writeFileSync(elsewhere, JSON.stringify({ setup_complete: true }));
    fs.rmSync(path.join(root, "data", "config.json"));
    fs.symlinkSync(elsewhere, path.join(root, "data", "config.json"));
    silentFor(T0 + 800, 6);
    expect(restarts()).toEqual([]);
  });

  it("stands down while an update holds its lock, and judges again once the lock is hours stale", () => {
    const at = (ago: number) => new Date(Date.now() - ago * 1000).toISOString();
    interruptedBy(() =>
      setConfig({ setup_complete: true, update_in_progress: true, update_lock_holder: { pid: 1, at: at(60) } }),
    );
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/an update is in progress \(lock refreshed \d+s ago\)/);

    // An older build's lock with no holder record still counts as an update —
    // for two hours from when this boot first saw it, not for ever.
    setConfig({ setup_complete: true, update_in_progress: true });
    silentFor(T0 + 360, 6);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/its lock carries no usable time; seen for 0s/);
    silentFor(T0 + 360 + 7260, 5); // past the two hours, then the sustained window
    expect(restarts()).toHaveLength(1);
    restartsReset();

    // A holder dated hours ahead (a clock stepped back under it) is undatable too.
    fs.rmSync(path.join(runDir, "gateway-watchdog.update-seen"), { force: true });
    setConfig({ setup_complete: true, update_in_progress: true, update_lock_holder: { pid: 1, at: at(-3 * 3600) } });
    silentFor(T0 + 9000, 6);
    expect(restarts()).toEqual([]);

    // A lock last refreshed three hours ago belongs to a run that died.
    setConfig({ setup_complete: true, update_in_progress: true, update_lock_holder: { pid: 1, at: at(3 * 3600) } });
    silentFor(T0 + 9600, 5);
    expect(restarts()).toHaveLength(1);
    expect(journal()).toMatch(/a run that died; judging clawbox-gateway\.service anyway/);
  });

  it("stands down while any root step runs (post_update, harness_swap, edition_select…)", () => {
    interruptedBy(() =>
      fs.writeFileSync(path.join(box, "root-steps"), "clawbox-root-update@harness_swap.service loaded activating start start ClawBox Root Update Step\n"),
    );
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/a root step is running \(clawbox-root-update@harness_swap\.service\)/);
    // The root-step query is the template's instances, by state.
    const query = fs
      .readFileSync(path.join(box, "systemctl.log"), "utf-8")
      .split("\n")
      .find((l) => l.includes("list-units"));
    expect(query).toMatch(/clawbox-root-update@\*/);
    expect(query).toMatch(/--state=activating/);
  });

  it.each(["harness-swap.env", "edition-select.env"])("stands down for a fresh %s request, not a stale one", (file) => {
    const now = Math.floor(Date.now() / 1000);
    interruptedBy(() =>
      fs.writeFileSync(path.join(root, "data", file), `TARGET_EDITION=hermes\nREQUESTED_AT=${now - 30}\n`),
    );
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(new RegExp(`a harness change was requested \\(data/${file.replace(".", "\\.")}\\)`));
    fs.writeFileSync(path.join(root, "data", file), `TARGET_EDITION=hermes\nREQUESTED_AT=${now - 7200}\n`);
    silentFor(T0 + 360, 5);
    expect(restarts()).toHaveLength(1);
  });

  it.each([
    ["list-units-fails", /systemctl could not say whether a root step is running/],
    ["list-jobs-fails", /systemctl could not list the jobs queued for it/],
    ["environment-fails", /the port it listens on is unknown/],
  ])("stands down when systemctl cannot answer (%s) rather than read silence as all-clear", (file, said) => {
    interruptedBy(() => fs.writeFileSync(path.join(box, file), ""));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(said);
  });

  it("stands down under the gateway maintenance guard", () => {
    interruptedBy(() => fs.mkdirSync(path.join(box, "maintenance")));
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/maintenance guard is up/);
  });

  it("says a stand-down once when it begins and once when it ends, even with nothing counted", () => {
    setCurl(0);
    setConfig({ setup_complete: true, update_in_progress: true, update_lock_holder: { pid: 1, at: new Date().toISOString() } });
    for (let t = T0; t < T0 + 600; t += 60) runAt(t);
    setConfig({ setup_complete: true });
    for (let t = T0 + 600; t < T0 + 900; t += 60) runAt(t);
    const said = journal().split("\n").filter(Boolean);
    expect(said).toHaveLength(2);
    expect(said[0]).toMatch(/^Not judging clawbox-gateway\.service: an update is in progress/);
    expect(said[1]).toMatch(/^Judging clawbox-gateway\.service again \(stood down for: update\)/);
  });

  it("refuses to run without its guard rather than judge the unit some other way", () => {
    fs.rmSync(path.join(libexec, "gateway-unit-guard.sh"));
    setCurl(28);
    silentFor(T0, 6);
    expect(curlCalls()).toBe(0);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/gateway-unit-guard\.sh missing or unreadable/);
  });
});

/**
 * TASK-2938. An OpenClaw gateway that answers but has grown for days holds the
 * memory the memory embedder needs to wake (2,300 MB of MemAvailable), and every
 * memory search answers 502. The watchdog recycles such a gateway — only when
 * the box is short of memory, the gateway is the one holding it, it has been up
 * for hours, nobody is using the box, and it was not already recycled for memory
 * in the last twelve hours. /proc and the stores it reads are faked here.
 */
describe("gateway memory recycle — when the box is idle and the gateway holds the memory", () => {
  const MT = 30_000; // the unit has been up since 100 s: 29,900 s, past the six hours
  const MIN = 60_000;
  let proc: string;
  let state: string;

  function sqlite(file: string, sql: string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.rmSync(file, { force: true });
    const r = spawnSync(
      "python3",
      // WAL, as the gateway keeps its stores.
      ["-c", "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('PRAGMA journal_mode=WAL')\nc.executescript(sys.argv[2])\nc.commit()", file, sql],
      { encoding: "utf-8" },
    );
    expect(r.status, r.stderr).toBe(0);
  }

  /** MemAvailable, and the gateway's (PID 4242) RSS and swap, in MB. */
  function setMemory(m: { availMb?: number; rssMb?: number; swapMb?: number } = {}): void {
    fs.writeFileSync(
      path.join(proc, "meminfo"),
      `MemTotal:        7999000 kB\nMemFree:          300000 kB\nMemAvailable:    ${(m.availMb ?? 2000) * 1024} kB\n`,
    );
    fs.writeFileSync(
      path.join(proc, "4242", "status"),
      `Name:\topenclaw-gatewa\nVmRSS:\t ${(m.rssMb ?? 2400) * 1024} kB\nVmSwap:\t ${(m.swapMb ?? 100) * 1024} kB\n`,
    );
  }

  /** A process under the gateway (pid 4242), with its comm and argv. */
  function setChild(pid: number, comm: string, argv: string[]): void {
    fs.mkdirSync(path.join(proc, String(pid), "task", String(pid)), { recursive: true });
    fs.writeFileSync(path.join(proc, String(pid), "comm"), `${comm}\n`);
    fs.writeFileSync(path.join(proc, String(pid), "cmdline"), `${argv.join("\0")}\0`);
    fs.writeFileSync(path.join(proc, String(pid), "task", String(pid), "children"), "");
    const kids = path.join(proc, "4242", "task", "4242", "children");
    fs.writeFileSync(kids, `${fs.readFileSync(kids, "utf-8").trim()} ${pid}`.trim() + " ");
  }

  /** The last transcript write, minutes ago, and how many messages are queued. */
  function setTurns(lastMinAgo: number | null | string, queued = 0): void {
    const at = typeof lastMinAgo === "number" ? Date.now() - lastMinAgo * MIN : lastMinAgo === null ? "NULL" : `'${lastMinAgo}'`;
    const rows = [
      // A cron job's parent window that never wrote a transcript, and the one that did.
      "INSERT INTO session_windows VALUES ('cron-parent', NULL);",
      `INSERT INTO session_windows VALUES ('s1', ${at});`,
      // A finished input stays behind with a terminal state: it is not a queued one.
      "INSERT INTO session_pending_inputs VALUES (1, 'interrupted');",
      ...Array.from({ length: queued }, (_, i) => `INSERT INTO session_pending_inputs VALUES (${i + 2}, 'queued');`),
    ];
    sqlite(
      path.join(state, "agents", "main", "agent", "openclaw-agent.sqlite"),
      `CREATE TABLE session_windows (session_id TEXT, transcript_updated_at INTEGER);
       CREATE TABLE session_pending_inputs (seq INTEGER, state TEXT);
       ${rows.join("\n")}`,
    );
  }

  /** The cron store: each job's state, `due`/`ran` in minutes from now. */
  function setCron(jobs: { dueInMin?: number; running?: boolean; enabled?: boolean; extra?: Record<string, unknown> }[]): void {
    const values = jobs.map((j, i) => {
      const s: Record<string, unknown> = { lastRunAtMs: Date.now() - 20 * MIN, lastDurationMs: 6_737, ...j.extra };
      if (j.dueInMin !== undefined) s.nextRunAtMs = Date.now() + j.dueInMin * MIN;
      if (j.running) s.runningAtMs = Date.now() - MIN;
      return `('job-${i}', ${j.enabled === false ? 0 : 1}, '${JSON.stringify(s)}')`;
    });
    sqlite(
      path.join(state, "state", "openclaw.sqlite"),
      `CREATE TABLE cron_jobs (job_id TEXT, enabled INTEGER, state_json TEXT);
       ${values.length ? `INSERT INTO cron_jobs VALUES ${values.join(", ")};` : ""}`,
    );
  }

  function setRuns(runs: unknown[] | string): void {
    fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), typeof runs === "string" ? runs : JSON.stringify(runs));
  }

  /** One run that must write nothing to stderr — the unit's stderr is the journal too. */
  function quietAt(now: number, env: Record<string, string> = {}): void {
    const r = runAt(now, env);
    expect(r.stderr).toBe("");
  }

  function memoryRecycles(): string[] {
    return journal().split("\n").filter((l) => l.startsWith("RECYCLING"));
  }

  beforeEach(() => {
    proc = path.join(box, "proc");
    // The default the script derives from CLAWBOX_ROOT: the OpenClaw state
    // directory beside the checkout, in the clawbox user's home.
    state = path.join(box, ".openclaw");
    fs.mkdirSync(path.join(proc, "4242", "task", "4242"), { recursive: true });
    fs.writeFileSync(path.join(proc, "4242", "task", "4242", "children"), "");
    setMemory();
    // An idle box: the last turn 45 minutes ago, the heartbeat due in 25, a
    // Coding Agent run that finished yesterday, and the gateway's own workers.
    setTurns(45);
    setCron([{ dueInMin: 25 }, { dueInMin: 600 }, { dueInMin: 1, enabled: false }]);
    setRuns([{ id: "r1", status: "completed", startedAt: Date.now() - 1440 * MIN, completedAt: Date.now() - 1400 * MIN, lastActivityAt: Date.now() - 1400 * MIN }]);
    setChild(4300, "MainThread", ["/usr/bin/node", "/home/clawbox/.npm-global/lib/node_modules/openclaw/dist/process/spawn-broker/worker.js"]);
  });

  it("recycles once when every condition holds, and says why with the numbers", () => {
    quietAt(MT);
    expect(restarts()).toHaveLength(1);
    expect(restarts()[0]).toMatch(/--no-block --job-mode=fail try-restart clawbox-gateway\.service/);
    const said = journal().split("\n").filter(Boolean);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(
      /^RECYCLING clawbox-gateway\.service to free memory: MemAvailable 2000 MB \(under 2600\), gateway PID 4242 holds 2500 MB \(RSS 2400 \+ swap 100; at least 2000\), up 29900s, box idle for 45 min/,
    );
    // Its own cap, apart from the hang restarts'.
    expect(fs.existsSync(path.join(runDir, "gateway-watchdog.memory-recycled"))).toBe(true);
    expect(fs.existsSync(path.join(runDir, "gateway-watchdog.restarts"))).toBe(false);
  });

  it("writes nothing and restarts nothing on a box with memory to spare", () => {
    setMemory({ availMb: 3000 });
    for (let t = MT; t < MT + 600; t += 60) quietAt(t);
    // Judged (probed) every run, and quiet.
    expect(curlCalls()).toBe(10);
    expect(restarts()).toEqual([]);
    expect(journal()).toBe("");
  });

  it.each([
    ["the box short of memory but the gateway small (something else holds it)", () => setMemory({ rssMb: 1500, swapMb: 0 })],
    ["MemAvailable exactly at the threshold", () => setMemory({ availMb: 2600 })],
    ["a gateway up for less than six hours", () => setUnit({ enteredAt: MT - 6 * 3600 + 400 })],
    ["MemAvailable unreadable", () => fs.rmSync(path.join(proc, "meminfo"))],
  ])("is silent with %s", (_, setup) => {
    setup();
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(curlCalls()).toBe(5);
    expect(restarts()).toEqual([]);
    expect(journal()).toBe("");
  });

  it.each([
    ["a chat turn 5 minutes ago", () => setTurns(5), /the last activity was 5 min ago/],
    ["a chat message queued for its turn", () => setTurns(45, 1), /a chat message is queued for its turn/],
    ["a cron job or heartbeat running", () => setCron([{ dueInMin: 25, running: true }]), /a cron job or heartbeat is running/],
    ["a cron job due in 5 minutes", () => setCron([{ dueInMin: 25 }, { dueInMin: 5 }]), /a cron job or heartbeat is due in 4 min/],
    ["a cron job overdue", () => setCron([{ dueInMin: -3 }]), /a cron job or heartbeat is due in 0 min/],
    ["an active Coding Agent run", () => setRuns([{ id: "r2", status: "running", startedAt: Date.now() - 90 * MIN, lastActivityAt: Date.now() - 40 * MIN }]), /a Coding Agent run is active/],
    ["a queued Coding Agent run", () => setRuns([{ id: "r3", status: "queued", startedAt: Date.now() }]), /a Coding Agent run is active/],
    ["a Coding Agent run that finished 10 minutes ago", () => setRuns([{ id: "r4", status: "completed", startedAt: Date.now() - 60 * MIN, completedAt: Date.now() - 10 * MIN, lastActivityAt: Date.now() - 10 * MIN }]), /the last activity was 10 min ago/],
    ["a claude process under the gateway", () => setChild(5000, "MainThread", ["/usr/bin/node", "/home/clawbox/.npm-global/bin/claude", "-p"]), /a claude or codex process runs under the gateway/],
    ["a codex process under the gateway", () => setChild(5001, "codex", ["codex", "exec"]), /a claude or codex process runs under the gateway/],
    [
      "a claude process whose threads are going",
      () => {
        setChild(5002, "claude", ["claude"]);
        fs.rmSync(path.join(proc, "5002", "task"), { recursive: true });
      },
      /a claude or codex process runs under the gateway/,
    ],
  ])("waits while the box is busy: %s", (_, setup, reason) => {
    setup();
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(restarts()).toEqual([]);
    // Said once, not once a minute.
    const said = journal().split("\n").filter(Boolean);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^Waiting to recycle clawbox-gateway\.service for memory \(MemAvailable 2000 MB/);
    expect(said[0]).toMatch(reason);
  });

  it.each([
    ["no agent database", () => fs.rmSync(path.join(state, "agents"), { recursive: true }), /no OpenClaw agent database to read/],
    ["an agent database that is not one", () => fs.writeFileSync(path.join(state, "agents", "main", "agent", "openclaw-agent.sqlite"), "garbage"), /an OpenClaw agent database could not be read/],
    ["an agent database whose turns table is damaged", () => {
      // In place, the other table kept; Python, because Node's SQLite refuses to edit the schema.
      const r = spawnSync("python3", [
        "-c",
        "import sqlite3, sys\nc = sqlite3.connect(sys.argv[1])\nc.execute('PRAGMA writable_schema = ON')\nprint(c.execute(\"UPDATE sqlite_master SET sql = 'CREATE TABLE session_windows (' WHERE name = 'session_windows'\").rowcount)\nc.commit()",
        path.join(state, "agents", "main", "agent", "openclaw-agent.sqlite"),
      ], { encoding: "utf-8" });
      expect(r.stdout.trim(), r.stderr).toBe("1");
    }, /an OpenClaw agent database could not be read/],
    ["no cron store", () => fs.rmSync(path.join(state, "state"), { recursive: true }), /the OpenClaw cron store could not be read/],
    ["a cron store of another shape", () => sqlite(path.join(state, "state", "openclaw.sqlite"), "CREATE TABLE jobs (x TEXT);"), /the OpenClaw cron store could not be read/],
    ["a Coding Agent run list that is not JSON", () => setRuns("{not json"), /the Coding Agent run list could not be read/],
    ["a Coding Agent run list that is not a list", () => setRuns('{"runs": []}'), /the Coding Agent run list could not be read/],
    ["the gateway's processes unreadable", () => fs.rmSync(path.join(proc, "4242", "task"), { recursive: true }), /the gateway's processes could not be listed/],
    ["no OpenClaw state directory", () => fs.rmSync(state, { recursive: true }), /the OpenClaw state directory could not be read/],
    ["a transcript time that is not a number", () => setTurns("yesterday"), /an OpenClaw agent database could not be read/],
    ["a cron time that is not a number", () => setCron([{ dueInMin: 25, extra: { runningAtMs: "now" } }]), /the OpenClaw cron store could not be read/],
    ["a Coding Agent run time that is not a number", () => setRuns([{ id: "r5", status: "completed", startedAt: 1, lastActivityAt: "late" }]), /the Coding Agent run list could not be read/],
    ["a Coding Agent run that is not a record", () => setRuns(["r6"]), /the Coding Agent run list could not be read/],
    ["an empty Coding Agent run record", () => setRuns([{}]), /the Coding Agent run list could not be read/],
    ["a Coding Agent run without a status", () => setRuns([{ id: "r7", startedAt: Date.now() - 1440 * MIN }]), /the Coding Agent run list could not be read/],
    ["a Coding Agent run with a status it does not know", () => setRuns([{ id: "r8", status: "starting", startedAt: Date.now() - 1440 * MIN }]), /the Coding Agent run list could not be read/],
    ["a Coding Agent run without its start time", () => setRuns([{ id: "r9", status: "completed", completedAt: Date.now() - 1400 * MIN }]), /the Coding Agent run list could not be read/],
  ])("fails closed — a signal it cannot read is busy: %s", (_, setup, reason) => {
    setup();
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(reason);
  });

  it.each(RUN_STATUSES.filter((s) => s !== "running" && s !== "queued"))("a Coding Agent run that is %s long since is not activity", (status) => {
    setRuns([{ id: "r10", status, startedAt: Date.now() - 1440 * MIN }]);
    quietAt(MT);
    expect(memoryRecycles()).toHaveLength(1);
  });

  it("a Coding Agent run that started 10 minutes ago counts as activity", () => {
    setRuns([{ id: "r11", status: "paused", startedAt: Date.now() - 10 * MIN }]);
    quietAt(MT);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/the last activity was 10 min ago/);
  });

  // Every agent's database is read, the main one's included: one more agent
  // that has its own, an agent without one yet and a stray file beside them.
  function secondAgent(lastMinAgo: number): void {
    sqlite(
      path.join(state, "agents", "helper", "agent", "openclaw-agent.sqlite"),
      `CREATE TABLE session_windows (session_id TEXT, transcript_updated_at INTEGER);
       CREATE TABLE session_pending_inputs (seq INTEGER, state TEXT);
       INSERT INTO session_windows VALUES ('h1', ${Date.now() - lastMinAgo * MIN});`,
    );
    fs.mkdirSync(path.join(state, "agents", "fresh", "agent"), { recursive: true });
    fs.writeFileSync(path.join(state, "agents", "notes.txt"), "");
  }

  it("reads every agent's database: idle ones are eligible", () => {
    secondAgent(50);
    quietAt(MT);
    expect(memoryRecycles()).toHaveLength(1);
    expect(memoryRecycles()[0]).toMatch(/box idle for 45 min/);
  });

  // As agent schema 48's `->>` index is to the box's Python (SQLite 3.37): the digit
  // separator needs SQLite 3.46.
  it("reads an agent database whose schema has an index this Python's SQLite cannot parse", () => {
    const db = new DatabaseSync(path.join(state, "agents", "main", "agent", "openclaw-agent.sqlite"));
    db.exec("CREATE INDEX newer ON session_windows(session_id) WHERE transcript_updated_at > 1_000");
    db.close();
    quietAt(MT);
    expect(memoryRecycles()[0]).toMatch(/box idle for 45 min/);
  });

  it("reads every agent's database: a recent turn on another agent is activity", () => {
    secondAgent(5);
    quietAt(MT);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/the last activity was 5 min ago/);
  });

  // Root reads every directory, so a mode cannot make one unsearchable for it.
  it.skipIf(process.getuid?.() === 0)("fails closed on an agent directory it cannot search, though another agent's database reads", () => {
    secondAgent(50);
    const helper = path.join(state, "agents", "helper");
    fs.chmodSync(helper, 0o600);
    try {
      for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    } finally {
      fs.chmodSync(helper, 0o755);
    }
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/an OpenClaw agent directory could not be searched/);
  });

  // An agent the config keeps outside the default tree (agents.entries.<id>.agentDir),
  // its database at <agentDir>/openclaw-agent.sqlite, the config where the
  // gateway reads it: openclaw.json in the state directory.
  function externalAgent(lastMinAgo: number, queued = 0, agentDir?: string): string {
    const dir = path.join(box, "elsewhere", "ext-agent");
    sqlite(
      path.join(dir, "openclaw-agent.sqlite"),
      `CREATE TABLE session_windows (session_id TEXT, transcript_updated_at INTEGER);
       CREATE TABLE session_pending_inputs (seq INTEGER, state TEXT);
       INSERT INTO session_windows VALUES ('e1', ${Date.now() - lastMinAgo * MIN});
       ${Array.from({ length: queued }, (_, i) => `INSERT INTO session_pending_inputs VALUES (${i + 1}, 'queued');`).join("\n")}`,
    );
    fs.writeFileSync(
      path.join(state, "openclaw.json"),
      JSON.stringify({ agents: { entries: { main: {}, ext: { agentDir: agentDir ?? dir } } } }),
    );
    return dir;
  }

  function waitsFor(reason: RegExp): void {
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(restarts()).toEqual([]);
    const said = journal().split("\n").filter(Boolean);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^Waiting to recycle clawbox-gateway\.service for memory/);
    expect(said[0]).toMatch(reason);
  }

  it("an agent the config keeps elsewhere: a turn 5 minutes ago is activity", () => {
    externalAgent(5);
    waitsFor(/the last activity was 5 min ago/);
  });

  it("an agent the config keeps elsewhere: a message queued for its turn is activity", () => {
    externalAgent(50, 1);
    waitsFor(/a chat message is queued for its turn/);
  });

  it("an agent the config keeps elsewhere: quiet, the box recycles", () => {
    externalAgent(50);
    quietAt(MT);
    expect(memoryRecycles()).toHaveLength(1);
    expect(memoryRecycles()[0]).toMatch(/box idle for 45 min/);
  });

  it("an agentDir under \"~\" is under the state owner's home", () => {
    const target = path.join(box, "elsewhere", "ext-agent");
    externalAgent(5, 0, `~/${path.relative(os.userInfo().homedir, target)}`);
    waitsFor(/the last activity was 5 min ago/);
  });

  it("fails closed on a config that is there and cannot be parsed", () => {
    fs.writeFileSync(path.join(state, "openclaw.json"), "{ agents: ");
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/the OpenClaw config could not be read/);
  });

  it.skipIf(process.getuid?.() === 0)("fails closed on a configured agent directory it cannot search", () => {
    const dir = externalAgent(50);
    fs.chmodSync(dir, 0o600);
    try {
      for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/an OpenClaw agent directory could not be searched/);
  });

  it("fails closed on a transcript time that is not in milliseconds", () => {
    sqlite(
      path.join(state, "agents", "main", "agent", "openclaw-agent.sqlite"),
      `CREATE TABLE session_windows (session_id TEXT, transcript_updated_at INTEGER);
       CREATE TABLE session_pending_inputs (seq INTEGER, state TEXT);
       INSERT INTO session_windows VALUES ('s1', ${Math.floor(Date.now() / 1000) - 45 * 60});`,
    );
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(restarts()).toEqual([]);
    expect(journal()).toMatch(/an OpenClaw agent database could not be read/);
  });

  it("a box with no Coding Agent run list at all has no runs (a box that never ran one)", () => {
    fs.rmSync(path.join(root, "data", "coding-agent-runs.json"));
    quietAt(MT);
    expect(memoryRecycles()).toHaveLength(1);
  });

  it("recycles once the box goes idle after waiting, and says so", () => {
    setCron([{ dueInMin: 5 }]);
    for (let t = MT; t < MT + 300; t += 60) quietAt(t);
    expect(restarts()).toEqual([]);
    setCron([{ dueInMin: 28 }]);
    quietAt(MT + 300);
    expect(restarts()).toHaveLength(1);
    expect(memoryRecycles()).toHaveLength(1);
  });

  it("recycles at most once per twelve hours, says the refusal once, and again once the window has passed", () => {
    quietAt(MT);
    expect(restarts()).toHaveLength(1);
    // The new gateway, still short of memory past its own uptime floor.
    setUnit({ invocation: "inv-b", enteredAt: MT });
    const env = { CLAWBOX_WATCHDOG_MEM_MIN_UPTIME: "60" };
    for (let t = MT + 300; t < MT + 900; t += 60) quietAt(t, env);
    expect(restarts()).toHaveLength(1);
    const refusals = journal().split("\n").filter((l) => l.startsWith("NOT recycling"));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatch(/already recycled for memory 300s ago, and at most once per 43200s/);
    // A run before the twelve hours is still refused; the first one after is not.
    quietAt(MT + 43_200 - 60, env);
    expect(restarts()).toHaveLength(1);
    quietAt(MT + 43_200, env);
    expect(restarts()).toHaveLength(2);
    expect(memoryRecycles()).toHaveLength(2);
  });

  it("its cap is its own: a hung gateway right after a memory recycle is still restarted", () => {
    quietAt(MT);
    expect(restarts()).toHaveLength(1);
    setUnit({ invocation: "inv-b", enteredAt: MT });
    setCurl(28);
    silentFor(MT + 300, 5);
    expect(restarts()).toHaveLength(2);
    expect(journal()).toMatch(/RESTARTING clawbox-gateway\.service: no HTTP answer/);
  });

  it("leaves a hung gateway to the hang path: no memory recycle without an answer", () => {
    setCurl(28);
    silentFor(MT, 4);
    expect(restarts()).toEqual([]);
    expect(memoryRecycles()).toEqual([]);
    expect(journal()).toMatch(/failed probe 4/);
  });

  it("every threshold can be moved from the unit's environment", () => {
    setMemory({ availMb: 5000, rssMb: 900, swapMb: 0 });
    setUnit({ enteredAt: MT - 400 });
    setTurns(3);
    setCron([{ dueInMin: 3 }]);
    const env = {
      CLAWBOX_WATCHDOG_MEM_AVAILABLE_MB: "99999",
      CLAWBOX_WATCHDOG_MEM_GATEWAY_MB: "500",
      CLAWBOX_WATCHDOG_MEM_MIN_UPTIME: "1",
      CLAWBOX_WATCHDOG_IDLE_FOR: "120",
      CLAWBOX_WATCHDOG_CRON_LOOKAHEAD: "60",
    };
    quietAt(MT, env);
    expect(memoryRecycles()).toHaveLength(1);
    expect(memoryRecycles()[0]).toMatch(/MemAvailable 5000 MB \(under 99999\), gateway PID 4242 holds 900 MB .*at least 500\), up 400s, box idle for 3 min/);
    // And a window shorter than the default lets the next one through sooner.
    setUnit({ invocation: "inv-b", enteredAt: MT });
    quietAt(MT + 600, { ...env, CLAWBOX_WATCHDOG_MEM_RECYCLE_WINDOW: "500" });
    expect(memoryRecycles()).toHaveLength(2);
  });

  it("withdraws the recycle from its cap when systemd refuses it", () => {
    fs.writeFileSync(path.join(box, "try-restart-rc"), "1\n");
    quietAt(MT);
    expect(memoryRecycles()).toEqual([]);
    expect(journal()).toMatch(/Wanted to recycle clawbox-gateway\.service for memory .* but no restart happened/);
    expect(fs.existsSync(path.join(runDir, "gateway-watchdog.memory-recycled"))).toBe(false);
    fs.writeFileSync(path.join(box, "try-restart-rc"), "0\n");
    quietAt(MT + 60);
    expect(memoryRecycles()).toHaveLength(1);
  });

  it.each([
    ["its status query failed", "show-fails-once"],
    ["its job query failed (a queued restart is not seen)", "list-jobs-fails-once"],
  ])("keeps a recycle on its cap when systemd accepted it but could not say what became of it: %s", (_, fault) => {
    fs.writeFileSync(path.join(box, "restart-noop"), "");
    fs.writeFileSync(path.join(box, fault), "");
    quietAt(MT);
    expect(memoryRecycles()).toEqual([]);
    expect(journal()).toMatch(/could not confirm it: systemctl did not answer afterwards — counted against the cap/);
    expect(fs.existsSync(path.join(runDir, "gateway-watchdog.memory-recycled"))).toBe(true);
    fs.rmSync(path.join(box, "restart-noop"));
    quietAt(MT + 60);
    expect(restarts()).toHaveLength(1);
    expect(journal()).toMatch(/NOT recycling clawbox-gateway\.service for memory .*already recycled for memory 60s ago/);
  });

  it.each([
    ["the maintenance guard", () => fs.mkdirSync(path.join(box, "maintenance")), /maintenance guard is up/],
    ["an update in progress", () => setConfig({ setup_complete: true, update_in_progress: true, update_lock_holder: { pid: 1, at: new Date().toISOString() } }), /an update is in progress/],
    ["a root step running", () => fs.writeFileSync(path.join(box, "root-steps"), "clawbox-root-update@post_update.service loaded activating start start ClawBox Root Update Step\n"), /a root step is running/],
    ["a fresh harness swap request", () => fs.writeFileSync(path.join(root, "data", "harness-swap.env"), `TARGET_EDITION=hermes\nREQUESTED_AT=${Math.floor(Date.now() / 1000) - 30}\n`), /a harness change was requested/],
    ["setup not complete", () => setConfig({ setup_complete: false }), /setup is not complete/],
    ["a unit that is stopping", () => setUnit({ active: "deactivating", sub: "stop-sigterm" }), /not running/],
  ])("the stand-downs still win: %s", (_, setup, said) => {
    setup();
    for (let t = MT; t < MT + 300; t += 60) runAt(t);
    expect(restarts()).toEqual([]);
    expect(memoryRecycles()).toEqual([]);
    expect(journal()).toMatch(said);
  });

  it("does nothing at all on a Hermes box (the gateway unit masked)", () => {
    fs.writeFileSync(path.join(box, "load-state"), "masked\n");
    for (let t = MT; t < MT + 300; t += 60) runAt(t);
    expect(restarts()).toEqual([]);
    expect(journal()).toBe("");
  });
});
