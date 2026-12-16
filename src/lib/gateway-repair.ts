/**
 * The security scan's "is OpenClaw stuck, and can ClawBox bring it back?"
 * (TASK-3301). Deterministic, and built from what the box already has — no
 * second copy of any of it:
 *
 *   - health: the gateway health route's own test (`isPortOpen` on the gateway
 *     port, a restart ClawBox has in flight counting as "not yet") and the
 *     unit's systemd state (`getGatewayServiceHealth`: failed, or systemd's
 *     restart breaker);
 *   - repair: `runOpenclawDoctorFix` (stops the gateway, runs
 *     `openclaw doctor --fix --non-interactive` under its own budget), then
 *     `restartGateway` (the box's one way to restart clawbox-gateway, waiting
 *     for the listener), then — only when ClawBox's OWN health check fails —
 *     the `systemctl restart clawbox-setup.service` sudoers already grants.
 *
 * Stuck = the unit is failed or its restart breaker tripped, or three health
 * checks about 30 s apart all fail. A repair checks health first and runs no
 * step on a healthy gateway; it stops at the first step after which the
 * gateway answers. Nothing else, ever: no config or session deleted, no
 * reinstall, no OpenClaw update, no reboot. openclaw.json is copied before
 * doctor runs (the newest five copies are kept in data/repair-backups/).
 *
 * OpenClaw only. A Hermes box answers "not available": the repo has no restart
 * path for the Hermes harness itself (hermes-gateway.service is its messaging
 * gateway, not what the harness health probe asks).
 *
 * One repair at a time ("Repair now" and the daily scan share it).
 */

import { execFile } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";

import { DATA_DIR } from "./config-store";
import { gatewayRestartInFlight, holdGatewayRestarts } from "./gateway-restart-tracker";
import { getGatewayServiceHealth } from "./gateway-health";
import { getActiveHarness, getEdition } from "./harness";
import { sanitizeText } from "./incident-sanitize";
import { CONFIG_PATH, restartGateway, runOpenclawDoctorFix } from "./openclaw-config";
import { envPort, isPortOpen } from "./port-probe";
import { processStore } from "./process-store";
import path, { untraced } from "./runtime-path";

// Every fs and child-process call below takes a path known only at run time
// (home, /proc, /tmp, data/): each carries `turbopackIgnore` so `next build`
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
  trigger: "scan" | "owner";
  healthyBefore: boolean;
  healthyAfter: boolean;
  steps: RepairStep[];
  /** Where openclaw.json was copied before doctor ran, as a `~/…`-free name. */
  configBackup?: string;
  /** No step ran: ClawBox itself was restarting the gateway at that moment. */
  note?: "restart_in_flight";
}

export interface GatewayCheck {
  /** False on Hermes (and any box not running OpenClaw): no detection, no repair. */
  available: boolean;
  stuck: boolean;
  /** How it was told: the unit's state, or health checks that failed. */
  reason?: "unit_failed" | "restart_loop" | "no_answer";
  /** The last ~200 error lines of ClawBox's and OpenClaw's logs, redacted. */
  logs: string[];
  /** The repair the scan ran, when it was stuck and auto fixes are on. */
  repair: RepairReport | null;
}

/** The gateway health route's own port rule. */
const GATEWAY_PORT = envPort(process.env.GATEWAY_PORT, 18789);

/** The steps' reach into the box, for tests to replace. */
export interface RepairDeps {
  probe: () => Promise<boolean>;
  unitState: () => Promise<{ failed: boolean; breaker: boolean; looping: boolean }>;
  doctor: () => Promise<string>;
  restartGateway: () => Promise<void>;
  clawboxHealthy: () => Promise<boolean>;
  restartClawbox: () => Promise<void>;
  backupConfig: () => Promise<string | null>;
  sleep: (ms: number) => Promise<void>;
  isOpenclaw: () => Promise<boolean>;
  /** ClawBox itself is restarting the gateway (a settings save, an update). */
  restartInFlight: () => boolean;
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
  unitState: async () => {
    const h = await getGatewayServiceHealth();
    return {
      failed: h.activeState === "failed",
      breaker: h.breakerActive,
      looping: h.subState === "auto-restart",
    };
  },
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
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  restartInFlight: () => gatewayRestartInFlight(),
  isOpenclaw: async () => {
    const edition = getEdition();
    if (edition === "openclaw") return true;
    return edition === "dual" && (await getActiveHarness()) === "openclaw";
  },
};

/** Three checks about this far apart. */
export const STUCK_PROBE_GAP_MS = 30_000;
const STUCK_PROBES = 3;

/** Healthy now? One probe; the unit's state is not asked. */
async function healthyNow(deps: RepairDeps): Promise<boolean> {
  try {
    return await deps.probe();
  } catch {
    return false;
  }
}

/**
 * Is the gateway stuck? A failed unit or a tripped restart breaker says so at
 * once; otherwise up to three health checks STUCK_PROBE_GAP_MS apart, and any
 * one that answers means it is not.
 */
export async function detectStuck(deps: RepairDeps = DEFAULT_REPAIR_DEPS): Promise<{ stuck: boolean; reason?: GatewayCheck["reason"] }> {
  const unit = await deps.unitState().catch(() => ({ failed: false, breaker: false, looping: false }));
  if (unit.failed) return { stuck: true, reason: "unit_failed" };
  if (unit.breaker) return { stuck: true, reason: "restart_loop" };
  for (let i = 0; i < STUCK_PROBES; i += 1) {
    if (i > 0) await deps.sleep(STUCK_PROBE_GAP_MS);
    if (await healthyNow(deps)) return { stuck: false };
  }
  // A restart ClawBox itself has under way is not "stuck": leave it be.
  if (deps.restartInFlight()) return { stuck: false };
  return { stuck: true, reason: unit.looping ? "restart_loop" : "no_answer" };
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

type Checkpoint = (report: RepairReport) => Promise<void>;

interface RepairState {
  running: Promise<RepairReport | null> | null;
  /** The scans waiting on the running repair: written before it restarts ClawBox. */
  checkpoints: Checkpoint[];
  /** The running repair's pre-restart report, once written: ClawBox may end at any moment. */
  restarting: RepairReport | null;
}

const state = processStore<RepairState>("gateway-repair", () => ({ running: null, checkpoints: [], restarting: null }));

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
 * Answers null on a box that does not run OpenClaw.
 */
export function runRepair(
  trigger: RepairReport["trigger"],
  deps: RepairDeps = DEFAULT_REPAIR_DEPS,
  opts: { beforeClawboxRestart?: (report: RepairReport) => Promise<void> } = {},
): { started: boolean; done: Promise<RepairReport | null> } {
  const checkpoint = opts.beforeClawboxRestart;
  if (state.running) {
    const running = state.running;
    if (!checkpoint) return { started: false, done: running };
    // A scan joining the running repair keeps its checkpoint: written before
    // that repair restarts ClawBox, or at once when the restart already began
    // (best effort — ClawBox may end first; the next scan collects it again).
    if (!state.restarting) {
      state.checkpoints.push(checkpoint);
      return { started: false, done: running };
    }
    const saved = checkpoint(state.restarting).catch((err) => {
      console.error("[gateway-repair] the scan's result could not be saved before the restart:", err instanceof Error ? err.message : err);
    });
    return { started: false, done: saved.then(() => running) };
  }
  state.checkpoints = checkpoint ? [checkpoint] : [];
  state.restarting = null;
  const run: Promise<RepairReport | null> = (async () => {
    if (!(await deps.isOpenclaw().catch(() => false))) return null;
    // Restarting ClawBox ends this process: what is known is written first —
    // this repair's record, and (from each scan waiting on it) the scan's
    // result so far; each is tried whether or not another one failed.
    // A scan that joins while these are written is written before the restart
    // too: `restarting` (best effort from then on) is set only once nothing is
    // left to wait for, and the restart is asked for in that same step, so no
    // scan can join in between.
    const record = async (r: RepairReport, restart: () => Promise<void>) => {
      let taken = state.checkpoints.length;
      let saves = [writeRecord(r), ...state.checkpoints.map((c) => c(r))];
      let first = true;
      while (saves.length > 0) {
        const results = await Promise.allSettled(saves);
        results.forEach((res, i) => {
          if (res.status === "rejected") {
            console.error(`[gateway-repair] ${first && i === 0 ? "the repair record" : "a scan's result"} could not be saved before the restart:`, res.reason instanceof Error ? res.reason.message : res.reason);
          }
        });
        first = false;
        saves = state.checkpoints.slice(taken).map((c) => c(r));
        taken = state.checkpoints.length;
      }
      state.restarting = r;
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
      if (state.running === run) {
        state.running = null;
        state.checkpoints = [];
        state.restarting = null;
      }
    });
  state.running = run;
  return { started: true, done: run };
}

// ── logs ────────────────────────────────────────────────────────────────────

// Whole words, so a counter named `loadFailedCount=0` is not an error line.
const ERROR_LINE_RE = /\b(error|errors|fail|failed|failure|fatal|exception|panic|refused|denied|crash|crashed|timed out|timeout|unhandled|warn|warning)\b|EADDRINUSE|ECONNREFUSED|ENOENT|EACCES/i;
export const MAX_LOG_LINES = 200;

/** Redact, flatten and cut one line; drop it when nothing is left. */
export function cleanLogLine(line: string): string {
  return sanitizeText(line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim(), { maxChars: 300 });
}

/** The error lines of a log, newest last, at most `max`. */
export function errorLines(text: string, max: number): string[] {
  return text.split("\n").filter((l) => ERROR_LINE_RE.test(l)).slice(-max).map(cleanLogLine).filter(Boolean);
}

function journalTail(units: string[]): Promise<string> {
  return new Promise((resolve) => {
    const args = ["--no-pager", "-o", "short-iso", "-n", "600", ...units.flatMap((u) => ["-u", u])];
    execFile("/usr/bin/journalctl", args, { cwd: "/", timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => resolve(typeof stdout === "string" ? stdout : ""));
  });
}

/** OpenClaw's own log file for today, /tmp/openclaw/openclaw-YYYY-MM-DD.log; its last 256 KiB. */
async function openclawLogTail(now = new Date()): Promise<string> {
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const file = path.join("/tmp", "openclaw", `openclaw-${day}.log`);
  try {
    // Opened first, never through a link (O_NOFOLLOW), and judged by the open
    // file itself: nothing can change between the check and the read.
    // /tmp is shared: the folder must be a real one of our own, and a FIFO
    // (O_NONBLOCK) cannot hold the open.
    const dir = await fs.lstat(/* turbopackIgnore: true */ path.dirname(file));
    if (!dir.isDirectory() || dir.uid !== process.getuid?.()) return "";
    const handle = await fs.open(/* turbopackIgnore: true */ file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      const st = await handle.stat();
      if (!st.isFile()) return "";
      const len = Math.min(st.size, 256 * 1024);
      const buf = Buffer.alloc(len);
      await handle.read(buf, 0, len, st.size - len);
      return buf.toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return "";
  }
}

/** ClawBox's and (on OpenClaw) the gateway's recent error lines, redacted, at most MAX_LOG_LINES. */
export async function collectErrorLogs(openclaw: boolean): Promise<string[]> {
  const units = openclaw ? ["clawbox-setup.service", "clawbox-gateway.service"] : ["clawbox-setup.service"];
  const [journal, file] = await Promise.all([journalTail(units), openclaw ? openclawLogTail() : Promise.resolve("")]);
  const fromFile = errorLines(file, 50).map((l) => `openclaw.log: ${l}`);
  return [...errorLines(journal, MAX_LOG_LINES - fromFile.length), ...fromFile];
}

/**
 * The scan's gateway section: detection on OpenClaw, the logs, and the repair
 * when the gateway is stuck and the owner turned auto fixes on.
 */
export async function checkGateway(
  autoFix: boolean,
  deps: RepairDeps = DEFAULT_REPAIR_DEPS,
  opts: { beforeClawboxRestart?: (report: RepairReport) => Promise<void> } = {},
): Promise<GatewayCheck> {
  const openclaw = await deps.isOpenclaw().catch(() => false);
  if (!openclaw) {
    return { available: false, stuck: false, logs: await collectErrorLogs(false).catch(() => []), repair: null };
  }
  const { stuck, reason } = await detectStuck(deps);
  const logs = await collectErrorLogs(true).catch(() => []);
  const repair = stuck && autoFix ? await runRepair("scan", deps, opts).done : null;
  return { available: true, stuck, ...(reason ? { reason } : {}), logs, repair };
}
