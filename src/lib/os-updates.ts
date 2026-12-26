/**
 * Ubuntu's own package updates (TASK-2756): Settings → System Update → Update
 * Ubuntu, beside the ClawBox update. SERVER ONLY.
 *
 * The root side decides everything: this starts `os_updates_check` or
 * `os_updates_apply` with no argument and reads what the step wrote, in
 * `/var/lib/clawbox/os-updates/<check|apply>.json`, root-owned. install.sh says
 * what is held and why.
 *
 * An install writes the update's raw log (update-raw-log.ts), so it is kept and
 * followed where a ClawBox update's is: who started it, when, every package,
 * how it ended.
 */
import fs from "fs";
import { readRootStepJournalTail } from "./root-step-journal";
import { rootStepImplementedHere, startRootStep } from "./root-step-runner";
import path from "./runtime-path";
import { closeUpdateLog, followUpdateUnit, latestUpdateLog, openUpdateLog } from "./update-raw-log";

export type OsUpdateAction = "check" | "apply";

export interface OsPackage {
  name: string;
  /** Empty for a package the upgrade brings in new. */
  from: string;
  to: string;
  security: boolean;
}

interface OsUpdateRecord {
  phase: "running" | "done" | "failed";
  /** repair, refresh, download, install, finish. */
  step: string;
  code: string;
  error: string;
  pid: number;
  /** Seconds since the epoch. */
  startedAt: number;
  updatedAt: number;
  packages: OsPackage[];
}

/** How the last run of a step ended. `code` is what the screen words; `error` is the step's own line. */
export interface OsUpdateResult {
  ok: boolean;
  code: string;
  error: string;
  /** Milliseconds since the epoch. */
  at: number;
  packages: OsPackage[];
}

export interface OsUpdateStatus {
  /** False on a PC whose install has no such root step. */
  supported: boolean;
  running: { action: OsUpdateAction; step: string; detail: string; packages: OsPackage[] } | null;
  check: OsUpdateResult | null;
  apply: OsUpdateResult | null;
  rebootRequired: boolean;
}

/** startUpdate's refusal while an install runs (updater.ts). */
export const OS_UPDATE_BUSY = "An Ubuntu update is running — update when it has finished";
/** The refusal of a restart, a shutdown or a factory reset while packages are installed. */
export const OS_UPDATE_INSTALLING = "Ubuntu updates are being installed. Try again when they have finished.";

const LOG_FLOW = "ubuntu";
/** Past the unit's own ceiling (TimeoutStartSec=7200). */
const STEP_TIMEOUT_MS = 125 * 60_000;
const PROCESS_POLL_MS = 2_000;

const STATUS_DIR = process.env.CLAWBOX_OS_UPDATES_DIR || "/var/lib/clawbox/os-updates";
const REBOOT_FLAG = process.env.CLAWBOX_REBOOT_REQUIRED_FLAG || "/var/run/reboot-required";

interface Runtime {
  run: { action: OsUpdateAction; startedAt: number } | null;
  /** A start that left no record: the launcher refused, or the step died before it wrote one. */
  startFailure: Partial<Record<OsUpdateAction, OsUpdateResult>>;
}
/** One per process: Next can give route bundles their own copy of this module. */
const KEY = Symbol.for("clawbox.osUpdates");
const holder = globalThis as unknown as Record<symbol, Runtime | undefined>;
const runtime: Runtime = (holder[KEY] ??= { run: null, startFailure: {} });

const step = (action: OsUpdateAction) => `os_updates_${action}`;

function readRecord(action: OsUpdateAction): OsUpdateRecord | null {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(STATUS_DIR, `${action}.json`), "utf8")) as OsUpdateRecord;
    return typeof record?.phase === "string" && Array.isArray(record.packages) ? record : null;
  } catch {
    return null;
  }
}

/**
 * Whether the process that wrote the record is still that step's: a power cut
 * leaves a "running" record behind, and an install looks again for updates
 * after it has said "done".
 */
function alive(action: OsUpdateAction, record: OsUpdateRecord | null): boolean {
  if (!record) return false;
  try {
    return fs.readFileSync(`/proc/${Number(record.pid)}/cmdline`, "utf8").includes(`--step\0${step(action)}`);
  } catch {
    return false;
  }
}

function runningAction(): OsUpdateAction | null {
  if (runtime.run) return runtime.run.action;
  return (["apply", "check"] as const).find((action) => alive(action, readRecord(action))) ?? null;
}

/** Is a check or an install going on? Both hold packages and apt. Synchronous, for `startUpdate`. */
export function osUpdateRunning(): boolean {
  return runningAction() !== null;
}

/** Are packages being changed: by an install, or by a check that repairs a cut one first? The box must not go down under it. */
export function osUpdateInstalling(): boolean {
  const action = runningAction();
  if (action !== "check") return action === "apply";
  // Until this run's own record is past the repair, it may be about to start one.
  const record = readRecord("check");
  return !record || record.startedAt < Math.floor((runtime.run?.startedAt ?? 0) / 1000) || record.step === "repair";
}

function resultOf(action: OsUpdateAction): OsUpdateResult | null {
  const record = readRecord(action);
  const refused = runtime.startFailure[action];
  if (refused && refused.at >= (record?.updatedAt ?? 0) * 1000) return refused;
  if (!record) return null;
  const cut = record.phase === "running";
  return {
    ok: record.phase === "done",
    code: cut ? "interrupted" : record.code,
    error: cut ? "" : record.error,
    at: record.updatedAt * 1000,
    packages: record.packages,
  };
}

/**
 * The newest line the running step printed. Not an `Error:` one: a real failure
 * is in the step's record, and apt's PackageKit hook prints one on every run of
 * a box that has PackageKit masked.
 */
async function lastLine(action: OsUpdateAction, sinceMs: number): Promise<string> {
  const tail = await readRootStepJournalTail(step(action), { sinceMs, lines: 5, timeoutMs: 5_000 }).catch(() => "");
  return tail.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("Error: ")).at(-1)?.slice(0, 200) ?? "";
}

/** The step's `Error:` line of this run, for one that ended without a record. */
async function journalError(action: OsUpdateAction, sinceMs: number): Promise<string> {
  const tail = await readRootStepJournalTail(step(action), { sinceMs, lines: 40, timeoutMs: 10_000 }).catch(() => "");
  return tail.split("\n").filter((line) => line.startsWith("Error: ")).at(-1)?.slice("Error: ".length) ?? "";
}

async function processEnd(action: OsUpdateAction): Promise<void> {
  while (alive(action, readRecord(action))) {
    await new Promise((resolve) => setTimeout(resolve, PROCESS_POLL_MS));
  }
}

async function finishLog(): Promise<void> {
  const result = resultOf("apply");
  await closeUpdateLog(result?.ok ? "completed" : "failed", result?.ok ? undefined : result?.error || result?.code);
}

/** Start a step. False when one is going on already. */
export function startOsUpdate(action: OsUpdateAction, who: string | null): boolean {
  if (runningAction()) return false;
  const startedAt = Date.now();
  runtime.run = { action, startedAt };
  delete runtime.startFailure[action];
  void execute(action, who, startedAt)
    .catch((err) => console.error(`[os-updates] ${step(action)}:`, err))
    .finally(() => { runtime.run = null; });
  return true;
}

async function execute(action: OsUpdateAction, who: string | null, startedAt: number): Promise<void> {
  if (action === "apply") {
    await openUpdateLog({ fresh: true, flow: LOG_FLOW, title: `Ubuntu package updates, started by ${who ?? "an unknown user"}` });
  }
  const follow = action === "apply" ? followUpdateUnit(step(action), startedAt) : null;
  let failed: unknown = null;
  try {
    await startRootStep(step(action), { timeoutMs: STEP_TIMEOUT_MS });
  } catch (err) {
    failed = err ?? true;
  }
  // An error here is not the end of the step: a libc6 or systemd update
  // re-executes systemd, which cuts `systemctl start` off while the unit runs on.
  await processEnd(action);
  const record = readRecord(action);
  // The step's own record says why it failed. Without one of this run, nothing ran.
  if (failed && (!record || record.startedAt < Math.floor(startedAt / 1000))) {
    const e = failed as { rootStepUnavailable?: boolean; message?: string };
    const said = e.rootStepUnavailable ? e.message ?? "" : await journalError(action, startedAt);
    runtime.startFailure[action] = { ok: false, code: "not_started", error: said, at: Date.now(), packages: [] };
  }
  await follow?.finish();
  if (action === "apply") await finishLog();
}

/**
 * An install whose web server was restarted under it: the unit ran on, and its
 * log is still open. Follow it to its end and close it.
 */
async function adoptInterruptedLog(): Promise<void> {
  if (runtime.run) return;
  const latest = await latestUpdateLog();
  if (!latest || latest.finished || latest.flow !== LOG_FLOW || runtime.run) return;
  runtime.run = { action: "apply", startedAt: Date.parse(latest.startedAt) || Date.now() };
  void (async () => {
    await openUpdateLog({ fresh: false, resumeOnly: true, flow: LOG_FLOW, title: "ClawBox restarted" });
    await processEnd("apply");
    await finishLog();
  })().catch(() => {}).finally(() => { runtime.run = null; });
}

export async function osUpdateStatus(): Promise<OsUpdateStatus> {
  await adoptInterruptedLog();
  const action = runningAction();
  const record = action ? readRecord(action) : null;
  const since = runtime.run?.startedAt ?? (record?.startedAt ?? 0) * 1000;
  // A record older than this run is the last one's: the step has not written yet.
  const current = record && record.startedAt >= Math.floor(since / 1000) ? record : null;
  // A run still going has not ended: no result of it yet.
  const apply = action === "apply" ? null : resultOf("apply");
  const check = action === "check" ? null : resultOf("check");
  // Packages have changed since this list was made: it is not what waits now.
  const stale = check && apply && check.at < apply.at && (apply.ok || apply.code === "install" || apply.code === "interrupted");
  return {
    supported: rootStepImplementedHere(step("apply")) !== false,
    running: action
      ? {
        action,
        step: current?.step ?? "refresh",
        detail: await lastLine(action, since),
        packages: action === "apply" ? current?.packages ?? [] : [],
      }
      : null,
    check: stale ? null : check,
    apply,
    rebootRequired: fs.existsSync(/* turbopackIgnore: true */ REBOOT_FLAG),
  };
}
