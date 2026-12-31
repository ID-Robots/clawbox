/**
 * A coding run's own transient systemd scope — what makes a run outlive the web
 * server that started it.
 *
 * Until this module existed every run was a plain child of `clawbox-setup`, so
 * the `systemctl restart` at the end of an in-app update (or a crash, or an OOM
 * kill of the service) took the whole cgroup with it and a forty-minute run
 * died at minute thirty-nine with "The ClawBox web server restarted while this
 * run was in progress". `systemd-run --user --scope` moves the harness into a
 * cgroup of its OWN — `/user.slice/…/clawbox-run-<id>.scope`, outside the
 * service's — before exec'ing it, so stopping the service reaches nothing but
 * the web server.
 *
 * `--scope` rather than `--service` on purpose: systemd-run exec's the command
 * in its own process, so the pid the web server gets back IS the harness's pid
 * (the process group leader, which is what `CodingRun.pgid` records and what
 * the Kill button signals), stdio is inherited rather than journalled, and the
 * working directory is the one `spawn` was given.
 *
 * Everything here is best-effort by design. A box whose clawbox user has no
 * systemd user manager — no `loginctl enable-linger`, no `/run/user/<uid>` —
 * cannot have this, and refusing to run at all there would be far worse than
 * running the way the device always has. `probeSystemdRun()` is what readiness
 * reports and what the spawn path asks; when it says no, the run is a plain
 * child again and says so.
 */
import { execFile } from "child_process";
import fs from "fs";
import path from "./runtime-path";
import { promisify } from "util";
import { runMemoryLimits } from "@/lib/box-memory-policy";

const execFileAsync = promisify(execFile);

/** Every unit this module is ever allowed to name, and the shape it must have. */
export const RUN_UNIT_PREFIX = "clawbox-run-";

/**
 * The memory the box will let one run have. MemoryHigh is the point where the
 * kernel starts reclaiming hard and the run merely slows down, MemoryMax the
 * wall where it is killed. Together they are what stops one runaway harness
 * from taking the desktop, the gateway and the web server down with it — the
 * failure mode this device actually sees.
 *
 * Both are a SHARE of this box's RAM, not a literal: 8 GB boards, 16 GB
 * laptops and 128 GB Sparks ship the same image. See `box-memory-policy.ts`.
 */
const RUN_LIMITS = runMemoryLimits();
export const RUN_MEMORY_HIGH = RUN_LIMITS.high;
export const RUN_MEMORY_MAX = RUN_LIMITS.max;

/**
 * The CPU and disk share one run gets, against the default 100 every other
 * unit has — the desktop's session, the web server, the gateway. A WEIGHT, not
 * a quota: it only bites under contention, so a lone run on an idle box still
 * gets every core, while a team pushing the load past the core count yields
 * to the things the owner is looking at (a team once drove a 4-core/8-thread
 * laptop to load 27 and the desktop stopped repainting). See
 * `coding-run-cpu.ts` for the other half, the budget a run is told to keep to.
 *
 * `IOWeight` only takes effect where the user manager has the `io` controller
 * delegated, which stock systemd does not do; systemd accepts the property
 * either way. `RUN_NICE` is what reaches the disk there too: the kernel's I/O
 * schedulers derive a process's best-effort I/O priority from its nice level.
 */
export const RUN_CPU_WEIGHT = 20;
export const RUN_IO_WEIGHT = 20;
export const RUN_NICE = 10;

/** A run id as it may appear in a unit name: the generator's own alphabet. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** How long a systemd question is given before it counts as unanswered. */
const SYSTEMD_TIMEOUT_MS = 5_000;
/** The same for `systemd-run --version`, which a start waits for once. */
const VERSION_TIMEOUT_MS = 2_000;
/** The first systemd whose `systemd-run` knows `--expand-environment`. */
const EXPAND_ENVIRONMENT_SINCE = 254;
/** How long a probe answer is reused. It costs two `stat`s, so this is only to
 *  keep a tight polling loop off the filesystem. */
const PROBE_TTL_MS = 30_000;
/**
 * How long a scope refusal the box LEARNED from a real spawn is remembered.
 *
 * Long, because the thing it records does not come and go — a user manager that
 * will not create a scope needs an operator — but not for ever, so a box that
 * has just been given `enable-linger` comes back on its own.
 */
const REFUSAL_TTL_MS = 30 * 60_000;

/**
 * A scope unit name, or null when the token is not something this module will
 * put on a command line.
 *
 * Rebuilt from a validated token rather than escaped: a unit name reaches
 * `systemctl stop`, and the one rule that cannot be got wrong is that nothing
 * but the generator's own alphabet ever gets there.
 *
 * The caller passes the run id with a per-SPAWN suffix, not the bare id: one
 * record can spawn more than once (the transient-failure retry, a completion
 * attempt, a resume) and a scope systemd has not finished collecting yet would
 * refuse the name. The chosen name is persisted on the record, so nothing has to
 * derive it twice.
 */
export function runScopeUnit(token: string): string | null {
  if (typeof token !== "string" || !RUN_ID.test(token)) return null;
  return `${RUN_UNIT_PREFIX}${token}.scope`;
}

/** Is this a unit name this module produced? The gate on anything read back off disk. */
export function isRunScopeUnit(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith(RUN_UNIT_PREFIX) || !value.endsWith(".scope")) return false;
  return RUN_ID.test(value.slice(RUN_UNIT_PREFIX.length, -".scope".length));
}

/**
 * Hands the command to the program as it was written. Without it systemd-run
 * replaces `$NAME` and `${NAME}` in a scope's command from systemd 258 on, so a
 * run's instructions and an app's start command arrived changed.
 */
export const KEEP_TEXT_OPTION = "--expand-environment=no";

/**
 * `systemd-run`'s own prefix, in front of whatever the caller was going to
 * spawn. Pure and exported for the contract test: the capability drop
 * (`buildSpawnArgv`) has to stay intact on the far side of the `--`, because
 * that prefix is a security boundary and this one is only a cgroup.
 * `keepsText` is `systemdRunKeepsText()`'s answer for this systemd-run.
 */
export function buildScopeArgv(
  systemdRunPath: string,
  unit: string,
  bin: string,
  argv: readonly string[],
  keepsText = false,
): { bin: string; argv: string[] } {
  return {
    bin: systemdRunPath,
    argv: [
      "--user",
      "--scope",
      `--unit=${unit.replace(/\.scope$/, "")}`,
      "--collect",
      // Without it systemd-run writes "Running scope as unit …" to the run's
      // stderr, which is the text the box shows the owner when a run dies
      // without a result.
      "--quiet",
      "-p",
      `MemoryHigh=${RUN_MEMORY_HIGH}`,
      "-p",
      `MemoryMax=${RUN_MEMORY_MAX}`,
      "-p",
      `CPUWeight=${RUN_CPU_WEIGHT}`,
      "-p",
      `IOWeight=${RUN_IO_WEIGHT}`,
      // A scope has no Nice= property (it is an exec setting); systemd-run sets
      // the priority on its own process before exec'ing the harness, so every
      // child the run forks inherits it.
      `--nice=${RUN_NICE}`,
      ...(keepsText ? [KEEP_TEXT_OPTION] : []),
      "--",
      bin,
      ...argv,
    ],
  };
}

/**
 * The two variables a `--user` call needs when it comes from a SYSTEM service.
 *
 * Derived rather than inherited: the run's environment is deliberately built
 * from nothing (see `buildRunEnv`), and `/run/user/<uid>` is the only thing
 * systemd-run needs to find the user bus — it composes the bus address from it
 * when `DBUS_SESSION_BUS_ADDRESS` is unset. PATH is here because Node resolves
 * the binary we hand it out of the env we hand it, and a run's PATH is a fixed
 * appliance list that need not have systemd in it.
 */
export function scopeEnv(base: Record<string, string> = {}): Record<string, string> {
  return {
    ...base,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`,
  };
}

function toolSearchPath(): string {
  const fromEnv = process.env.PATH;
  if (typeof fromEnv === "string" && fromEnv.trim()) return fromEnv;
  return "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
}

/**
 * Where `systemd-run` / `systemctl` actually are.
 *
 * The web server's own PATH, which on this appliance is systemd's default and
 * root-owned throughout; the absolute fallback is what a stripped environment
 * gets. Resolved rather than hardcoded so a test can put a shim in front.
 */
export async function findSystemdTool(binary: "systemd-run" | "systemctl" | "nice" | "ionice"): Promise<string | null> {
  for (const dir of toolSearchPath().split(":")) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    try {
      const stat = await fs.promises.stat(candidate);
      if (!stat.isFile()) continue;
      await fs.promises.access(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // next directory
    }
  }
  return null;
}

export interface SystemdRunProbe {
  /** Can this box put a run in its own scope right now? */
  available: boolean;
  /** Where systemd-run is, when it is usable. */
  path: string | null;
  /** Why not, in the owner's words. Null when it works. */
  detail: string | null;
}

const NO_SYSTEMD_RUN =
  "systemd-run is not installed, so a coding run is an ordinary child of the web server and does not survive a restart.";
const NO_USER_MANAGER =
  "This user has no systemd user manager (no session bus under its runtime directory), so a coding run is an ordinary child of the web server and does not survive a restart. `loginctl enable-linger` is what gives it one.";

/** The user bus a `--user` call needs. Its absence IS the failure being probed. */
function userBusSocket(): string {
  return path.join(scopeEnv().XDG_RUNTIME_DIR, "bus");
}

let probeCache: { at: number; value: SystemdRunProbe } | null = null;
let probeInFlight: Promise<SystemdRunProbe> | null = null;
/** What a real spawn taught us, which no probe can find out on its own. */
let refusal: { at: number; detail: string } | null = null;

/**
 * Can this box put a run in a scope of its own?
 *
 * TWO FACTS, and deliberately no spawn. `systemd-run` has to be installed, and
 * this user has to have a systemd user manager — which is what
 * `$XDG_RUNTIME_DIR/bus` being a socket says, and whose absence (no
 * `loginctl enable-linger`, no session) is the failure this is about.
 *
 * It used to create a throwaway scope around `true`, which proved more and cost
 * too much for what readiness is: a journal line per probe on a box whose app
 * polls readiness while its window is open, and — the reason it had to go — a
 * spawn on a path several route handlers reach with `child_process` mocked, where
 * it hung until its own deadline. A readiness probe may not be able to hang the
 * request that asks for it.
 *
 * What the two facts do NOT prove is that systemd will accept the scope (a
 * refused resource-control property, a name still being collected). That is
 * learned from the real thing instead: `noteScopeRefused` records a spawn that
 * systemd turned away and this answers `false` for half an hour afterwards, and
 * `noteScopeWorked` clears it the moment one actually runs.
 */
export async function probeSystemdRun(): Promise<SystemdRunProbe> {
  const now = Date.now();
  if (refusal && now - refusal.at < REFUSAL_TTL_MS) {
    return { available: false, path: null, detail: refusal.detail };
  }
  if (probeCache && now - probeCache.at < PROBE_TTL_MS) return probeCache.value;
  if (probeInFlight) return probeInFlight;
  probeInFlight = (async (): Promise<SystemdRunProbe> => {
    const binary = await findSystemdTool("systemd-run");
    if (!binary) return { available: false, path: null, detail: NO_SYSTEMD_RUN };
    try {
      const stat = await fs.promises.stat(userBusSocket());
      if (!stat.isSocket()) return { available: false, path: null, detail: NO_USER_MANAGER };
    } catch {
      return { available: false, path: null, detail: NO_USER_MANAGER };
    }
    return { available: true, path: binary, detail: null };
  })();
  try {
    const value = await probeInFlight;
    probeCache = { at: Date.now(), value };
    return value;
  } finally {
    probeInFlight = null;
  }
}

let keepsTextAnswer: Promise<boolean | null> | null = null;
/** What the last readable version said; null before there was one. */
let keepsTextKnown: boolean | null = null;

/**
 * Does this systemd-run know `KEEP_TEXT_OPTION`? An older one refuses an option
 * it does not know, so anything but a readable, new enough version is a no.
 *
 * Asked where something is about to START in a scope, never by
 * `probeSystemdRun`: this is a spawn, and readiness may not wait for one. The
 * answer holds for the life of the server process; a question that failed or ran
 * out of time is not an answer, and the next start asks again.
 */
export async function systemdRunKeepsText(systemdRunPath: string): Promise<boolean> {
  const asked = (keepsTextAnswer ??= askKeepsText(systemdRunPath));
  const answer = await asked;
  if (answer !== null) keepsTextKnown = answer;
  else if (keepsTextAnswer === asked) keepsTextAnswer = null;
  return answer === true;
}

/**
 * The same for a run's own start, which may not wait: a restart asks the AI lock
 * right before it spawns. It goes by the last readable version, and where there
 * is none yet it asks in the background, so the run's next start has it.
 */
export function systemdRunKeepsTextNow(systemdRunPath: string): boolean {
  if (keepsTextKnown === null) void systemdRunKeepsText(systemdRunPath);
  return keepsTextKnown === true;
}

function askKeepsText(systemdRunPath: string): Promise<boolean | null> {
  const asked = execFileAsync(systemdRunPath, ["--version"], { timeout: VERSION_TIMEOUT_MS, killSignal: "SIGKILL" })
    .then(({ stdout }) => Number(/^systemd (\d+)/.exec(stdout)?.[1] ?? 0) >= EXPAND_ENVIRONMENT_SINCE)
    .catch(() => null);
  // A limit of our own beside execFile's, which only ends the wait once the
  // killed process has closed.
  const late = new Promise<null>((resolve) => { setTimeout(() => resolve(null), VERSION_TIMEOUT_MS).unref(); });
  return Promise.race([asked, late]);
}

/** Does this read like systemd turning a transient unit away, rather than the harness failing? */
export const SCOPE_REFUSED = /Failed to (connect to bus|start transient|create bus)|transient scope unit|Interactive authentication required|Unit .* already exists/i;

/**
 * Remember that systemd turned a real spawn away.
 *
 * The one thing the probe cannot find out by looking, and the reason it does not
 * have to: the box learns it from the spawn that failed, reports it as readiness
 * for half an hour, and runs directly meanwhile.
 *
 * systemd's own words are kept rather than replaced with a generic sentence —
 * "Failed to connect to bus" and "Interactive authentication required" need
 * different answers from the operator, and this is the only place either is said.
 */
export function noteScopeRefused(stderr: string): void {
  const line = (stderr || "").replace(/\s+/g, " ").trim().slice(0, 300);
  refusal = {
    at: Date.now(),
    detail: line
      ? `systemd refused a scope for a coding run, so runs are ordinary children of the web server and do not survive a restart: ${line}`
      : "systemd refused a scope for a coding run, so runs are ordinary children of the web server and do not survive a restart.",
  };
  probeCache = null;
}

/** A scope demonstrably works: forget any refusal, whatever it once said. */
export function noteScopeWorked(): void {
  refusal = null;
}

/** Forget the cached probe and anything learned. Test hook, and what a swapped environment needs. */
export function _resetSystemdRunProbeForTests(): void {
  probeCache = null;
  probeInFlight = null;
  refusal = null;
  keepsTextAnswer = null;
  keepsTextKnown = null;
}

/**
 * Is that scope still running? TRI-STATE, and the null matters: "systemd could
 * not be asked" is not "the run is gone", and reading it as gone would settle a
 * live run as lost every time the bus hiccuped.
 */
export async function unitActive(unit: string): Promise<boolean | null> {
  if (!isRunScopeUnit(unit)) return false;
  const binary = await findSystemdTool("systemctl");
  if (!binary) return null;
  try {
    const { stdout } = await execFileAsync(binary, ["--user", "is-active", unit], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    return readActive(stdout);
  } catch (err) {
    // `is-active` exits non-zero for every state but active and still prints
    // the word — "inactive", "failed", "unknown" — so a failure with usable
    // stdout is a real answer. Only silence is silence.
    const out = (err as { stdout?: string } | null)?.stdout;
    if (typeof out === "string" && out.trim()) return readActive(out);
    return null;
  }
}

/**
 * The live scope of a run whose record never got to NAME it: systemd's own
 * list of `clawbox-run-<runId>-*.scope`, the newest one still up. A record is
 * written "running" before its spawn, and a web server that went before the
 * unit reached the disk left a run alive in its scope with nothing on record
 * to find it by (reconcileAfterRestart). TRI-STATE, like `unitActive`: null
 * when systemd says there is none, undefined when it could not be asked —
 * "could not look" must never be read as "it is gone".
 */
export async function findRunScopeUnit(runId: string): Promise<string | null | undefined> {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  const binary = await findSystemdTool("systemctl");
  if (!binary) return undefined;
  const prefix = `${RUN_UNIT_PREFIX}${runId}-`;
  try {
    const { stdout } = await execFileAsync(binary, ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", `${prefix}*.scope`], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    // `UNIT LOAD ACTIVE SUB DESCRIPTION`, one per line. The token after the run
    // id is the spawn's time in base 36, so the greatest name is the newest.
    const up = stdout.split("\n")
      .map((line) => line.trim().split(/\s+/))
      .filter(([unit, , active]) => isRunScopeUnit(unit) && unit.startsWith(prefix) && readActive(active ?? ""))
      .map(([unit]) => unit)
      .sort();
    return up.length ? up[up.length - 1] : null;
  } catch {
    return undefined;
  }
}

/**
 * Is that scope stopped for good, every process in it gone — `inactive` (a
 * unit `--collect` has removed reads `inactive`), or `failed` with nothing left
 * in its cgroup? A scope can fail with processes still in it (a stop that ran
 * out of time on one that would not die), so `failed` alone is not gone.
 * Stricter than `unitActive(…) === false`, which also reads a scope still
 * `deactivating`, its processes on their way out, as not active. TRI-STATE
 * like `unitActive`.
 */
export async function unitGone(unit: string): Promise<boolean | null> {
  if (!isRunScopeUnit(unit)) return null;
  const binary = await findSystemdTool("systemctl");
  if (!binary) return null;
  const stopped = (out: string): Promise<boolean | null> | boolean => {
    const state = out.trim().split("\n")[0]?.trim() ?? "";
    return state === "inactive" ? true : state === "failed" ? scopeEmpty(binary, unit) : false;
  };
  try {
    const { stdout } = await execFileAsync(binary, ["--user", "is-active", unit], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    return await stopped(stdout);
  } catch (err) {
    const out = (err as { stdout?: string } | null)?.stdout;
    if (typeof out === "string" && out.trim()) return await stopped(out);
    return null;
  }
}

/** Where a cgroup hierarchy may be mounted: v2 (or a hybrid host's unified one), and v1's own systemd one. */
const CGROUP_MOUNTS = ["/sys/fs/cgroup", "/sys/fs/cgroup/unified", "/sys/fs/cgroup/systemd"];

/**
 * Does that (failed) scope hold no process? Its cgroup as systemd names it,
 * read in each hierarchy mounted here in turn: true only when it is empty or
 * gone in every one of them; the first that lists a process makes it false,
 * the first that cannot be read null. Null too when systemd does not answer
 * or no hierarchy is found.
 */
async function scopeEmpty(binary: string, unit: string): Promise<boolean | null> {
  let group: string;
  try {
    const { stdout } = await execFileAsync(binary, ["--user", "show", "-p", "ControlGroup", "--value", unit], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    group = stdout.trim();
  } catch {
    return null;
  }
  // No cgroup on systemd's books: nothing can be in it.
  if (!group) return true;
  if (!group.startsWith("/") || group.split("/").includes("..")) return null;
  let looked = false;
  for (const mount of CGROUP_MOUNTS) {
    if (!fs.existsSync(path.join(mount, "cgroup.procs"))) continue;
    looked = true;
    try {
      if ((await fs.promises.readFile(path.join(mount, group, "cgroup.procs"), "utf-8")).trim() !== "") return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") return null;
    }
  }
  return looked ? true : null;
}

/**
 * Is every scope systemd still has under that run's name stopped for good
 * (`unitGone`)? For a record that no longer names its unit — the settle that
 * forgot it came before a restart — so they are found by name, as
 * `findRunScopeUnit` finds a live one, in every state. True when there is
 * none. TRI-STATE like `unitGone`: null when systemd could not be asked, about
 * the list or about any scope on it.
 */
export async function runScopesGone(runId: string): Promise<boolean | null> {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  const binary = await findSystemdTool("systemctl");
  if (!binary) return null;
  const prefix = `${RUN_UNIT_PREFIX}${runId}-`;
  let listed: string;
  try {
    const { stdout } = await execFileAsync(binary, ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", `${prefix}*.scope`], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    listed = stdout;
  } catch {
    return null;
  }
  // `UNIT LOAD ACTIVE SUB DESCRIPTION`, one per line; a failed unit may lead with a mark.
  const units = listed.split("\n")
    .map((line) => line.replace(/^\s*[●*]?\s*/, "").split(/\s+/)[0])
    .filter((unit) => isRunScopeUnit(unit) && unit.startsWith(prefix));
  const gone = await Promise.all(units.map((unit) => unitGone(unit)));
  return gone.includes(false) ? false : gone.includes(null) ? null : true;
}

function readActive(stdout: string): boolean {
  const state = stdout.trim().split("\n")[0]?.trim() ?? "";
  return state === "active" || state === "activating" || state === "reloading";
}

/**
 * Stop that scope — the whole cgroup, so nothing the run forked is left behind.
 *
 * Answers whether systemd took the request, not whether anything was there:
 * stopping a scope that has already gone is a success the caller wanted anyway.
 * Never throws — every caller is on a path where failing to clean up must not
 * change what the run's record says about the run.
 */
export async function stopUnit(unit: string): Promise<boolean> {
  if (!isRunScopeUnit(unit)) return false;
  const binary = await findSystemdTool("systemctl");
  if (!binary) return false;
  try {
    await execFileAsync(binary, ["--user", "stop", unit], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    return true;
  } catch {
    return false;
  }
}

// ─── A finish step's command (TASK-3760) ─────────────────────────────────────

/** The CPU priority a finish step runs at: the lowest, below the runs themselves. */
export const FINISH_STEP_NICE = 19;

/** The scope token of a run's finish-step command: its run id, `-finish`, and a per-command suffix. */
export function finishStepScopeToken(runId: string, n: number): string {
  return `${runId}-finish${Date.now().toString(36)}${n}`;
}

/**
 * How a FINISH STEP's command is launched: at nice 19 with idle I/O
 * (`nice -n 19 ionice -c 3 -t`, the `-t` running it anyway where the I/O
 * class cannot be set) and — given a scope token, on a box that can make one —
 * in a transient scope of its own under the user manager, outside the web
 * server's cgroup, with a run's memory and CPU weights. `prefix` goes in front
 * of the sandbox's own argv; `unit` is the scope to stop once the command is
 * over, so nothing it started outlives it; null without one.
 */
export async function finishStepLauncher(token: string | null): Promise<{ prefix: string[]; unit: string | null }> {
  const [nice, ionice] = await Promise.all([findSystemdTool("nice"), findSystemdTool("ionice")]);
  const low = [...(nice ? [nice, "-n", String(FINISH_STEP_NICE)] : []), ...(ionice ? [ionice, "-c", "3", "-t"] : [])];
  const unit = token && low.length ? runScopeUnit(token) : null;
  const probe = unit ? await probeSystemdRun() : null;
  if (!unit || !probe?.available || !probe.path) return { prefix: low, unit: null };
  const { bin, argv } = buildScopeArgv(probe.path, unit, low[0], low.slice(1), await systemdRunKeepsText(probe.path));
  return { prefix: [bin, ...argv], unit };
}

/**
 * Stop every finish-step scope still up under a run's name: a web server that
 * went while the steps ran left them working in scopes it no longer watches
 * (reconcileAfterRestart). Answers whether systemd listed them and took
 * every stop — false when it could not be asked, so the caller keeps what
 * they may still be working in. Never throws.
 */
export async function stopFinishStepScopes(runId: string): Promise<boolean> {
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return false;
  const binary = await findSystemdTool("systemctl");
  if (!binary) return false;
  const prefix = `${RUN_UNIT_PREFIX}${runId}-finish`;
  try {
    const { stdout } = await execFileAsync(binary, ["--user", "list-units", "--all", "--plain", "--no-legend", "--no-pager", `${prefix}*.scope`], {
      timeout: SYSTEMD_TIMEOUT_MS,
      env: scopeEnv({ PATH: toolSearchPath() }) as NodeJS.ProcessEnv,
    });
    const units = stdout.split("\n")
      .map((line) => line.replace(/^\s*[●*]?\s*/, "").split(/\s+/)[0])
      .filter((unit) => isRunScopeUnit(unit) && unit.startsWith(prefix));
    return (await Promise.all(units.map((unit) => stopUnit(unit)))).every(Boolean);
  } catch {
    // systemd could not be asked: nothing more this can do.
    return false;
  }
}
