/**
 * ClawKeep's "Repair now": "is OpenClaw stuck, and can ClawBox bring it back?"
 * (TASK-3301). Deterministic, and built from what the box already has — no
 * second copy of any of it:
 *
 *   - health: the gateway health route's own test (`isPortOpen` on the gateway
 *     port, a restart ClawBox has in flight counting as "not yet");
 *   - repair: `runOpenclawDoctorFix` (stops the gateway, runs
 *     `openclaw doctor --fix --non-interactive` under its own budget), then
 *     `restartGateway` (the box's one way to restart clawbox-gateway, waiting
 *     for the listener), then — only when ClawBox's OWN health check fails —
 *     the `systemctl restart clawbox-setup.service` sudoers already grants.
 *
 * A repair checks health first and runs no step on a healthy gateway; it stops
 * at the first step after which the gateway answers. Nothing else, ever: no
 * config or session deleted, no reinstall, no OpenClaw update, no reboot.
 * openclaw.json is copied before doctor runs (the newest five copies are kept
 * in data/repair-backups/).
 *
 * OpenClaw only. A Hermes box answers "not available": the repo has no restart
 * path for the Hermes harness itself (hermes-gateway.service is its messaging
 * gateway, not what the harness health probe asks).
 *
 * One repair at a time, started only by the owner's "Repair now", and never
 * beside an update: both stop the gateway and migrate OpenClaw's state (runRepair).
 */

import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";

import { DATA_DIR } from "./config-store";
import { gatewayRestartInFlight, holdGatewayRestarts } from "./gateway-restart-tracker";
import { getActiveHarness, getEdition } from "./harness";
import { sanitizeText } from "./incident-sanitize";
import { CONFIG_PATH, restartGateway, runOpenclawDoctorFix } from "./openclaw-config";
import { envPort, isPortOpen } from "./port-probe";
import { processStore } from "./process-store";
import path, { untraced } from "./runtime-path";
import { updateLockHeldByLiveProcess } from "./update-lock";

// Every fs and child-process call below takes a path known only at run time
// (data/): each carries `turbopackIgnore` so `next build`
// traces none of them over the project (runtime-path.ts, check-build-isolation.sh).

export type RepairStepId = "doctor" | "restartGateway" | "restartClawbox";
export type RepairStepStatus = "ok" | "failed" | "skipped";

export interface RepairStep {
  id: RepairStepId;
  status: RepairStepStatus;
  /** Short words for the owner and the log; never a secret. */
  detail?: string;
  /** Gateway health right after this step. */
  healthyAfter?: boolean;
}

export interface RepairReport {
  atMs: number;
  trigger: "owner";
  healthyBefore: boolean;
  healthyAfter: boolean;
  steps: RepairStep[];
  /** Where openclaw.json was copied before doctor ran, as a `~/…`-free name. */
  configBackup?: string;
  /** No step ran: ClawBox itself was restarting the gateway at that moment. */
  note?: "restart_in_flight";
}

/** The gateway health route's own port rule. */
const GATEWAY_PORT = envPort(process.env.GATEWAY_PORT, 18789);

/** The steps' reach into the box, for tests to replace. */
export interface RepairDeps {
  probe: () => Promise<boolean>;
  doctor: () => Promise<string>;
  restartGateway: () => Promise<void>;
  clawboxHealthy: () => Promise<boolean>;
  restartClawbox: () => Promise<void>;
  backupConfig: () => Promise<string | null>;
  isOpenclaw: () => Promise<boolean>;
  /** ClawBox itself is restarting the gateway (a settings save, an update). */
  restartInFlight: () => boolean;
  /** An update owns the box: running in this process, or going on past a restart of the web server. */
  updateRunning: () => Promise<boolean>;
}

function clawboxPort(): string {
  const raw = (process.env.CLAWBOX_PORT || process.env.PORT || "80").trim();
  return /^\d+$/.test(raw) ? raw : "80";
}

/** ClawBox's own health: its pre-auth status route answers on loopback. */
async function clawboxAnswers(): Promise<boolean> {
  try {
    const port = clawboxPort();
    const res = await fetch(`http://127.0.0.1${port === "80" ? "" : `:${port}`}/setup-api/setup/status`, {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    return res.status < 500;
  } catch {
    return false;
  }
}

const BACKUP_DIR = () => path.join(DATA_DIR, "repair-backups");
const BACKUPS_KEPT = 5;

async function copyOpenclawConfig(): Promise<string | null> {
  const dir = BACKUP_DIR();
  await fs.mkdir(/* turbopackIgnore: true */ dir, { recursive: true, mode: 0o700 });
  const name = `openclaw.json.${new Date().toISOString().replace(/[:.]/g, "-")}.bak`;
  await fs.copyFile(/* turbopackIgnore: true */ CONFIG_PATH, /* turbopackIgnore: true */ path.join(dir, name));
  await fs.chmod(/* turbopackIgnore: true */ path.join(dir, name), 0o600);
  const old = (await fs.readdir(/* turbopackIgnore: true */ dir)).filter((n) => /^openclaw\.json\..+\.bak$/.test(n)).sort().slice(0, -BACKUPS_KEPT);
  for (const n of old) await fs.rm(/* turbopackIgnore: true */ path.join(dir, n), { force: true });
  return name;
}

export const DEFAULT_REPAIR_DEPS: RepairDeps = {
  probe: async () => !gatewayRestartInFlight() && (await isPortOpen(GATEWAY_PORT, "127.0.0.1", 1000)),
  // The hold is taken before the first await, in the same synchronous stretch
  // as repairSteps' last restartInFlight() check: a restart asked for after it
  // waits until doctor (and its stop) is over.
  doctor: async () => {
    const release = holdGatewayRestarts();
    try {
      return await runOpenclawDoctorFix();
    } finally {
      release();
    }
  },
  // A settings restart doctor's hold let go is already on its way: share it.
  restartGateway: () => restartGateway({ awaitReady: true, joinHeldRestart: true }),
  clawboxHealthy: clawboxAnswers,
  restartClawbox: () => new Promise((resolve, reject) => {
    execFile("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "restart", "clawbox-setup.service"], { cwd: "/", timeout: 60_000 }, (err) => (err ? reject(err) : resolve()));
  }),
  backupConfig: copyOpenclawConfig,
  restartInFlight: () => gatewayRestartInFlight(),
  // What a dead update left on the disk stops counting by itself: the updater
  // judges its own markers at boot, and the lock needs its holder alive or its
  // last step recent (update-lock.ts). Imported lazily: the updater imports this module.
  updateRunning: async () => {
    const { startWouldOverlapUpdate } = await import("./updater");
    return (await startWouldOverlapUpdate()) || (await updateLockHeldByLiveProcess());
  },
  isOpenclaw: async () => {
    const edition = getEdition();
    if (edition === "openclaw") return true;
    return edition === "dual" && (await getActiveHarness()) === "openclaw";
  },
};

/** Healthy now? One probe. */
async function healthyNow(deps: RepairDeps): Promise<boolean> {
  try {
    return await deps.probe();
  } catch {
    return false;
  }
}

function shortReason(err: unknown): string {
  const said = err instanceof Error ? err.message : String(err);
  return sanitizeText(said.split("\n")[0] ?? "", { maxChars: 200 });
}

async function repairSteps(trigger: RepairReport["trigger"], deps: RepairDeps, record: (r: RepairReport, restart: () => Promise<void>) => Promise<void>): Promise<RepairReport> {
  const report: RepairReport = { atMs: Date.now(), trigger, healthyBefore: await healthyNow(deps), healthyAfter: false, steps: [] };
  if (report.healthyBefore) {
    report.healthyAfter = true;
    return report;
  }
  // Never stop a gateway ClawBox is in the middle of restarting.
  if (deps.restartInFlight()) {
    report.note = "restart_in_flight";
    return report;
  }

  // (a) doctor, with openclaw.json copied first. Doctor stops the gateway and
  // leaves it stopped, so (b) is what brings it back after a doctor that ran.
  try {
    report.configBackup = (await deps.backupConfig()) ?? undefined;
  } catch (err) {
    report.steps.push({ id: "doctor", status: "skipped", detail: `openclaw.json could not be copied, so doctor was not run: ${shortReason(err)}` });
  }
  // A settings save may have started a restart while the copy was made.
  if (report.steps.length === 0 && deps.restartInFlight()) {
    report.note = "restart_in_flight";
    return report;
  }
  if (report.steps.length === 0) {
    try {
      const outcome = await deps.doctor();
      report.steps.push({ id: "doctor", status: outcome === "completed" ? "ok" : "failed", detail: outcome });
    } catch (err) {
      report.steps.push({ id: "doctor", status: "failed", detail: shortReason(err) });
    }
  }
  report.steps[report.steps.length - 1].healthyAfter = await healthyNow(deps);
  if (report.steps[report.steps.length - 1].healthyAfter) {
    report.healthyAfter = true;
    return report;
  }

  // (b) restart the gateway the way ClawBox always does.
  try {
    await deps.restartGateway();
    report.steps.push({ id: "restartGateway", status: "ok" });
  } catch (err) {
    report.steps.push({ id: "restartGateway", status: "failed", detail: shortReason(err) });
  }
  report.steps[report.steps.length - 1].healthyAfter = await healthyNow(deps);
  if (report.steps[report.steps.length - 1].healthyAfter) {
    report.healthyAfter = true;
    return report;
  }

  // (c) ClawBox itself, only when its own health check fails. The restart ends
  // this process, so the report is written first.
  if (await deps.clawboxHealthy()) {
    report.steps.push({ id: "restartClawbox", status: "skipped", detail: "ClawBox itself answers" });
    return report;
  }
  report.steps.push({ id: "restartClawbox", status: "ok", detail: "restart requested" });
  try {
    await record(report, deps.restartClawbox);
  } catch (err) {
    report.steps[report.steps.length - 1] = { id: "restartClawbox", status: "failed", detail: shortReason(err) };
  }
  report.healthyAfter = await healthyNow(deps);
  return report;
}

// ── single-flight, and the record ───────────────────────────────────────────

interface RepairState {
  running: Promise<RepairReport | null> | null;
}

const state = processStore<RepairState>("gateway-repair", () => ({ running: null }));

function recordPath(): string {
  return path.join(DATA_DIR, "gateway-repair.json");
}

async function writeRecord(report: RepairReport): Promise<void> {
  const file = recordPath();
  await fs.mkdir(/* turbopackIgnore: true */ path.dirname(file), { recursive: true });
  // untraced: a template path is a glob over the project to the build (runtime-path.ts).
  const tmp = untraced(`${file}.${process.pid}.tmp`);
  await fs.writeFile(/* turbopackIgnore: true */ tmp, JSON.stringify(report), { mode: 0o600 });
  await fs.rename(/* turbopackIgnore: true */ tmp, /* turbopackIgnore: true */ file);
}

export async function readLastRepair(): Promise<RepairReport | null> {
  try {
    const raw = JSON.parse(await fs.readFile(/* turbopackIgnore: true */ recordPath(), "utf8")) as RepairReport;
    return raw && typeof raw === "object" && typeof raw.atMs === "number" && Array.isArray(raw.steps) ? raw : null;
  } catch {
    return null;
  }
}

export function isRepairRunning(): boolean {
  return state.running !== null;
}

/**
 * Run the repair, or join the one already running (never two at once).
 * Answers null on a box that does not run OpenClaw, and when `updateRunning`
 * says an update owns the box: no step runs then.
 *
 * The repair is claimed (`state.running`) before the update is asked about, and
 * startUpdate reads that claim in the same synchronous stretch as it takes its
 * own, so of the two only one starts. The claim is this process's memory, as
 * doctor is its child: a crash ends both, and leaves nothing to hold an update off.
 */
export function runRepair(
  trigger: RepairReport["trigger"],
  deps: RepairDeps = DEFAULT_REPAIR_DEPS,
): { started: boolean; updateRunning: Promise<boolean>; done: Promise<RepairReport | null> } {
  // An update in this process is seen before anything is read; a store that
  // cannot be read is no evidence of one, and must not keep a repair off for good.
  const updateRunning = deps.updateRunning().catch(() => false);
  if (state.running) return { started: false, updateRunning, done: state.running };
  const run: Promise<RepairReport | null> = (async () => {
    if (await updateRunning) return null;
    if (!(await deps.isOpenclaw().catch(() => false))) return null;
    // Restarting ClawBox ends this process: what is known is written first.
    const record = async (r: RepairReport, restart: () => Promise<void>) => {
      await writeRecord(r).catch((err) => {
        console.error("[gateway-repair] the repair record could not be saved before the restart:", err instanceof Error ? err.message : err);
      });
      return restart();
    };
    const report = await repairSteps(trigger, deps, record);
    await writeRecord(report).catch(() => undefined);
    return report;
  })()
    .catch((err) => {
      console.error("[gateway-repair] the repair failed:", err instanceof Error ? err.message : err);
      return null;
    })
    .finally(() => {
      if (state.running === run) state.running = null;
    });
  state.running = run;
  return { started: true, updateRunning, done: run };
}
