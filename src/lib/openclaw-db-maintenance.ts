/**
 * OpenClaw agent database maintenance, as the web server drives it.
 *
 * OpenClaw keeps sessions, transcripts and its memory index in one SQLite
 * database per agent (`agents/<id>/agent/openclaw-agent.sqlite`). On a box
 * whose agent database had grown to ~8 GB the gateway logged `slow SQLite
 * transaction hold` and `liveness heartbeat delayed` until it was killed and
 * restarted, again and again; the core's own compaction took the file to 5 GB
 * and the stalls stopped. The gateway pre-start already runs that compaction,
 * but only inside a gateway START and only with what is left of its 600 s —
 * so the biggest databases, and every box whose gateway simply keeps running,
 * were never compacted.
 *
 * Everything that touches the databases or the gateway is
 * `scripts/openclaw-db-maintenance.py` (`maintain`, `status`): it measures
 * read-only, compacts with `openclaw doctor --session-sqlite|--state-sqlite
 * compact` only when a database needs it and the disk can hold the copy, asks
 * the core whether the gateway is idle (`openclaw gateway suspend`) before it
 * stops it, holds it down with the updater's guard, and starts it again. This
 * module is the web server's side: the owner's schedule (OFF until the owner
 * turns it on, 04:30 local suggested — `openclaw-db-maintenance-scheduler.ts`
 * arms it, and the same switch lets the gateway pre-start compact), the status
 * the Settings card shows, and the launch, which goes into a transient unit of
 * the user's systemd manager so a web-server restart (an update, a crash) does
 * not take a run that holds the gateway down with it. "Run now" and the CLI
 * launch a run whatever the switch says.
 *
 * SERVER ONLY.
 */

import { execFile, spawn } from "child_process";
import fs from "fs";
import path from "./runtime-path";
import { CONFIG_ROOT, DATA_DIR, get, set } from "./config-store";
import { x64IntegrationNpmPrefix } from "./x64-integration";

/** Where the owner's schedule lives in the device store. */
export const DB_MAINTENANCE_KEY = "openclaw_db_maintenance";

export interface DbMaintenanceSchedule {
  enabled: boolean;
  /** Local `HH:MM`. */
  time: string;
}

/**
 * OFF: a compaction stops the gateway for minutes and rewrites a multi-GB
 * file, so a box does it by itself only once its owner has switched it on
 * (Settings → System → Agent databases). Nothing seeds this key — not the
 * installer, an update or a factory reset (which wipes it) — so a stored
 * `enabled: true` is always the owner's own save; every box without one is
 * off. The time is the suggestion the switch starts from: off-hours, after
 * Prime Radiant's 03:00 nightly pass and before a morning's first chat.
 */
export const DEFAULT_DB_MAINTENANCE_SCHEDULE: DbMaintenanceSchedule = { enabled: false, time: "04:30" };

/** The transient user unit a run goes into; one at a time, by name. */
export const DB_MAINTENANCE_UNIT = "clawbox-openclaw-db-maintenance";

const RECORD_FILE = "openclaw-db-maintenance.json";
const STATUS_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 10_000;

export type DbMaintenanceTrigger = "scheduled" | "manual";

export interface DbMaintenanceDatabase {
  key: string;
  label: string;
  kind: "agent" | "state";
  agentId: string | null;
  bytes: number;
  fileBytes: number;
  walBytes: number;
  freeBytes: number | null;
  freeRatio: number | null;
  autoVacuum: number | null;
  error: string | null;
  /** Why a maintenance run would compact it, or null when it would not. */
  needs: string | null;
  /** Why it cannot be compacted now (low disk, an older schema), or null. */
  blocked: string | null;
}

export interface DbMaintenanceRun {
  trigger?: string;
  outcome: string;
  message?: string;
  startedAt?: string;
  finishedAt?: string;
  seconds?: number;
  beforeBytes?: number;
  afterBytes?: number;
  gatewayStopped?: boolean;
  gatewayRestarted?: boolean;
  downtimeSeconds?: number;
}

export interface DbMaintenanceStatus {
  /** False on a box with no OpenClaw (the Hermes edition): nothing else is filled in. */
  available: boolean;
  core: string | null;
  /** The installed core has the offline compaction ClawBox drives (2026.10 or later). */
  supported: boolean;
  totalBytes: number;
  diskFreeBytes: number | null;
  databases: DbMaintenanceDatabase[];
  running: { trigger?: string; phase?: string; startedAt?: string } | null;
  lastRun: DbMaintenanceRun | null;
  schedule: DbMaintenanceSchedule;
  /** When the next scheduled check fires, unix ms; null when the schedule is off. */
  nextRunAt: number | null;
}

export function parseDbMaintenanceTime(value: unknown): { hour: number; minute: number } | null {
  if (typeof value !== "string") return null;
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

/** A stored schedule, with the default for anything absent or malformed. */
export function normaliseDbMaintenanceSchedule(raw: unknown): DbMaintenanceSchedule {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof value.enabled === "boolean" ? value.enabled : DEFAULT_DB_MAINTENANCE_SCHEDULE.enabled,
    time: parseDbMaintenanceTime(value.time) ? String(value.time).trim() : DEFAULT_DB_MAINTENANCE_SCHEDULE.time,
  };
}

export async function readDbMaintenanceSchedule(): Promise<DbMaintenanceSchedule> {
  return normaliseDbMaintenanceSchedule(await get(DB_MAINTENANCE_KEY));
}

export class DbMaintenanceScheduleError extends Error {}

export async function writeDbMaintenanceSchedule(next: { enabled?: unknown; time?: unknown }): Promise<DbMaintenanceSchedule> {
  const current = await readDbMaintenanceSchedule();
  if (next.enabled !== undefined && typeof next.enabled !== "boolean") throw new DbMaintenanceScheduleError("enabled must be true or false");
  if (next.time !== undefined && !parseDbMaintenanceTime(next.time)) throw new DbMaintenanceScheduleError("time must be HH:MM");
  const schedule: DbMaintenanceSchedule = {
    enabled: typeof next.enabled === "boolean" ? next.enabled : current.enabled,
    time: next.time !== undefined ? String(next.time).trim() : current.time,
  };
  await set(DB_MAINTENANCE_KEY, schedule);
  return schedule;
}

function helperScript(): string {
  return path.join(CONFIG_ROOT, "scripts", "openclaw-db-maintenance.py");
}

/** The places the pre-start passes the same helper, resolved the way the web server finds them. */
async function helperPaths(): Promise<string[]> {
  const { CONFIG_PATH, OPENCLAW_HOME, findOpenclawBin } = await import("./openclaw-config");
  const { openclawStateDir } = await import("./openclaw-state-store");
  const args = [
    "--state-dir", openclawStateDir(OPENCLAW_HOME),
    "--config", CONFIG_PATH,
    "--data-dir", DATA_DIR,
    "--device-store", path.join(DATA_DIR, "config.json"),
  ];
  const bin = findOpenclawBin();
  if (path.isAbsolute(bin)) {
    args.push("--openclaw-bin", bin, "--core-pkg", corePackageJson(bin));
  }
  return args;
}

/**
 * The installed core's package.json, which the helper reads the version and
 * schema from. Next to the binary's npm prefix — `<bin>/../lib/node_modules/
 * openclaw/package.json`, the appliance's and install-x64.sh's layout — and
 * only when nothing is there, the desktop integration's: its `openclaw` is a
 * wrapper script that runs the core from the `NPM_PREFIX` its host file names.
 */
function corePackageJson(bin: string): string {
  const derived = path.join(path.dirname(bin), "..", "lib", "node_modules", "openclaw", "package.json");
  if (fs.existsSync(/* turbopackIgnore: true */ derived)) return derived;
  const prefix = x64IntegrationNpmPrefix();
  if (prefix) {
    const integrated = path.join(prefix, "lib", "node_modules", "openclaw", "package.json");
    if (fs.existsSync(/* turbopackIgnore: true */ integrated)) return integrated;
  }
  return derived;
}

async function noOpenclaw(): Promise<boolean> {
  const { gatewayIsAbsent } = await import("./openclaw-config");
  return gatewayIsAbsent();
}

function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * `pid` is alive AND is the helper. A record can outlive its run — a run whose
 * gateway did not come back keeps its `hold` for the next run to finish — and
 * a pid is reused, so liveness alone would read any process (even pid 1, which
 * answers EPERM) as a run, and refuse every update until the next night.
 */
function helperAlive(pid: unknown): boolean {
  if (!pidAlive(pid)) return false;
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8").includes("openclaw-db-maintenance.py");
  } catch {
    // Gone since, or a system with no /proc to ask: liveness is all there is there.
    return !fs.existsSync("/proc/self/cmdline");
  }
}

function readRecord(): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(DATA_DIR, RECORD_FILE), "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * A maintenance run is in progress, by the record it keeps while it runs
 * (`run.pid`) — or holds the gateway down (`hold.pid`) — whose process is
 * still the helper.
 * Synchronous: `startUpdate` asks it, and an update must not start under a
 * compaction, whose guard the updater's own would lift halfway through.
 */
export function dbMaintenanceRunning(): boolean {
  const record = readRecord();
  if (!record) return false;
  const run = record.run as { pid?: unknown } | undefined;
  const hold = record.hold as { pid?: unknown } | undefined;
  return helperAlive(run?.pid) || helperAlive(hold?.pid);
}

async function nextRunAt(schedule: DbMaintenanceSchedule): Promise<number | null> {
  if (!schedule.enabled) return null;
  const { nextRunAtMs, computeNextDbMaintenanceMs } = await import("./openclaw-db-maintenance-scheduler");
  return nextRunAtMs() || computeNextDbMaintenanceMs(schedule, new Date()) || null;
}

/** What the Settings card shows. Throws when the helper cannot answer. */
export async function readDbMaintenanceStatus(): Promise<DbMaintenanceStatus> {
  const schedule = await readDbMaintenanceSchedule();
  const empty: DbMaintenanceStatus = {
    available: false, core: null, supported: false, totalBytes: 0, diskFreeBytes: null,
    databases: [], running: null, lastRun: null, schedule, nextRunAt: null,
  };
  if (await noOpenclaw()) return empty;
  const args = ["-I", helperScript(), "status", "--json", ...(await helperPaths())];
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile("python3", args, { timeout: STATUS_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, out, errOut) => {
      if (err) reject(new Error(`database status failed: ${String(errOut || err.message).trim().slice(-300)}`));
      else resolve(out);
    });
  });
  const report = JSON.parse(stdout) as Partial<DbMaintenanceStatus> & { databases?: DbMaintenanceDatabase[] };
  return {
    available: true,
    core: report.core ?? null,
    supported: report.supported === true,
    totalBytes: typeof report.totalBytes === "number" ? report.totalBytes : 0,
    diskFreeBytes: typeof report.diskFreeBytes === "number" ? report.diskFreeBytes : null,
    databases: Array.isArray(report.databases) ? report.databases : [],
    running: report.running ?? null,
    lastRun: report.lastRun ?? null,
    schedule,
    nextRunAt: await nextRunAt(schedule),
  };
}

/**
 * The helper's record of doctor's run, written the way install.sh writes its
 * own (`openclaw_db_maintenance record-doctor`): the same script, the same
 * account, the same places. Nothing is written where the core cannot be named
 * — no absolute binary to find its package beside — since a verdict for no
 * core would close the fast path the record opens. Answers whether the helper
 * wrote it; never throws.
 */
async function writeDoctorRecord(command: string[]): Promise<boolean> {
  try {
    if (await noOpenclaw()) return false;
    const { CONFIG_PATH, OPENCLAW_HOME, findOpenclawBin } = await import("./openclaw-config");
    const { openclawStateDir } = await import("./openclaw-state-store");
    const bin = findOpenclawBin();
    if (!path.isAbsolute(bin)) return false;
    const args = [
      "-I", helperScript(), ...command,
      "--state-dir", openclawStateDir(OPENCLAW_HOME),
      "--config", CONFIG_PATH,
      "--data-dir", DATA_DIR,
      "--core-pkg", corePackageJson(bin),
    ];
    return await new Promise<boolean>((resolve) => {
      execFile("python3", args, { timeout: STATUS_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (err, _out, errOut) => {
        if (err) console.warn(`[db-maintenance] could not record doctor's run: ${String(errOut || err.message).trim().slice(-300)}`);
        resolve(!err);
      });
    });
  } catch {
    return false;
  }
}

/**
 * Record that `openclaw doctor --fix` completed for the installed core:
 * `record-doctor --verdict complete`, which stamps the record's `doctor` with
 * the core's version and the time and recomputes the status from the
 * databases. Run by the update's gateway check, with the gateway stopped, only
 * after a run it saw complete. It never records `incomplete`: that closes
 * install.sh's fast path, and install.sh fails a whole update on that verdict
 * where the update's own check carries on (`markOpenclawDoctorDue` instead).
 */
export async function recordOpenclawDoctorComplete(): Promise<boolean> {
  return writeDoctorRecord(["record-doctor", "--verdict", "complete", "--source", "update"]);
}

/**
 * Mark doctor's recorded run as due again after the update's own `doctor
 * --fix` did not complete: `doctor-due` keeps the verdict and core install.sh's
 * fast path reads and drops the time, so the next update's gateway check runs
 * doctor again instead of trusting a run from before this one.
 */
export async function markOpenclawDoctorDue(): Promise<boolean> {
  return writeDoctorRecord(["doctor-due"]);
}

export type DbMaintenanceStart =
  | { started: true; survivesRestart: boolean }
  | { started: false; code: "no_openclaw" | "already_running" | "update_in_progress" | "spawn_failed"; detail?: string };

/** systemd expands `$VAR` in a transient unit's command line; `$$` is a literal dollar. */
function systemdArgv(argv: string[]): string[] {
  return argv.map((a) => a.replace(/\$/g, "$$$$"));
}

/** The environment the core's CLI resolves its state from, passed on to the run. */
function runEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH", "CLAWBOX_OPENCLAW_HOME", "CLAWBOX_ROOT"]) {
    const value = process.env[key];
    if (typeof value === "string" && value) env[key] = value;
  }
  return env;
}

function launchDetached(argv: string[]): DbMaintenanceStart {
  try {
    const child = spawn("python3", argv, { detached: true, stdio: "ignore", env: process.env });
    child.on("error", (err) => console.warn("[db-maintenance] could not start:", err.message));
    child.unref();
    return { started: true, survivesRestart: false };
  } catch (err) {
    return { started: false, code: "spawn_failed", detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Start a maintenance run in the background. The run itself decides whether
 * anything needs doing and whether the gateway is idle; this refuses only what
 * it can see from here — no OpenClaw, a run already going, an update.
 */
export async function startDbMaintenance(trigger: DbMaintenanceTrigger): Promise<DbMaintenanceStart> {
  if (await noOpenclaw()) return { started: false, code: "no_openclaw" };
  if (dbMaintenanceRunning()) return { started: false, code: "already_running" };
  try {
    const { updateInFlight } = await import("./updater");
    if (await updateInFlight()) return { started: false, code: "update_in_progress" };
  } catch {
    // An updater that cannot be asked is not an update; the run checks the store itself.
  }
  const argv = ["-I", helperScript(), "maintain", "--trigger", trigger, ...(await helperPaths())];
  const { probeSystemdRun, scopeEnv } = await import("./coding-run-unit");
  const probe = await probeSystemdRun();
  if (!probe.available || !probe.path) return launchDetached(argv);
  const env = runEnv();
  const setenv = Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`);
  return new Promise((resolve) => {
    execFile(
      probe.path as string,
      [
        "--user", `--unit=${DB_MAINTENANCE_UNIT}`, "--collect", "--quiet",
        "--description=ClawBox OpenClaw database maintenance", "--property=Nice=10",
        ...setenv, "--", "/usr/bin/env", "python3", ...systemdArgv(argv),
      ],
      { env: scopeEnv(env) as NodeJS.ProcessEnv, timeout: LAUNCH_TIMEOUT_MS },
      (err, _stdout, stderr) => {
        if (!err) {
          resolve({ started: true, survivesRestart: true });
          return;
        }
        if (/already (exists|loaded)/i.test(String(stderr))) {
          resolve({ started: false, code: "already_running" });
          return;
        }
        // The user manager refused the unit: still a run, tied to the web
        // server's lifetime — which the run survives by restarting the
        // gateway on its way out.
        console.warn("[db-maintenance] systemd-run refused the run, starting it directly:", String(stderr || err.message).trim().slice(0, 300));
        resolve(launchDetached(argv));
      },
    );
  });
}

/**
 * The pending memory-index rebuild (`data/openclaw-memory-rebuild.json`), started
 * now rather than at the next gateway start: the helper's `memory-rebuild`, the
 * very command the gateway pre-start detaches, with the same paths, logging to
 * the same file. A trial claim turns memory search on with the gateway running
 * (TASK-3378), and the rebuild the pre-start asked for waited for exactly that
 * (TASK-3491). The helper decides everything: nothing pending is a no-op. Never
 * throws; answers whether it was started.
 */
export async function startMemoryIndexRebuild(): Promise<boolean> {
  try {
    if (await noOpenclaw()) return false;
    const { CONFIG_PATH, GATEWAY_PORT, OPENCLAW_HOME, findOpenclawBin } = await import("./openclaw-config");
    const { openclawStateDir } = await import("./openclaw-state-store");
    const bin = findOpenclawBin();
    if (!path.isAbsolute(bin)) return false;
    // One state root for the helper's own reads and for the core's CLI.
    const stateDir = openclawStateDir(OPENCLAW_HOME);
    const argv = [
      "-I", helperScript(), "memory-rebuild",
      "--data-dir", DATA_DIR,
      "--state-dir", stateDir,
      "--config", CONFIG_PATH,
      "--openclaw-bin", bin,
      "--device-store", path.join(DATA_DIR, "config.json"),
      "--gateway-port", String(GATEWAY_PORT),
    ];
    const logFd = fs.openSync(path.join(DATA_DIR, "openclaw-memory-rebuild.log"), "a");
    try {
      // The core's CLI pinned to the state root the web server reads, as
      // openclaw-config.ts pins its own `config` children: the web server's unit
      // names CLAWBOX_OPENCLAW_HOME, not the OPENCLAW_* the gateway pre-start exports.
      const env: NodeJS.ProcessEnv = { ...process.env, OPENCLAW_CONFIG_PATH: CONFIG_PATH, OPENCLAW_STATE_DIR: stateDir };
      delete env.OPENCLAW_HOME;
      const child = spawn("python3", argv, { detached: true, stdio: ["ignore", logFd, logFd], env });
      child.on("error", (err) => console.warn("[db-maintenance] the memory index rebuild could not start:", err.message));
      child.unref();
    } finally {
      fs.closeSync(logFd);
    }
    return true;
  } catch (err) {
    console.warn("[db-maintenance] the memory index rebuild could not start:", err instanceof Error ? err.message : String(err));
    return false;
  }
}
