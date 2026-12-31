/**
 * ClawKeep memory-management bridge.
 *
 * Gives the Memory Shard UI a deliberately small, sanitised view of the index
 * and a persistent, single-flight way to trigger incremental/full indexing. Raw
 * CLI output, database paths and provider errors never cross the API boundary.
 *
 * TWO ARMS BEHIND ONE FACE, chosen per call by `openclawIsAbsent()`. Where
 * there is an OpenClaw, OpenClaw owns the index and its embedding provider and
 * this module drives its CLI. On the Hermes SKU there is no such index to drive
 * — that harness ships none — so ClawBox owns one itself
 * (`src/lib/memory-index-local.ts`) and this module drives that instead.
 *
 * The seam is deliberately narrow: the local arm answers the SAME status JSON
 * the CLI does and runs behind the SAME lock, state file and reconcile, so
 * `parseMemoryStatus`, the health rules, the error-code catalogue and every
 * screen and locale pack downstream are shared rather than duplicated. The
 * predicate is `openclawIsAbsent()` and never `hasHermesHarness()`: on a `dual`
 * box the openclaw binary exists and its index is the one that must keep being
 * used, under either harness.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path, { untraced } from "@/lib/runtime-path";
import { getMemoryShardEnabled, getMemoryShardSetupComplete } from "@/lib/memory-shard";
import { planGateFor, type PlanGate } from "@/lib/paid-plan-gate";
import { readPlanGate } from "@/lib/paid-plan-gate-server";

import { CLAWKEEP_DATA_DIR } from "@/lib/clawkeep";
import { CONFIG_PATH, findOpenclawBin, openclawIsAbsent } from "@/lib/openclaw-config";
import { askOpenclawGateway, openclawGatewayRuns, startOpenclawGatewayAfterOffline, stopOpenclawGatewayForOffline } from "@/lib/openclaw-auth-ops";
import { resolveMemoryEmbedder } from "@/lib/memory-embedder";
import {
  IndexPassAbortedError,
  IndexRebuildRequiredError,
  localMemoryStatusJson,
  runLocalIndexPass,
  type LocalIndexProgress,
  type LocalIndexProgressReporter,
} from "@/lib/memory-index-local";
import { isLoopbackBaseUrl } from "@/lib/embed-runtime-ids";
import { getEmbedProvisioningStatus, getEmbedProxyBaseUrl, isEmbedHealthy } from "@/lib/embed-server";
import { memoryStatusTimeoutMs } from "@/lib/memory-status-timeout";
import {
  memoryIndexStallMs,
  progressMark,
  stallMinutes,
  staleRunVerdict,
  startStallWatchdog,
  type StallWatchdog,
} from "@/lib/memory-index-stall";
import { processStore } from "@/lib/process-store";
import { processStartKey } from "@/lib/process-identity";
import { memoryReindexAdvice, type MemoryReindexAdvice } from "@/lib/memory-reindex-advice";
import { isOpenclawMaintenanceRefusal, withOpenclawMaintenanceRetry } from "@/lib/openclaw-maintenance";
import { FALLBACK_AGENT_ID, openclawDefaultAgentId } from "@/lib/openclaw-default-agent";
import {
  countIndexChunks,
  indexWriteMark,
  scratchIndexNames,
  createIndexProgressReader,
  openclawAgentDbPath,
  ptyHostArgs,
} from "@/lib/openclaw-index-progress";

export type MemoryScheduleFrequency = "daily" | "weekly";
export type MemoryIndexMode = "incremental" | "full";
export type MemoryIndexTrigger = "manual" | "schedule";
export type MemoryRunStatus = "idle" | "running" | "succeeded" | "failed";

/**
 * Stable, language-independent names for the sentences below.
 *
 * Every other ClawBox route carries a `code` beside its English `error`, and
 * this one did not: the panel could only print the server's English, so a
 * German desktop showed "The index does not match the configured embedding
 * model" among its own labels. The English stays — it is the floor for a
 * surface whose locale pack has not caught up — but the code is what a screen
 * words for itself.
 */
export type MemoryStatusErrorCode =
  | "index_rebuild_required"
  | "embedder_unavailable"
  | "index_keyword_only"
  | "index_identity_mismatched"
  | "index_identity_missing"
  | "provider_mismatch"
  | "provider_degraded"
  | "status_unavailable";

export type MemoryRunErrorCode =
  | "stalled"
  /** No pass is cut at a fixed age any more (TASK-2431); kept so a record an
   *  older build wrote, and `timeout`'s own exit 124, still read. */
  | "timed_out"
  | "interrupted"
  | "migration_busy"
  | "openclaw_missing"
  | "provider_mismatch"
  | "index_failed"
  | "full_reindex_required";

const RUN_ERROR_CODES = new Set<string>([
  "stalled",
  "timed_out",
  "interrupted",
  "migration_busy",
  "openclaw_missing",
  "provider_mismatch",
  "index_failed",
  "full_reindex_required",
]);

export interface MemoryIndexSchedule {
  enabled: boolean;
  frequency: MemoryScheduleFrequency;
  /** HH:MM in device-local time. */
  timeOfDay: string;
  /** 0=Sunday ... 6=Saturday. */
  weekday: number;
}

/**
 * How far the pass that is going has got.
 *
 * Only ever present while a run is `running`, and only where the pass can
 * actually count. ClawBox's own indexer knows how many files the scan found
 * and how many it has finished with. `openclaw memory index` reports the same
 * two numbers only to a terminal (`createCliProgress` answers the no-op
 * reporter for a non-TTY stream unless the fallback is `log`, and the memory
 * command asks for `line`), so its pass is run on a pseudo-terminal and the
 * counts are read off the reporter, with chunks counted in the index it is
 * writing — see openclaw-index-progress.ts. On a box with no terminal host the
 * field stays `null`, on purpose, and the card draws a bar with no percentage
 * rather than inventing one.
 *
 * FILES are the fraction and chunks are only a figure: the chunk total is not
 * knowable until every file has been read, and a bar whose 100% moves is worse
 * than no bar at all.
 */
export interface MemoryIndexProgress {
  /** Files the pass has finished with — indexed, skipped or refused alike. */
  filesDone: number;
  /** Files its scan found. 0 while the scan is still walking. */
  filesTotal: number;
  /** Chunks in the index as the pass has left it so far. */
  chunks: number;
}

interface PersistedMemoryRunState {
  status: MemoryRunStatus;
  mode: MemoryIndexMode | "";
  trigger: MemoryIndexTrigger | "";
  startedAtMs: number;
  finishedAtMs: number;
  durationMs: number;
  error: string;
  /** The `error` above, as a name a UI can translate. Empty on a state file
   *  written before the codes existed, which is why no surface may key its
   *  rendering on the code alone. */
  errorCode: MemoryRunErrorCode | "";
  /** Null when the run is not going, and on an arm that cannot count. */
  progress: MemoryIndexProgress | null;
  /** Internal only. Never returned by publicMemoryRunState(). */
  childPid: number;
  /**
   * WHICH process `childPid` names (`processStartKey`): the boot it belongs to
   * and when it started. Internal only, like the pid.
   *
   * A pass may run for as long as it needs, so nothing but this tells a run
   * that is going from a record left by a power cut whose pid another process
   * has since been given. Empty on a record with no child yet, and on one
   * written before the field existed — whose pass did not outlive the web
   * server that started it, so it reads as lost, which is what it is.
   */
  childStartKey: string;
  /**
   * Internal only: when the pass last MOVED (see memory-index-stall.ts), 0
   * until it first does. What a process that is not supervising the pass
   * judges a stall by — the supervising one has its own watchdog.
   */
  progressAtMs: number;
  /**
   * Internal only: the process supervising the pass, written with the very
   * first record — before the spawn, so before any pid of the pass's own. A
   * reader in another process takes the run for going while this is still
   * that process, whatever `childPid` names at that moment: during the wait
   * between two OpenClaw attempts it names the attempt that has exited, and
   * the write that would name the next one is not ordered against that reader.
   */
  supervisorPid: number;
  /**
   * Internal only: WHICH process `supervisorPid` names (`processStartKey`),
   * so a pid a later process has been given — after a power cut — is never
   * taken for the supervisor. Empty where it could not be read.
   */
  supervisorStartKey: string;
}

export type MemoryRunState = Omit<
  PersistedMemoryRunState,
  "childPid" | "childStartKey" | "progressAtMs" | "supervisorPid" | "supervisorStartKey"
>;

export interface ClawKeepMemoryStatus {
  available: boolean;
  /**
   * The OpenClaw agent this reading is about: the box's default agent
   * (`@/lib/openclaw-default-agent`), which is not always called "main". One
   * agent's index; a box with several reports the default one.
   */
  agentId: string;
  provider: string;
  model: string;
  location: "local" | "cloud" | "disabled" | "unknown";
  health: "healthy" | "degraded" | "unavailable" | "unknown";
  semanticAvailable: boolean;
  indexIdentity: "valid" | "missing" | "mismatched" | "unknown";
  /**
   * WHY the identity does not match, as the core's own short name for it —
   * `chunking_version` for the 4.0 case, empty when it names none.
   *
   * A name, never the core's sentence: the reason string is CLI-generated
   * English and this field is read by a panel that words itself in ten
   * languages. It is also what separates "a different model built this index"
   * from "the update changed how text is cut up", which are the same
   * `mismatched` to everything else and two different sentences to the owner.
   */
  indexIdentityCode: string;
  /**
   * The provider the CONFIG asked for, when the core reports it, as against
   * `provider`, which is the one it actually ended up using. They differ
   * exactly when the core could not honour the configuration and fell back —
   * the state a box lands in when `memory.search` survives an update
   * half-written. Empty on a core that does not report it.
   */
  requestedProvider: string;
  /** Stable, non-secret digest of provider/model/sources. */
  fingerprint: string;
  /** The owner's switch for Memory Shard. Off on a box that has not been set
   *  up: indexing used to be unconditional, with no consent anywhere. */
  enabled: boolean;
  /** False until the owner finishes the setup wizard. The app shows the wizard
   *  instead of the index card while it is. */
  setupComplete: boolean;
  /**
   * Does this box's ClawBox AI plan pay for Memory Shard, and which plan is on
   * record? Owner's decision, 2026-09-14: Pro or Max.
   *
   * REPORTED here, enforced by `clawkeep/memory/enable`. A box already
   * indexing when its subscription lapsed is never auto-disabled; this is what
   * lets a panel say what is missing instead of leaving the owner to find out
   * at the button.
   */
  planGate: PlanGate;
  sourceCount: number;
  files: number;
  chunks: number;
  vectors: number;
  pendingFiles: number;
  failedItems: number;
  dirty: boolean;
  indexBytes: number;
  error: string;
  /** `error`'s stable name, for a surface that words it in the owner's
   *  language. Empty exactly when `error` is. */
  errorCode: MemoryStatusErrorCode | "";
  run: MemoryRunState;
  schedule: MemoryIndexSchedule;
  nextRunAtMs: number;
  /**
   * Why the index wants a pass, and which one — the reading of the fields
   * above that `memoryReindexAdvice` makes. Set by `getMemoryStatus`; absent
   * from the raw probe readings it is built on.
   */
  reindex?: MemoryReindexAdvice;
  /**
   * No automatic keyword-only rebuild on this reading: the embedder's own probe
   * did not pass, or none is set and no probe passed. For `rebuildKeywordOnlyIndex` alone;
   * `getMemoryStatus` leaves it out of its answer.
   */
  autoRebuildHeld?: boolean;
}

export const DEFAULT_MEMORY_SCHEDULE: MemoryIndexSchedule = {
  enabled: false,
  frequency: "daily",
  timeOfDay: "03:00",
  weekday: 0,
};

/**
 * The lock `scripts/ensure-local-embeddings.sh` already holds while it pulls a
 * model, flips the provider and forces a reindex at gateway start. A UI
 * reindex must not run alongside that: the two would be indexing for different
 * embedding dimensions at the same time. Taking the SAME file through `flock`
 * is what makes them mutually exclusive across processes — an in-process lock
 * cannot see a shell script.
 */
const EMBED_MIGRATION_LOCK =
  process.env.CLAWKEEP_MEMORY_EMBED_LOCK?.trim()
  || path.join(os.homedir(), "clawbox", "data", "local-embeddings.state.lock");
/** `flock -E` exit code for "someone else holds it", distinct from a failure. */
const LOCK_BUSY_EXIT = 75;
/**
 * What `flock` exits with when it cannot exec the command: 69 (EX_UNAVAILABLE)
 * on the util-linux 2.37 this box ships, 126/127 on newer releases and on a
 * shell. `findOpenclawBin` falls back to the bare name when nothing is
 * installed, so a missing OpenClaw reaches flock and comes back as one of these.
 */
const EXEC_FAILURE_EXITS = new Set([69, 126, 127]);
/** How long a SIGTERM gets to close SQLite cleanly before SIGKILL follows. */
const TERMINATE_GRACE_MS = 5_000;
/**
 * How long a pass that was given up on (a stop, the stall watchdog) may take
 * to end before its run is settled without it. The OpenClaw arm ends within
 * TERMINATE_GRACE_MS; the local arm at its next check of the signal, which an
 * extraction (60 s budget each) can hold off for up to a minute.
 */
const ABANDON_SETTLE_MS = 2 * 60_000;
/**
 * The floor between two progress writes. Half the card's fast poll (3 s), so
 * every read it makes carries a figure that moved, without the pass paying an
 * atomic write per file.
 */
const PROGRESS_WRITE_EVERY_MS = 1_500;
/** Writes of the record that says how a pass ended, before giving up on it. */
const SETTLED_WRITE_ATTEMPTS = 4;
/** Backoff between them, times the attempt: 0.25 s, 0.5 s, 0.75 s. */
const SETTLED_WRITE_RETRY_MS = 250;

const SCHEDULE_PATH = path.join(CLAWKEEP_DATA_DIR, "memory-index-schedule.json");
const RUN_STATE_PATH = path.join(CLAWKEEP_DATA_DIR, "memory-index-state.json");
const RUN_LOCK_PATH = path.join(CLAWKEEP_DATA_DIR, "memory-index.lock");
// Two minutes: the probe boots a whole OpenClaw process, and what it reports
// (provider, model, index health) changes through indexing runs — which call
// invalidateMemoryStatusCache — not on its own. Settings → Local AI polls the
// inventory every five seconds, so a short TTL here is a background OpenClaw
// boot every few polls.
const STATUS_CACHE_MS = 120_000;
const STATUS_TIMEOUT_MS = memoryStatusTimeoutMs(process.env.CLAWKEEP_MEMORY_STATUS_TIMEOUT_MS);
// NO LIMIT ON HOW LONG A PASS MAY RUN. There was one — two hours — and a full
// re-embed that needs longer could never finish under it: on a box with 18,114
// files and the 4B on-box model the pass was cut at the two-hour mark, and the
// rebuild it had not finished was never published (OpenClaw publishes only a
// complete one) — so the index stayed the one that needed rebuilding, however
// many times the pass was started. A pass ends when it is done, when it
// fails, when the owner stops it, or when it has stopped MOVING for the stall
// window (TASK-2431, `indexStallMs` below): age is never the reason.
/**
 * How long a pass may go without progress before it counts as stuck (see
 * memory-index-stall.ts). Read per pass, so an environment that changes it (a
 * test, a board check) does not need a reload.
 */
function indexStallMs(): number {
  return memoryIndexStallMs(process.env.CLAWKEEP_MEMORY_INDEX_STALL_MS);
}
const LOCK_START_GRACE_MS = 30_000;

/** The pause before the one retry of the gateway start after an OpenClaw index pass. */
let gatewayRestartRetryPauseMs = 15_000;

/** Tests only. */
export function _setGatewayRestartRetryPauseForTests(ms: number): void {
  gatewayRestartRetryPauseMs = ms;
}
const MAX_STATUS_OUTPUT_BYTES = 2 * 1024 * 1024;

const EMPTY_RUN_STATE: PersistedMemoryRunState = {
  status: "idle",
  mode: "",
  trigger: "",
  startedAtMs: 0,
  finishedAtMs: 0,
  durationMs: 0,
  error: "",
  errorCode: "",
  progress: null,
  childPid: 0,
  childStartKey: "",
  progressAtMs: 0,
  supervisorPid: 0,
  supervisorStartKey: "",
};

let writeSeq = 0;
let cachedStatus: ClawKeepMemoryStatus | null = null;
let cachedStatusAtMs = 0;
let statusInFlight: Promise<ClawKeepMemoryStatus> | null = null;
/**
 * Bumped by every invalidation. A probe that was already running when a run
 * finished reports the index as it was mid-run; comparing the generation it
 * started under with the current one is how that answer is caught — probed
 * once more before it is stored (`probeMemoryStatusSettled`), and kept from
 * being served as fresh for the next two minutes when the retry straddles as
 * well.
 */
let statusGeneration = 0;
/**
 * True while the cached reading is of an index that a run has changed since,
 * or was changing while the probe read it: set by a probe that found a run
 * going when it came back, and by every run's finish (whatever the cache
 * holds then predates the pass — the post-run probe has not answered yet).
 * Cleared only by a probe that came back with no run going and no
 * invalidation under it.
 *
 * WHILE a run is going such a reading is still answered at once — nothing
 * better exists until the pass ends, and blocking every read for the whole
 * pass is the defect `invalidateMemoryStatusCache`'s comment names. Once no
 * run is going, `getMemoryStatus` WAITS for the probe instead of serving it:
 * that read is the one that flips the card out of "running", and answered
 * from the old reading it drew the amber "Run a full reindex" banner over an
 * index that had just been rebuilt (F-C of the real-browser sweep). A stale
 * reading past the TTL is a different thing and is still served at once.
 */
let cachedStatusUnsettled = false;

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function finiteNonNegative(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function cleanString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

async function ensureDataDir(): Promise<void> {
  await fs.mkdir(CLAWKEEP_DATA_DIR, { recursive: true, mode: 0o700 });
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await ensureDataDir();
  const tmp = untraced(`${file}.tmp.${process.pid}.${++writeSeq}`);
  await fs.writeFile(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.rename(tmp, file);
}

function sanitiseMemorySchedule(value: unknown): MemoryIndexSchedule {
  const raw = asRecord(value);
  const frequency: MemoryScheduleFrequency = raw.frequency === "weekly" ? "weekly" : "daily";
  // Real hours and minutes, not just "two digits, colon, two digits". `25:99`
  // used to pass this check and persist, and computeNextMemoryRunMs then
  // returned 0 for it — an "enabled" schedule that could never fire, which is
  // precisely the silently-half-applied setting this panel exists to expose.
  const timeOfDay = typeof raw.timeOfDay === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(raw.timeOfDay)
    ? raw.timeOfDay
    : DEFAULT_MEMORY_SCHEDULE.timeOfDay;
  const weekdayRaw = Number(raw.weekday);
  const weekday = Number.isInteger(weekdayRaw) && weekdayRaw >= 0 && weekdayRaw <= 6
    ? weekdayRaw
    : DEFAULT_MEMORY_SCHEDULE.weekday;
  return {
    enabled: raw.enabled === true,
    frequency,
    timeOfDay,
    weekday,
  };
}

export async function readMemorySchedule(): Promise<MemoryIndexSchedule> {
  try {
    return sanitiseMemorySchedule(JSON.parse(await fs.readFile(SCHEDULE_PATH, "utf8")));
  } catch {
    return { ...DEFAULT_MEMORY_SCHEDULE };
  }
}

export async function writeMemorySchedule(value: unknown): Promise<MemoryIndexSchedule> {
  const schedule = sanitiseMemorySchedule(value);
  await writeJsonAtomic(SCHEDULE_PATH, schedule);
  return schedule;
}

export function computeNextMemoryRunMs(schedule: MemoryIndexSchedule, now: Date): number {
  if (!schedule.enabled) return 0;
  const [hour, minute] = schedule.timeOfDay.split(":").map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return 0;
  }
  const candidate = new Date(now);
  candidate.setHours(hour, minute, 0, 0);
  if (schedule.frequency === "daily") {
    if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
    return candidate.getTime();
  }
  for (let hops = 0; hops < 9; hops++) {
    if (candidate.getDay() === schedule.weekday && candidate.getTime() > now.getTime()) {
      return candidate.getTime();
    }
    candidate.setDate(candidate.getDate() + 1);
  }
  return 0;
}

function sanitiseRunState(value: unknown): PersistedMemoryRunState {
  const raw = asRecord(value);
  const status: MemoryRunStatus = raw.status === "running" || raw.status === "succeeded" || raw.status === "failed"
    ? raw.status
    : "idle";
  return {
    status,
    mode: raw.mode === "full" || raw.mode === "incremental" ? raw.mode : "",
    trigger: raw.trigger === "manual" || raw.trigger === "schedule" ? raw.trigger : "",
    startedAtMs: finiteNonNegative(raw.startedAtMs),
    finishedAtMs: finiteNonNegative(raw.finishedAtMs),
    durationMs: finiteNonNegative(raw.durationMs),
    // Only our own fixed public strings are persisted, never CLI output.
    error: typeof raw.error === "string" && raw.error.length <= 240 ? raw.error : "",
    // An unknown name is dropped rather than passed through: this field exists
    // so a surface can look up a translation by it, and a state file written
    // by an older build carries none at all.
    errorCode: typeof raw.errorCode === "string" && RUN_ERROR_CODES.has(raw.errorCode)
      ? raw.errorCode as MemoryRunErrorCode
      : "",
    // Only for a run that is going: a settled record carrying a bar's numbers
    // would have a screen drawing one over a finished pass.
    progress: status === "running" ? sanitiseProgress(raw.progress) : null,
    childPid: Number.isSafeInteger(raw.childPid) && Number(raw.childPid) > 0 ? Number(raw.childPid) : 0,
    childStartKey: typeof raw.childStartKey === "string" ? raw.childStartKey.slice(0, 128) : "",
    progressAtMs: status === "running" ? finiteNonNegative(raw.progressAtMs) : 0,
    supervisorPid: status === "running" && Number.isSafeInteger(raw.supervisorPid) && Number(raw.supervisorPid) > 0
      ? Number(raw.supervisorPid)
      : 0,
    supervisorStartKey: status === "running" && typeof raw.supervisorStartKey === "string"
      ? raw.supervisorStartKey.slice(0, 128)
      : "",
  };
}

/**
 * A progress record off disk, or null.
 *
 * Whole non-negative counts, and `filesDone` is never allowed past
 * `filesTotal` — a fraction over 1 is the one value that would make the bar
 * visibly lie, and the file this comes from is written by another copy of this
 * module while the pass runs, so it is read as untrusted like everything else
 * here. A record with no total at all is kept: that is the honest shape of a
 * pass whose scan is still walking, and the card draws it without a
 * percentage.
 */
function sanitiseProgress(value: unknown): MemoryIndexProgress | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const whole = (v: unknown) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  };
  const filesTotal = whole(raw.filesTotal);
  return {
    filesDone: filesTotal > 0 ? Math.min(whole(raw.filesDone), filesTotal) : whole(raw.filesDone),
    filesTotal,
    chunks: whole(raw.chunks),
  };
}

async function readPersistedRunState(): Promise<PersistedMemoryRunState> {
  try {
    return sanitiseRunState(JSON.parse(await fs.readFile(RUN_STATE_PATH, "utf8")));
  } catch {
    return { ...EMPTY_RUN_STATE };
  }
}

async function writeRunState(state: PersistedMemoryRunState): Promise<void> {
  await writeJsonAtomic(RUN_STATE_PATH, state);
}

/**
 * The UI's copy of a run.
 *
 * An explicit allow-list rather than `{ childPid, ...rest }`: with a rest
 * spread, the next internal field somebody adds to the persisted shape ships
 * itself to the browser by default. Here it does not.
 */
function publicMemoryRunState(state: PersistedMemoryRunState): MemoryRunState {
  const { status, mode, trigger, startedAtMs, finishedAtMs, durationMs, error, errorCode, progress } = state;
  return { status, mode, trigger, startedAtMs, finishedAtMs, durationMs, error, errorCode, progress };
}

/**
 * Whether the process a run record names is still THAT process.
 *
 * The pid and the start key together, never the pid alone. A pass has no time
 * limit, so a record's age says nothing about it any more — and the age was
 * what used to free a record whose pid had been reused: a box that loses power
 * mid-index comes back with "running" on disk beside a low pid, which some
 * other process holds a few seconds into the next boot. Read by the pid alone
 * that run would be going for ever, with the lock held and every later pass
 * refused. A record with a pid and no key is from a build before the key, and
 * reads as lost for the reason `childStartKey` gives.
 */
function recordedChildIsAlive(run: RunChild): boolean {
  if (!run.childPid || !run.childStartKey) return false;
  return processStartKey(run.childPid) === run.childStartKey;
}

/** The two fields of a run record that say which process is doing the work. */
type RunChild = Pick<PersistedMemoryRunState, "childPid" | "childStartKey">;

/**
 * Pids of the passes THIS process started and has not finished settling.
 *
 * A pass's process is reaped a moment before its end is written down: Node
 * collects the exit, then the pipes close, then `finish` writes the settled
 * record. A status read inside that gap found "running" beside a pid that no
 * longer exists and wrote "interrupted" over a pass that had succeeded — the
 * card's three-second poll was enough to hit it, and a poll ten times faster
 * hit it every few runs. The process doing the supervising knows the pass is
 * not lost, so its word counts. Process-wide rather than per module copy
 * (see process-store.ts): the scheduler's copy starts passes that the routes'
 * copy reads.
 */
function settlingPasses(): Set<number> {
  return processStore("clawkeep-memory.settling-passes", () => new Set<number>());
}

/**
 * The pass this process is supervising, so a stop can reach it: the
 * `IndexPass` handle lives only inside `startMemoryIndex`, and on the local arm
 * the run record's `childPid` is this web server's own pid, so signalling by
 * pid would stop the server rather than the pass. Keyed by the run's
 * `startedAtMs`, so a stop aimed at a run that has since ended cannot reach the
 * next one. Process-wide for the same reason as `settlingPasses`.
 */
interface SupervisedPass {
  startedAtMs: number;
  abandon(): void;
  /** Set by `stopMemoryIndex`, read by `finish` to say "stopped" rather than "interrupted". */
  stopRequested: boolean;
  /**
   * The pass's own work is over (the OpenClaw arm, while the gateway is being
   * started again): there is nothing left to stop, and a stop taken now
   * would record a pass that finished as a stopped one.
   */
  readonly workEnded: boolean;
}

function supervisedPass(): { current: SupervisedPass | null } {
  return processStore("clawkeep-memory.supervised-pass", () => ({ current: null as SupervisedPass | null }));
}

/**
 * The end of the last pass this process started, through everything its
 * `finish` does: the settled record, the freed lock and the status refresh
 * behind it. Process-wide for the same reason as `supervisedPass`.
 */
function passSettling(): { current: Promise<void> | null } {
  return processStore("clawkeep-memory.pass-settling", () => ({ current: null as Promise<void> | null }));
}

/**
 * Resolves once the last pass this process started has settled completely,
 * the status refresh its `finish` starts included. The run-state file reads
 * "succeeded" before that refresh has even begun, so a caller that must know
 * nothing the pass set off is still running (a test about to remove the
 * directory the refresh reads) waits on this, not on the file. Never rejects;
 * resolves at once when this process started no pass.
 */
export function memoryPassSettled(): Promise<void> {
  return (passSettling().current ?? Promise.resolve()).catch(() => { /* settled either way */ });
}

function runIsAlive(run: RunChild): boolean {
  return recordedChildIsAlive(run) || (run.childPid > 0 && settlingPasses().has(run.childPid));
}

const INTERRUPTED_MESSAGE = "Indexing was interrupted. Run it again.";
const INTERRUPTED_FAILURE = { error: INTERRUPTED_MESSAGE, errorCode: "interrupted" as const };
/**
 * A pass that stopped moving (TASK-2431): nothing it reports — files, chunks,
 * passages, documents — changed for the stall window, so it was ended rather
 * than left holding the lock for ever. Said in plain words, and without the
 * window's length: it is configurable, and a sentence that names thirty
 * minutes on a box set to five would be untrue. Unlike the old two-hour
 * "timed out", it is never the verdict on a pass that was working.
 */
const STALLED_FAILURE = {
  error: "Indexing made no progress for a long time and was stopped. Run it again.",
  errorCode: "stalled" as const,
};

/**
 * Is this process the one supervising the run this record is about? Then its
 * watchdog judges a stall, with progress the throttled record does not carry
 * yet, and no reader here second-guesses it.
 */
function supervisedHere(state: PersistedMemoryRunState): boolean {
  return supervisedPass().current?.startedAtMs === state.startedAtMs
    || (state.childPid > 0 && settlingPasses().has(state.childPid));
}

/**
 * What a `running` record really is (TASK-2431): process liveness plus the
 * stall rule, never its age. `going` for a pass still in its start grace
 * (the record is written before the spawn), for one this process supervises,
 * for one whose supervisor is verifiably still the process that started it,
 * and for one whose process is still THAT process (`runIsAlive`, the start
 * key) and which moved inside the window.
 */
function runningRecordVerdict(state: PersistedMemoryRunState): "going" | "lost" | "stalled" {
  const now = Date.now();
  const age = now - state.startedAtMs;
  if (state.childPid === 0 && age >= 0 && age < LOCK_START_GRACE_MS) return "going";
  if (supervisedHere(state)) return "going";
  // This process is the supervisor on record and holds no such pass: the pass
  // is over. Its settled record never reached the disk (a full one — `finish`
  // gives up on it after SETTLED_WRITE_ATTEMPTS and frees the lock all the
  // same), or this is a new process that was handed the pid. Either way
  // nothing is running, and no later pass may be refused over it.
  // A claim this process is still starting (a gateway stop can take minutes,
  // and a clock that went back can make its record look younger than zero) is
  // going, whatever its age says.
  if (state.supervisorPid === process.pid) return startingClaims().has(state.startedAtMs) ? "going" : "lost";
  // A supervisor that is verifiably still the process that started the pass
  // judges it itself: its watchdog ends a pass that stops moving and settles
  // the run within ABANDON_SETTLE_MS of that. A reader elsewhere going by a
  // record whose writes are late — the throttle, a slow disk, the wait
  // between two OpenClaw attempts — must not take the lock from under it.
  if (supervisorVerified(state)) return "going";
  // A record from a build before the stall rule names no supervisor and
  // carries no progress mark, so there is nothing to judge a stall by: its
  // process decides, as it did for the build that wrote it.
  if (state.supervisorPid === 0) return runIsAlive(state) ? "going" : "lost";
  return staleRunVerdict(
    { startedAtMs: state.startedAtMs, progressAtMs: state.progressAtMs, alive: runIsAlive(state) },
    now,
    // The record carries the pass's last move at most PROGRESS_WRITE_EVERY_MS
    // late, and a write takes time: a window set in seconds must not read
    // that lag as a stall.
    indexStallMs() + RECORD_LAG_MS,
  );
}

/**
 * The `startedAtMs` stamps of runs this process has claimed and not yet put
 * under supervision (see startMemoryIndex). Process-wide like the pass.
 */
function startingClaims(): Set<number> {
  return processStore("clawkeep-memory.starting-claims", () => new Set<number>());
}

/** How far behind the pass a reader of its record may be. */
const RECORD_LAG_MS = 5_000;

/** The recorded supervisor is still THAT process: the pid and its start key (`processStartKey`). */
function supervisorVerified(state: PersistedMemoryRunState): boolean {
  return state.supervisorPid > 0
    && Boolean(state.supervisorStartKey)
    && processStartKey(state.supervisorPid) === state.supervisorStartKey;
}

/**
 * A stalled record whose indexer outlived the process that supervised it — a
 * server stopped some other way than through its unit, whose cgroup would
 * have taken the child with it. Left running, it keeps EMBED_MIGRATION_LOCK
 * and every later pass ends `migration_busy`; so it is ended before the run
 * lock is freed, the way `terminate` ends one, and only while the pid is
 * still the process the record names (`recordedChildIsAlive`, the start key):
 * never one that was handed the number since. Never the local arm's pid,
 * which is a web server's own.
 */
async function stopOrphanedIndexer(state: PersistedMemoryRunState): Promise<void> {
  const pid = state.childPid;
  if (pid <= 0 || pid === process.pid || pid === state.supervisorPid || settlingPasses().has(pid)) return;
  // Not an orphan while the process supervising it lives: its own watchdog
  // ends it, and settles the run.
  if (supervisorVerified(state)) return;
  if (!recordedChildIsAlive(state)) return;
  console.warn(`[clawkeep-memory] ending the stalled ${state.mode || "index"} pass's indexer, which no ClawBox process supervises any more`);
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let waited = 0; waited < TERMINATE_GRACE_MS && recordedChildIsAlive(state); waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (recordedChildIsAlive(state)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  }
}

/**
 * Settles a `running` record. `rejudge` is for a reconcile (a reader that
 * found the record lost or stalled): the record is judged once more on the
 * fresh read, and one that has moved since is left as it is. The supervisor's
 * own call (a gateway stop that failed before the spawn) settles it as is.
 */
async function markInterrupted(
  state: PersistedMemoryRunState,
  failure: { error: string; errorCode: MemoryRunErrorCode } = INTERRUPTED_FAILURE,
  rejudge = false,
): Promise<PersistedMemoryRunState> {
  // Read once more before overwriting: the record this verdict was reached on
  // may be the "running" row the pass's own `finish` has just replaced with
  // how it really ended, and that answer is the better one.
  const current = await readPersistedRunState();
  if (current.status !== "running" || current.startedAtMs !== state.startedAtMs) return current;
  // And judged once more on that fresh read: a record that has moved since —
  // a newer pid, a newer `progressAtMs` — is going, and is left as it is.
  if (rejudge && runningRecordVerdict(current) === "going") return current;
  const finishedAtMs = Date.now();
  const failed: PersistedMemoryRunState = {
    ...current,
    status: "failed",
    finishedAtMs,
    durationMs: current.startedAtMs ? Math.max(0, finishedAtMs - current.startedAtMs) : 0,
    error: failure.error,
    errorCode: failure.errorCode,
    progress: null,
    childPid: 0,
    childStartKey: "",
    progressAtMs: 0,
    supervisorPid: 0,
    supervisorStartKey: "",
  };
  await writeRunState(failed);
  await fs.rm(RUN_LOCK_PATH, { recursive: true, force: true });
  return failed;
}

/**
 * One section, in this process, for judging and settling a run record and for
 * taking the run lock. `markInterrupted` re-reads, checks, writes and frees
 * the lock across awaits: two readers settling the same stale record, or one
 * settling it while a start judges the lock (`acquireRunLockInSection`), could otherwise free
 * the lock of a pass that started in between. Process-wide like the pass
 * itself (see process-store.ts).
 */
function runRecordSection<T>(work: () => Promise<T>): Promise<T> {
  const section = processStore("clawkeep-memory.run-record-section", () => ({ tail: Promise.resolve() as Promise<unknown> }));
  const turn = section.tail.then(work, work);
  section.tail = turn.catch(() => undefined);
  return turn;
}

/**
 * A `running` record a reader found is not going: a stalled one's orphaned
 * indexer is ended first, then the run is settled as `stalled` or
 * `interrupted`.
 */
async function settleStaleRun(
  state: PersistedMemoryRunState,
  verdict: "lost" | "stalled",
): Promise<PersistedMemoryRunState> {
  if (verdict === "stalled") await stopOrphanedIndexer(state);
  return markInterrupted(state, verdict === "stalled" ? STALLED_FAILURE : INTERRUPTED_FAILURE, true);
}

export async function readMemoryRunState(): Promise<MemoryRunState> {
  let state = await readPersistedRunState();
  if (state.status === "running") {
    const verdict = runningRecordVerdict(state);
    if (verdict !== "going") state = await runRecordSection(() => settleStaleRun(state, verdict));
  }
  return publicMemoryRunState(state);
}

function openclawBin(): string {
  const override = process.env.CLAWKEEP_MEMORY_OPENCLAW_BIN?.trim();
  return override || findOpenclawBin();
}

function openclawEnv(): NodeJS.ProcessEnv {
  const bin = openclawBin();
  const dirs = new Set<string>();
  // The package can remain in an older nvm prefix after Node is upgraded.
  // Its env-node shebang must use the server's runtime: respawn is disabled
  // below so OpenClaw cannot recover from selecting that prefix's old Node.
  dirs.add(path.dirname(process.execPath));
  if (bin !== "openclaw") dirs.add(path.dirname(bin));
  dirs.add(path.join(os.homedir(), ".npm-global", "bin"));
  dirs.add(path.join(os.homedir(), ".local", "bin"));
  const prefix = Array.from(dirs).join(path.delimiter);
  const parent = process.env.PATH || "";
  // `openclaw` on the box is a launcher (openclaw.mjs) that re-spawns the real
  // CLI as a detached grandchild and only forwards SIGTERM to it. With the
  // launcher's own opt-out, the pid this module records, supervises and
  // signals IS the CLI — verified: same JSON output, no child process.
  //
  // THE CONFIG THE INDEXER READS IS NAMED, never left to the CLI's own lookup.
  // `memory.search` — the provider, `remote.baseUrl`, `remote.apiKey` — reaches
  // the core only through the openclaw.json it loads, and OpenClaw's memory
  // docs say a rebuild runs "using [the gateway's] profile and environment,
  // including any OPENCLAW_STATE_DIR or OPENCLAW_CONFIG_PATH". This module reads
  // and writes `CONFIG_PATH`, which honours `CLAWBOX_OPENCLAW_HOME` and
  // ClawBox's own meaning of `OPENCLAW_HOME` (the `.openclaw` directory itself);
  // the CLI ignores the first and takes `OPENCLAW_HOME` for the ACCOUNT home,
  // looking in `$OPENCLAW_HOME/.openclaw`. With either one set and nothing
  // pinned, the pass would index against a config with no embedder in it — and
  // the core's answer to "no provider" is an index of text only, written into
  // whichever state directory it resolved. The same two pins and the same
  // removal as `openclawChildEnv` in updater.ts,
  // `gateway-pre-start.sh` and `ensure-local-embeddings.sh`.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCLAW_CONFIG_PATH: CONFIG_PATH,
    OPENCLAW_STATE_DIR: path.dirname(CONFIG_PATH),
    OPENCLAW_NO_RESPAWN: "1",
    PATH: parent ? `${prefix}${path.delimiter}${parent}` : prefix,
  };
  delete env.OPENCLAW_HOME;
  return env;
}

/**
 * `openclaw memory reset --yes`: every agent's DERIVED memory index and its
 * embedding cache cleared — sessions and memory files kept (the core's own
 * words) — so the next index the core builds is its first, under whatever
 * embedder `memory.search` names by then. A trial ClawBox's pool-time step
 * alone (`@/lib/trial-defaults`), inside its gateway-stopped window: the image
 * holds an index built with no embedder, which the claim's cloud embedder
 * would read as a different identity and pause vector search over; an empty
 * one the running gateway builds in place instead. Under the embeddings lock
 * like every forced pass, so it never overlaps one. Never throws.
 */
export async function resetOpenclawMemoryIndex(timeoutMs = 120_000): Promise<{ ok: boolean; detail: string }> {
  if (openclawIsAbsent()) return { ok: false, detail: "no OpenClaw on this box" };
  return await new Promise((resolve) => {
    let output = "";
    let child: ChildProcess;
    try {
      child = spawn("flock", ["--no-fork", "-w", "60", "-E", String(LOCK_BUSY_EXIT), EMBED_MIGRATION_LOCK, openclawBin(), "memory", "reset", "--yes"], {
        env: openclawEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, detail: err instanceof Error ? err.message : "spawn failed" });
      return;
    }
    const keep = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-4096); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    let settled = false;
    const settle = (answer: { ok: boolean; detail: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(answer);
    };
    // Answered at once on a timeout, not when the pipes close: a process the
    // CLI left behind could hold them open, and the caller's gateway is down.
    const timer = setTimeout(() => {
      terminate(child);
      settle({ ok: false, detail: "timed out" });
    }, timeoutMs);
    child.on("error", (err) => settle({ ok: false, detail: err.message }));
    child.on("close", (code) => {
      const detail = code === LOCK_BUSY_EXIT ? "another memory index run holds the lock" : lastMeaningfulLine(output) || `exit ${code}`;
      settle({ ok: code === 0, detail });
    });
  });
}

/**
 * SIGTERM first, SIGKILL only if the process is still there after the grace.
 *
 * Never SIGKILL straight away: an older launcher that ignores
 * OPENCLAW_NO_RESPAWN forwards SIGTERM to the indexer and force-kills it
 * itself, whereas SIGKILL stops at the launcher and leaves the indexer
 * writing the same SQLite file the next run opens. SIGTERM also lets the
 * indexer close the database cleanly.
 */
function terminate(child: ChildProcess): void {
  try { child.kill("SIGTERM"); } catch { /* already gone */ }
  const escalate = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  }, TERMINATE_GRACE_MS);
  escalate.unref();
}

/**
 * `openclaw memory status`, asked again while the core's state is under
 * offline maintenance (a gateway start, a doctor run): that refusal read as
 * "status unavailable", and a read probe is exactly what may simply ask again.
 * See `@/lib/openclaw-maintenance`.
 *
 * About ONE agent, the box's default (`@/lib/openclaw-default-agent`), named
 * with `--agent`: left out, the core probes every configured agent in turn,
 * and `--deep` costs seconds per agent on a Jetson.
 */
async function collectMemoryStatusJson(agentId: string): Promise<unknown> {
  // OpenClaw 2026.11.3 refuses `memory status` while the gateway owns the
  // state; the gateway's own `memory.status` answers the same manager status
  // (`details.legacy`, paths left out). The CLI only when no gateway answers.
  const live = await memoryStatusFromGateway(agentId);
  if (live !== null) return live;
  return withOpenclawMaintenanceRetry(
    (timeoutMs) => collectMemoryStatusJsonOnce(timeoutMs, agentId),
    { timeoutMs: STATUS_TIMEOUT_MS, label: "openclaw memory status" },
  );
}

/**
 * Is "Memory embeddings are pending" the ONLY thing the gateway holds against
 * this index?
 *
 * `memory.status` is answered from a read-only manager of its own, and that
 * manager never starts the embedding provider: its `providerState.mode` is
 * `pending` on every reading, straight after a search that returned vector
 * scores included (OpenClaw 2026.11.3, the owner's box, 2026-11-15). The core
 * words that state before it looks at anything else, so its health is
 * `degraded` for an index that is valid, complete and searchable, and the card
 * told the owner "The embedding model is not ready. Check the model, then try
 * indexing again." — advice that stops the assistant for a full pass over an
 * index with nothing wrong with it.
 *
 * So `pending` is read as "not asked", and what the core would have checked
 * next is checked here instead: an identity it stands by, no pending changes,
 * and a vector index it calls complete. Anything short of that keeps the
 * core's verdict.
 */
function embeddingsOnlyPending(legacy: Record<string, unknown>): boolean {
  const custom = asRecord(legacy.custom);
  if (cleanString(asRecord(custom.providerState).mode) !== "pending") return false;
  if (cleanString(asRecord(custom.indexIdentity).status) !== "valid") return false;
  if (legacy.dirty !== false) return false;
  return cleanString(asRecord(asRecord(legacy.vector).index).state) === "complete";
}

/**
 * `memory.status` over the running gateway, in the CLI's row shape
 * (`[{agentId, status}]`, `status.dbPath` the agent database the core keeps the
 * index in). Null when no gateway is there to answer.
 */
async function memoryStatusFromGateway(agentId: string): Promise<unknown | null> {
  // A gateway that is starting (after an index pass, a restart) already owns
  // the state: it is waited for, and only a stopped one leaves this to the CLI.
  let answer: unknown;
  try {
    const online = await askOpenclawGateway("memory.status", { agentId }, STATUS_TIMEOUT_MS);
    if (!online.answered) return null;
    answer = online.result;
  } catch (err) {
    throw new Error(`memory status unavailable: ${err instanceof Error ? err.message : String(err)}`);
  }
  const health = asRecord(answer);
  const legacy = asRecord(asRecord(health.details).legacy);
  if (Object.keys(legacy).length === 0) throw new Error("memory status unavailable: the gateway reported no index details");
  // `vector.available` was the CLI's `--deep` probe, and the gateway's own
  // health is NOT that probe: it never asks the embedder (see EmbedderVerdict),
  // so on 2026.11.3 a healthy box reads "degraded", "Memory embeddings are
  // pending", for as long as the gateway runs. Not ready, the embedder's own
  // probe decides. With no verdict from it, a reading that holds nothing but
  // "pending" against the index (`embeddingsOnlyPending`) is read as ready, and
  // any other keeps the gateway's verdict. Any answer the probe gave outweighs
  // that reading, and so does an ok that ended (`lapsed`): it is the one
  // reading that actually asked the embedder.
  const ready = cleanString(health.status) === "ready";
  const vector = asRecord(legacy.vector);
  const custom = asRecord(legacy.custom);
  const providerState = asRecord(custom.providerState);
  const message = cleanString(health.message);
  // A gate that THREW (the on-box embedder's own checks) says nothing about
  // the embedder, and it may have hidden a not-ok held for it: that reading
  // keeps the gateway's verdict, never the pending-only one.
  let gateFailed = false;
  // The core also says "ready" over an index with text and no embeddings: the
  // automatic rebuild of that one waits on the probe, so it is asked there too.
  const unembedded = Number(legacy.chunks) > 0 && cleanString(asRecord(vector.index).state) === "empty";
  const verdict = ready && !unembedded ? null : await embedderVerdictFor(agentId, legacy).catch(() => { gateFailed = true; return null; });
  const provider = verdict?.provider || cleanString(legacy.provider);
  // Over a COMPLETE vector index only: the core says "pending" before it says
  // "incomplete", so a pending reading can sit over an index it has not
  // finished embedding. "active" is what the CLI's `--deep` answer carried for
  // the same state, and what `parseMemoryStatus` reads as healthy.
  const promoted = verdict?.ok === true
    && cleanString(providerState.mode) === "pending"
    && cleanString(asRecord(vector.index).state) === "complete"
    && Boolean(provider) && provider !== "none";
  const noVerdict = !gateFailed && (!verdict || (verdict.ok === null && !verdict.lapsed));
  const onlyPending = !ready && noVerdict && embeddingsOnlyPending(legacy);
  const available = ready || promoted || onlyPending;
  const reason = verdict?.ok === false && verdict.error ? verdict.error : message;
  // A not-ok, and an ask that got no answer, both count as a probe that did not
  // pass, until it is due again. Past that, a verdict still held is the one of
  // an on-box embedder that is asleep: it cannot be asked without waking it, so
  // it stands for this reading no more than an embedder never asked (null).
  const probeNotPassed = gateFailed
    || (verdict !== null && (verdict.ok !== true || verdict.lastAskFailed) && Date.now() < verdict.nextAskAtMs);
  return [{
    agentId,
    // Where the CLI's own `--deep` row carries it.
    ...(probeNotPassed || verdict?.ok === true ? { embeddingProbe: { ok: !probeNotPassed } } : {}),
    status: {
      ...legacy,
      dbPath: openclawAgentDbPath(agentId),
      // The provider the probe started, when one named it: a fallback or none
      // is a verdict of its own (`provider_mismatch`, `embedder_unavailable`).
      ...(verdict?.provider ? { provider: verdict.provider } : {}),
      // A not-ok from the probe is the answer about vector search: whatever
      // the gateway's own flag says, it cannot run.
      vector: {
        ...vector,
        available: available && vector.enabled !== false,
        ...(verdict?.ok === false ? { semanticAvailable: false } : {}),
      },
      custom: promoted
        ? { ...custom, providerState: { ...providerState, mode: "active" } }
        : !available && reason && !cleanString(custom.providerUnavailableReason) ? { ...custom, providerUnavailableReason: reason } : custom,
    },
  }];
}

/**
 * THE EMBEDDER'S OWN ANSWER, for the gateway arm. OpenClaw 2026.11.3's
 * `memory.status` opens a fresh memory manager per call and reads its status
 * without starting the embedder, so it says the same thing ("pending") over an
 * embedder that answers and one that does not. The core's probe over the
 * running gateway is `doctor.memory.status` with `deep: true` (one tiny embed);
 * its answer is kept here, in this process, for ONE embedder setting and agent
 * (`key`) — another key replaces it.
 *
 * `ok` is the core's answer: false stands until a probe the core answers ok
 * replaces it, and null is no verdict (never answered, or an ok that ended).
 * An ok ends when the calls themselves keep failing for an hour after its last
 * answer, and, for the on-box embedder, when its model is no longer on disk.
 * `provider` is the one the last UNCACHED answer named ("" until one did): a
 * cached answer starts nothing and echoes the configuration.
 *
 * Asked again on the next reload after an invalidation (a pass's finish, a
 * provider, source or cloud-embedder change: `statusGeneration` moved), else no
 * sooner than 30 minutes after an ok and 10 minutes after anything else — but
 * an ok answered from the core's own cache before any uncached answer named
 * the provider is asked again at once, on the next reload.
 */
interface EmbedderVerdict {
  key: string;
  ok: boolean | null;
  provider: string;
  /**
   * The core's sentence for a not-ok: the provider's reason in the row, which
   * the API answer never carries (only the embedder-unavailable log line reads it).
   */
  error: string;
  answeredAtMs: number;
  nextAskAtMs: number;
  /** `statusGeneration` when it was last asked. */
  generation: number;
  /** The last ask could not be made, or the core answered without checking. */
  lastAskFailed: boolean;
  /**
   * An ok that ENDED (above), until the core answers again. Not the absence of
   * a verdict: a box with nothing to say about its embedder reads
   * memory.status's pending-only reading as ready (`embeddingsOnlyPending`),
   * while this one has cause to doubt it, so the gateway's verdict stands.
   */
  lapsed: boolean;
}
let embedderVerdict: EmbedderVerdict | null = null;
const EMBEDDER_OK_REASK_MS = 30 * 60_000;
const EMBEDDER_RETRY_MS = 10 * 60_000;
const EMBEDDER_OK_LAPSE_MS = 60 * 60_000;

/**
 * The verdict that applies to this reading, asked for first when it is due and
 * may be asked; null when there is none.
 *
 * NEVER A WAKE. When memory search points at a loopback address, or at ClawBox's
 * embed proxy under any host (whatever provider id names it), the probe goes
 * through the proxy, which
 * starts clawbox-embed.service — the ~2 GB it stops after ten idle minutes, and
 * a start the box refuses when memory is short, which would come back as a false
 * "not ready". So it is asked only while llama-server already answers its health
 * URL, which wakes nothing. A probe then keeps the awake embedder awake for one
 * more idle window; it never starts a sleeping one. OpenClaw's `local` embedder
 * (a llama.cpp server OpenClaw manages) would be started by a probe, and
 * `ollama` is a server that check cannot see: neither is asked at all.
 */
async function embedderVerdictFor(agentId: string, legacy: Record<string, unknown>): Promise<EmbedderVerdict | null> {
  const config = await readEmbeddingConfig();
  if (!config) return null;
  const provider = config.provider || cleanString(legacy.requestedProvider);
  if (provider === "local" || provider === "ollama") return null;
  const onBox = isLoopbackBaseUrl(config.baseUrl) || isEmbedProxyUrl(config.baseUrl);
  const key = JSON.stringify([agentId, config.provider, config.baseUrl, cleanString(legacy.model)]);
  let held = embedderVerdict?.key === key ? embedderVerdict : null;
  const due = !held || held.generation !== statusGeneration || Date.now() >= held.nextAskAtMs;
  if (due && (!onBox || await isEmbedHealthy())) {
    held = await askEmbedder(key, agentId, held);
  } else if (onBox && held?.ok === true && !(await getEmbedProvisioningStatus()).installed) {
    held = embedderVerdict = { ...held, ok: null, lapsed: true };
  }
  if (held?.ok === true && held.lastAskFailed && Date.now() - held.answeredAtMs >= EMBEDDER_OK_LAPSE_MS) {
    held = embedderVerdict = { ...held, ok: null, lapsed: true };
  }
  return held;
}

/**
 * Does `baseUrl` reach ClawBox's embed proxy, under whatever host: the box's
 * own name or LAN address reaches it as well as loopback does. The path is the
 * one `getEmbedProxyBaseUrl()` builds (its `/v1` aside), so the two cannot drift.
 */
function isEmbedProxyUrl(baseUrl: string | null): boolean {
  if (!baseUrl) return false;
  try {
    const proxyPath = new URL(getEmbedProxyBaseUrl()).pathname.replace(/\/v1\/?$/, "");
    const path = new URL(baseUrl).pathname.replace(/\/+$/, "");
    return Boolean(proxyPath) && (path === proxyPath || path.startsWith(`${proxyPath}/`));
  } catch {
    return false;
  }
}

/**
 * One `doctor.memory.status {agentId, deep: true}`, bounded like the status
 * read: STATUS_TIMEOUT_MS outlasts the core's own 60 s ping, so a dead embedder
 * comes back as the core's not-ok rather than as a call that failed.
 *
 * Every ANSWERED `ok: false` is a not-ok, whatever its sentence: the core's
 * "gateway memory check failed" also wraps an embedder that could not be
 * created. A call that could not be made (a socket, a gateway gone or not
 * ready, the bound) is no verdict, and neither is an answer that says it did
 * not check (`checked: false`): either keeps what was there.
 */
async function askEmbedder(key: string, agentId: string, held: EmbedderVerdict | null): Promise<EmbedderVerdict> {
  const generation = statusGeneration;
  const kept = (): EmbedderVerdict => (embedderVerdict = {
    key,
    ok: held?.ok ?? null,
    provider: held?.provider ?? "",
    error: held?.error ?? "",
    answeredAtMs: held?.answeredAtMs ?? 0,
    nextAskAtMs: Date.now() + EMBEDDER_RETRY_MS,
    generation,
    lastAskFailed: true,
    lapsed: held?.lapsed ?? false,
  });
  const couldNotAsk = (why: string): EmbedderVerdict => {
    noteEmbedderProbe(key, `the core's embedder readiness probe (doctor.memory.status) could not be asked: ${why}`);
    return kept();
  };
  let answer: Record<string, unknown>;
  try {
    const online = await askOpenclawGateway("doctor.memory.status", { agentId, deep: true }, STATUS_TIMEOUT_MS);
    if (!online.answered) return couldNotAsk("no gateway is running");
    answer = asRecord(online.result);
  } catch (err) {
    return couldNotAsk(errorClass(err));
  }
  const embedding = asRecord(answer.embedding);
  if (typeof embedding.ok !== "boolean" || embedding.checked === false) return couldNotAsk("the core answered without checking");
  const named = cleanString(answer.provider);
  const provider = named && embedding.cached !== true ? named : held?.provider ?? "";
  // No embedder at all (`none`) is the embedder-unavailable line's to say.
  noteEmbedderProbe(key, embedding.ok || provider === "none"
    ? ""
    : `the embedder did not pass the core's readiness probe (doctor.memory.status): ${coreFailureLabels(cleanString(embedding.error)) || "no reason given"}`);
  return (embedderVerdict = {
    key,
    ok: embedding.ok,
    provider,
    error: embedding.ok ? "" : cleanString(embedding.error),
    answeredAtMs: Date.now(),
    // An ok that only the core's 30 s cache has given (no uncached answer has
    // named the provider yet) is asked again on the next reload, uncached.
    nextAskAtMs: Date.now() + (!embedding.ok ? EMBEDDER_RETRY_MS : embedding.cached === true && !provider ? 0 : EMBEDDER_OK_REASK_MS),
    generation,
    lastAskFailed: false,
    lapsed: false,
  });
}

/**
 * The probe's outcome in the device log, once per change for each embedder
 * setting (`key`, compared but never printed), like the lines below: the card
 * says only "not ready", and this is what tells a refused key from an endpoint
 * that is down from a probe this box can no longer ask. A call that could not
 * be made names its error's class and code only, never its message; a not-ok
 * names the fixed labels `coreFailureLabels` finds in the core's sentence,
 * never the sentence. An empty line (an ok) clears it, so the next failure is
 * said again.
 */
let loggedEmbedderProbe = "";
function noteEmbedderProbe(key: string, line: string): void {
  const said = line ? `${key}\n${line}` : "";
  if (said === loggedEmbedderProbe) return;
  loggedEmbedderProbe = said;
  if (line) console.warn(`[clawkeep-memory] ${line}`);
}

/** An error's class, and its code when it has one: never its message. */
function errorClass(err: unknown): string {
  const safe = (value: string) => value.replace(/[^\w.-]/g, "").slice(0, 64);
  const name = safe(err instanceof Error ? err.name : typeof err) || "unknown";
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" || typeof code === "number" ? `${name} ${safe(String(code))}` : name;
}

/** One `openclaw memory status --agent <agentId> --deep --json` probe, parsed; rejects on a failure or a timeout. */
function collectMemoryStatusJsonOnce(timeoutMs: number, agentId: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const child = spawn(openclawBin(), ["memory", "status", "--agent", agentId, "--deep", "--json"], {
      env: openclawEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    // Only the start of stderr is kept: it is read for the core's maintenance
    // sentence and nothing else, and draining it keeps a chatty run from
    // blocking on a full pipe.
    let errText = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (errText.length < 4096) errText += chunk.toString("utf8");
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let settled = false;
    let timedOut = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      terminate(child);
    }, timeoutMs);
    // terminate() arms its own SIGKILL escalation, so it must fire once:
    // every chunk after the overflow would otherwise add a signal and a timer.
    let overflowed = false;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_STATUS_OUTPUT_BYTES) {
        if (!overflowed) {
          overflowed = true;
          terminate(child);
        }
        return;
      }
      chunks.push(chunk);
    });
    child.once("error", () => finish(() => reject(new Error("memory status unavailable"))));
    child.once("close", (code) => finish(() => {
      if (!timedOut && code !== 0) {
        const said = `${errText}\n${Buffer.concat(chunks).toString("utf8")}`;
        if (isOpenclawMaintenanceRefusal(said)) {
          reject(new Error(`memory status unavailable: ${said.trim().slice(0, 600)}`));
          return;
        }
      }
      if (timedOut || bytes > MAX_STATUS_OUTPUT_BYTES || code !== 0) {
        reject(new Error("memory status unavailable"));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
      } catch {
        reject(new Error("memory status unavailable"));
      }
    }));
  });
}

/**
 * What the core says about the index it is holding.
 *
 * THE VERDICT IS NOT ONLY THE WORD. This read three spellings of `status` and
 * answered "unknown" to everything else, which is how a box that had just been
 * updated to 4.0 showed nothing to act on: the new core reports the chunking
 * change as `{ status, reason: "index chunking implementation changed",
 * owner: "openclaw", code: "chunking_version" }`, and a `status` this list does
 * not carry made the whole block invisible — health "unknown", no banner, and
 * "Index now" running the incremental pass that cannot succeed against it.
 *
 * So a status the list knows is taken as it comes, and any OTHER non-empty
 * status that arrives WITH a reason or a code is read as `mismatched`: the core
 * only fills those in when it has decided the index no longer belongs to the
 * configuration, and "it named a reason" is a far more stable signal than the
 * particular word it chose this release. An identity block with no status and
 * no reason at all stays "unknown" — that is a core that does not report this,
 * not a core reporting a problem.
 */
function readIndexIdentity(value: unknown): { status: ClawKeepMemoryStatus["indexIdentity"]; code: string } {
  const identity = asRecord(value);
  const status = cleanString(identity.status);
  // `code` is a short machine name (`chunking_version`); `reason` is the CLI's
  // English sentence, kept only as evidence that a verdict was reached and
  // never surfaced — it is neither translated nor guaranteed free of paths.
  const code = cleanString(identity.code);
  const reason = cleanString(identity.reason);
  if (status === "valid" || status === "missing" || status === "mismatched") {
    return { status, code };
  }
  if (status && (code || reason)) return { status: "mismatched", code };
  return { status: "unknown", code };
}

/**
 * Is this index stale because the CORE changed under it, rather than because
 * the owner pointed memory at a different model?
 *
 * Both are `mismatched`, and they are two different sentences: one is answered
 * by a button, the other is the owner being told their index belongs to a model
 * they moved off. `chunking_version` is the name the 4.0 core gives the first,
 * and the prefix is there so a later release that versions the same thing under
 * a longer name is still read as the update's doing and not as the owner's.
 */
function identityChangedByUpdate(code: string): boolean {
  return code.startsWith("chunking");
}

/**
 * Requested-provider values that name no provider at all, so the core picking
 * one for itself cannot be a fallback. `none` is memory search switched off,
 * which `health` already reports as unavailable.
 */
const PROVIDER_UNSPECIFIED = new Set(["", "auto", "default", "none"]);

/**
 * What the core reports as `requestedProvider` when `memory.search.provider` is
 * unset (2026.10). Only meaningful beside a config that could be read.
 */
const CORE_DEFAULT_PROVIDER = "openai";

/**
 * Where the embedder runs, from the provider id the core reports.
 *
 * `openai-compatible` is one id for two things: ClawBox's own embedder behind
 * the loopback proxy (what the wizard and the boot script configure), and a
 * server somewhere else the owner pointed OpenClaw at by hand. The status the
 * core answers names the provider but never its URL, so the caller reads
 * `memory.search.remote.baseUrl` from the config and passes it here — a
 * loopback host is this box, anything else is not, and no URL at all is an
 * answer this function refuses to guess at rather than claim "on device".
 */
function providerLocation(provider: string, remoteBaseUrl: string | null): ClawKeepMemoryStatus["location"] {
  if (!provider) return "unknown";
  if (provider === "none") return "disabled";
  if (provider === "ollama" || provider === "local") return "local";
  if (provider === "openai-compatible") {
    if (!remoteBaseUrl) return "unknown";
    return isLoopbackBaseUrl(remoteBaseUrl) ? "local" : "cloud";
  }
  return "cloud";
}

/**
 * The embedder openclaw.json NAMES — `memory.search.provider` ("" when it names
 * none) and `memory.search.remote.baseUrl` (or their pre-2026.8 home) —
 * straight from the file: the two facts the status probe does not carry. Read
 * from the file rather than the CLI because this runs beside a probe that
 * already costs a process boot. Null when the file cannot be read, which is
 * "not known", never "none"; a null `baseUrl` is what providerLocation reports
 * as "unknown", never as local.
 *
 * The provider is wanted because the core's own report cannot say it: with
 * `provider` unset the 2026.10 core reports its DEFAULT (`openai`) as the
 * requested provider, so "the core was asked for an embedder and could not
 * start it" and "nobody ever set one" read the same from the probe alone.
 *
 * The file is `CONFIG_PATH`, never a path built from the home directory:
 * that constant honours `CLAWBOX_OPENCLAW_HOME` / `OPENCLAW_HOME`, and on an
 * installation that moves the state directory a hand-built `~/.openclaw`
 * read a file that is not there, so the card said "unknown" about an
 * embedder the boot script had just wired up.
 */
async function readEmbeddingConfig(): Promise<{ provider: string; baseUrl: string | null } | null> {
  try {
    const raw = await fs.readFile(CONFIG_PATH, "utf8");
    const config = JSON.parse(raw) as Record<string, unknown>;
    const pick = (root: unknown, keys: readonly string[]): string | null => {
      let node: unknown = root;
      for (const key of keys) node = asRecord(node)[key];
      return typeof node === "string" && node.trim() ? node.trim() : null;
    };
    return {
      provider: pick(config, ["memory", "search", "provider"])
        ?? pick(config, ["agents", "defaults", "memorySearch", "provider"])
        ?? "",
      baseUrl: pick(config, ["memory", "search", "remote", "baseUrl"])
        ?? pick(config, ["agents", "defaults", "memorySearch", "remote", "baseUrl"]),
    };
  } catch {
    return null;
  }
}

/**
 * The one thing wrong with this index, worst first, in a sentence and in a name.
 *
 * ORDER IS THE WHOLE DESIGN. Every one of these can be true at once on a box
 * that has just been updated, and the panel has room for one banner — so it
 * names the fault that has to be fixed FIRST, because fixing the others while
 * it stands is wasted work. A box embedding with a model its configuration
 * never asked for rebuilds its index with that model: the customer on
 * TASK-1024 ran Full reindex, it "succeeded", and search was no better. So the
 * fallback outranks the stale index, which in turn outranks the general
 * "provider is unwell" line it used to be flattened into.
 *
 * The English is the floor a locale pack has not reached yet; the code beside
 * it is what a screen words for itself (see {@link MemoryStatusErrorCode}).
 */
function statusVerdict(facts: {
  indexIdentity: ClawKeepMemoryStatus["indexIdentity"];
  indexIdentityCode: string;
  fellBack: boolean;
  embedderUnavailable: boolean;
  keywordOnly: boolean;
  health: ClawKeepMemoryStatus["health"];
}): { error: string; errorCode: MemoryStatusErrorCode | "" } {
  if (facts.fellBack) {
    return {
      error: "Memory search is not using the embedding model you configured. Re-run Memory Shard setup.",
      errorCode: "provider_mismatch",
    };
  }
  // The core could not start the embedder openclaw.json names and answers with
  // none at all. Not a fallback — no other model is embedding — and not the
  // index's fault either: a full reindex would only fail the same way until the
  // embedder answers, so the sentence sends the owner to the embedder first.
  if (facts.embedderUnavailable) {
    return {
      error: "Memory search has fallen back to keyword-only: the embedding model it is set to use did not answer. Check the embedder, then run a full reindex.",
      errorCode: "embedder_unavailable",
    };
  }
  // Above the mismatch it usually arrives with: the core calls an index it
  // built with no embedder "built for model fts-only" once one is set, and
  // "does not match the configured embedding model" sent the owner to a model
  // panel where everything was fine — while every search matched words only.
  if (facts.keywordOnly) {
    return {
      error: "Memory search is keyword-only: the index holds no embeddings. Run a full reindex.",
      errorCode: "index_keyword_only",
    };
  }
  if (facts.indexIdentity === "mismatched") {
    // The 4.0 case, and the reason this function exists: an index the update
    // itself invalidated was being reported as one built by the wrong model,
    // which sent the owner to a model panel where everything was fine.
    return identityChangedByUpdate(facts.indexIdentityCode)
      ? {
        error: "The index must be rebuilt after the update. Run a full reindex.",
        errorCode: "index_rebuild_required",
      }
      : {
        error: "The index does not match the configured embedding model. Run a full reindex.",
        errorCode: "index_identity_mismatched",
      };
  }
  if (facts.indexIdentity === "missing") {
    return { error: "The index fingerprint is missing. Run a full reindex.", errorCode: "index_identity_missing" };
  }
  if (facts.health === "degraded") {
    return {
      error: "The embedding model is not ready. Check the model, then try indexing again.",
      errorCode: "provider_degraded",
    };
  }
  return { error: "", errorCode: "" };
}

/**
 * `agentId`'s row in a `memory status --json` answer, or the first row when
 * none names it. The core answers a list, one row per agent it was asked
 * about; asked with `--agent` that is one row, so the first is a fallback for
 * a core that labels it some other way, never a pick among agents.
 */
function agentStatusRow(raw: unknown, agentId: string): Record<string, unknown> {
  const rows = Array.isArray(raw) ? raw : [raw];
  return asRecord(rows.find((entry) => cleanString(asRecord(entry).agentId) === agentId) ?? rows[0]);
}

/**
 * The status the panel and the API answer, from the core's `memory status
 * --json` answer `raw` about `agentId` (its row, see `agentStatusRow`), the
 * run on record and the schedule. `loadMemoryStatus` reports a parse that
 * rejects as the unavailable status.
 */
export async function parseMemoryStatus(
  raw: unknown,
  run: MemoryRunState,
  schedule: MemoryIndexSchedule,
  now = new Date(),
  remoteBaseUrl: string | null = null,
  // The provider openclaw.json names ("" for none), or null when that is not
  // known — then the core's own `requestedProvider` stands in for it.
  configuredProvider: string | null = null,
  // The agent the reading was asked about (`openclawDefaultAgentId`).
  agentId: string = FALLBACK_AGENT_ID,
): Promise<ClawKeepMemoryStatus> {
  const row = agentStatusRow(raw, agentId);
  const status = asRecord(row.status);
  const vector = asRecord(status.vector);
  const batch = asRecord(status.batch);
  const custom = asRecord(status.custom);
  const providerState = asRecord(custom.providerState);
  const identity = asRecord(custom.indexIdentity);
  const recovery = asRecord(custom.readonlyRecovery);
  const scan = asRecord(row.scan);
  const provider = cleanString(status.provider);
  const model = cleanString(status.model);
  const requestedProvider = cleanString(status.requestedProvider);
  const files = finiteNonNegative(status.files);
  const chunks = finiteNonNegative(status.chunks);
  const totalFiles = finiteNonNegative(scan.totalFiles);
  const pendingFiles = Math.max(0, totalFiles - files);
  // Scan issues are NOT failures. A stock box reports "memory directory
  // missing" here before anything has ever been written, and counting that as
  // a failed item put a red "Failed: 1" on a perfectly healthy new device.
  // Only real embedding failures are counted. Their text is not surfaced
  // either — it is CLI-generated and carries paths.
  const failedItems = finiteNonNegative(batch.failures) + finiteNonNegative(recovery.failures);
  const semanticAvailable = vector.semanticAvailable === true || vector.available === true;
  const { status: indexIdentity, code: indexIdentityCode } = readIndexIdentity(identity);
  const providerMode = cleanString(providerState.mode);
  // THE CORE'S OWN REPORT THAT IT DID NOT DO WHAT THE CONFIG ASKED. Compared
  // here rather than against openclaw.json because this is the one comparison
  // that cannot be wrong about which key the core actually resolves from: both
  // sides come out of the same probe. A box whose `memory.search` survived the
  // 4.0 update half-written reports `requestedProvider` "openai-compatible"
  // beside `provider` "ollama", and every surface used to show only the second
  // of those — so the panel named a model the owner never chose, and a full
  // reindex rebuilt the index with it.
  //
  // A REQUEST THAT NAMED NO PROVIDER IS NOT ONE THAT WAS IGNORED. `auto` is a
  // value this box's own boot script recognises and migrates
  // (scripts/ensure-local-embeddings.sh, `""|auto|ollama`), and it means "pick
  // one" — so the core resolving it to a concrete id is the configuration
  // being honoured, not overridden. Called a fallback it would put an amber
  // banner, a degraded chip and a "re-run setup" on the failure of every box
  // that never pinned a provider. The comparison is case-insensitive for the
  // same reason: a difference of spelling is not a difference of provider.
  //
  // `none` is not a provider the core fell back TO: it is no embedder at all,
  // which `embedderUnavailable` below names. Read as a fallback it sent the
  // owner to re-run setup over a configuration that was right, and logged that
  // the core was "embedding with none".
  const fellBack = Boolean(
    requestedProvider
    && provider
    && provider.toLowerCase() !== "none"
    && !PROVIDER_UNSPECIFIED.has(requestedProvider.toLowerCase())
    && requestedProvider.toLowerCase() !== provider.toLowerCase(),
  );
  // NO EMBEDDER AT ALL, WHERE ONE WAS ASKED FOR. The pinned core (2026.10.6)
  // reports `provider: "none"` (with `custom.searchMode: "fts-only"`) when it
  // could not start the embedder its config names — a refused key, an endpoint
  // that does not answer — and from then on it can only match words. The
  // configuration is the half the probe cannot vouch for (an unset provider is
  // reported as the core's default), so openclaw.json is asked; only a box that
  // could not read it falls back on the core's own `requestedProvider` — and
  // never on that default, which from the probe alone is as likely to be "no
  // provider was set" as a choice. ClawBox never writes it.
  const askedFor = configuredProvider
    ?? (requestedProvider.toLowerCase() === CORE_DEFAULT_PROVIDER ? "" : requestedProvider);
  const embedderUnavailable = provider.toLowerCase() === "none"
    && Boolean(askedFor) && !PROVIDER_UNSPECIFIED.has(askedFor.toLowerCase());
  // KEYWORD-ONLY: text chunks in the index and not one vector beside them, under
  // a configuration that names an embedder. `vector.index.state` is the core's
  // typed answer (`empty` | `complete` | `incomplete` | `unverified` in the
  // pinned SDK's MemoryProviderStatus), so this reads no English. It is how an
  // index built while no embedder answered stays after one is set: the core
  // pauses vector search over it and re-embeds nothing by itself, and every
  // search is answered by keywords alone. `provider: "none"` under a config
  // that names none is keyword-only search chosen on purpose, which `health`
  // already reports, not a fault; under one that names an embedder it is
  // `embedderUnavailable`, above.
  const keywordOnly = chunks > 0
    && Boolean(provider) && provider !== "none"
    && cleanString(asRecord(vector.index).state) === "empty";
  // Is an embedder really set? By openclaw.json, or by the core for a setting
  // that file read does not cover (one agent's own) — but never by the core's
  // default, which it reports when nothing is configured. That default works
  // with an OpenAI key alone, and one agent may name it: a probe that passed
  // says so.
  const embedderSet = Boolean(remoteBaseUrl)
    || [configuredProvider ?? "", requestedProvider.toLowerCase() === CORE_DEFAULT_PROVIDER ? "" : requestedProvider]
      .some((named) => !PROVIDER_UNSPECIFIED.has(named.toLowerCase()));
  const probeOk = asRecord(row.embeddingProbe).ok;
  const sources = Array.isArray(status.sources) ? status.sources.filter((v) => typeof v === "string") as string[] : [];
  const sourceCounts = Array.isArray(status.sourceCounts) ? status.sourceCounts : [];
  const sourceCount = sourceCounts.length || sources.length;
  // Identifies the configuration the index was built for, so the UI can show
  // "this index belongs to this model" without printing a model path or a key.
  // Deliberately no vector dimension: `openclaw memory status --deep --json`
  // does not report one (verified against a real box), and hashing a constant
  // zero would look like data.
  const fingerprint = provider || model
    ? createHash("sha256")
        .update(JSON.stringify({ provider, model, sources: [...sources].sort() }))
        .digest("hex")
        .slice(0, 12)
    : "";

  // Size only. The file's mtime is NOT "last indexed": the status probe itself
  // touches the database every time it runs. When an index run finished is
  // `run.finishedAtMs`, which the panel already shows.
  let indexBytes = 0;
  const dbPath = cleanString(status.dbPath);
  if (dbPath) {
    try {
      const stat = await fs.stat(dbPath);
      if (stat.isFile()) indexBytes = stat.size;
    } catch { /* a missing index is represented by the identity/status fields */ }
  }

  let health: ClawKeepMemoryStatus["health"] = "unknown";
  // Degraded, not unavailable: memory search is ON and the core still matches
  // words — it is the configured embedder that is missing.
  if (embedderUnavailable) health = "degraded";
  else if (!provider || provider === "none") health = "unavailable";
  else if (!semanticAvailable || providerMode === "degraded" || cleanString(custom.providerUnavailableReason)) health = "degraded";
  // A fallback embedder ANSWERS, so nothing above catches it: the core is
  // perfectly healthy embedding with the wrong model. Search still returns
  // results, they are just not the ones the owner's configuration would give,
  // which is the quietest way this can go wrong and so the one worth a chip.
  else if (fellBack) health = "degraded";
  // Search answers, so nothing above catches this either: it just never uses
  // the embedder the card names.
  else if (keywordOnly) health = "degraded";
  // `pending` is a provider nobody has asked yet, not one that fails to answer:
  // the gateway reads memory.status from a manager that never starts it (see
  // `embeddingsOnlyPending`). Everything that makes such a reading degraded —
  // no vectors to search, a named reason, a fallback, a keyword-only index —
  // has been ruled out above, so beside an identity the core stands by it is
  // as healthy as a reading gets.
  else if ((providerMode === "active" || providerMode === "pending") && indexIdentity === "valid") health = "healthy";
  // An index built by a different model — or one with no fingerprint at all —
  // is a KNOWN state, not an unknown one: search is degraded until it is
  // rebuilt, and the `error` below already says exactly that. Left as
  // "unknown", the chip contradicted the amber banner right beside it and
  // named nothing the owner could act on.
  else if (indexIdentity === "mismatched" || indexIdentity === "missing") health = "degraded";

  return {
    available: Boolean(provider || model || files || chunks),
    // The agent ASKED about, never the label on the row: a fallback row a core
    // labels some other way (the roster key as written, say) is still the
    // answer about this agent, and `getMemoryStatus` reloads any reading whose
    // id is not the default agent's, so the row's label made every read wait
    // on a cold probe. `rebuildKeywordOnlyIndex` keys its claim on it too.
    agentId,
    provider,
    model,
    // Where the embedder that did not answer is SUPPOSED to be, rather than
    // "disabled" — memory search was not switched off.
    location: providerLocation(embedderUnavailable ? askedFor : provider, remoteBaseUrl),
    health,
    semanticAvailable,
    indexIdentity,
    indexIdentityCode,
    requestedProvider,
    fingerprint,
    // Filled in by getMemoryStatus, which is the only caller with an await to
    // spend on the config store; the parser itself stays synchronous. The gate
    // is placed here for the same reason, and with the same floor: a value
    // nothing has read yet must not be a PASS.
    enabled: false,
    setupComplete: false,
    planGate: planGateFor(null),
    sourceCount,
    files,
    chunks,
    // `semanticAvailable` says vector search COULD run; over a keyword-only
    // index there is nothing for it to search, and counting every chunk as a
    // vector was the card vouching for embeddings the index does not have.
    vectors: semanticAvailable && !keywordOnly && !embedderUnavailable ? chunks : 0,
    pendingFiles,
    failedItems,
    dirty: status.dirty === true,
    indexBytes,
    ...statusVerdict({ indexIdentity, indexIdentityCode, fellBack, embedderUnavailable, keywordOnly, health }),
    run,
    schedule,
    nextRunAtMs: computeNextMemoryRunMs(schedule, now),
    autoRebuildHeld: embedderSet ? probeOk === false : probeOk !== true,
  };
}

/** The status for a probe that failed or could not be read: about `agentId`, with nothing known of its index. */
function unavailableStatus(
  run: MemoryRunState,
  schedule: MemoryIndexSchedule,
  agentId: string,
  now = new Date(),
): ClawKeepMemoryStatus {
  return {
    available: false,
    agentId,
    enabled: false,
    setupComplete: false,
    planGate: planGateFor(null),
    provider: "",
    model: "",
    location: "unknown",
    health: "unavailable",
    semanticAvailable: false,
    indexIdentity: "unknown",
    indexIdentityCode: "",
    requestedProvider: "",
    fingerprint: "",
    sourceCount: 0,
    files: 0,
    chunks: 0,
    vectors: 0,
    pendingFiles: 0,
    failedItems: 0,
    dirty: false,
    indexBytes: 0,
    error: "Memory status is unavailable. Try again.",
    errorCode: "status_unavailable",
    run,
    schedule,
    nextRunAtMs: computeNextMemoryRunMs(schedule, now),
  };
}

async function withLiveRunState(base: ClawKeepMemoryStatus): Promise<ClawKeepMemoryStatus> {
  // Run/schedule state changes independently from the expensive CLI probe.
  const [run, schedule] = await Promise.all([readMemoryRunState(), readMemorySchedule()]);
  return { ...base, run, schedule, nextRunAtMs: computeNextMemoryRunMs(schedule, new Date()) };
}

/**
 * One fresh reading about the box's default agent: the core's probe (or the
 * local index's answer where there is no OpenClaw), then the run state and the
 * schedule. A probe that fails, or an answer that cannot be parsed, is the
 * unavailable status rather than a rejection.
 */
async function loadMemoryStatus(): Promise<ClawKeepMemoryStatus> {
  // Where there is no OpenClaw there is no CLI to probe: ClawBox's own index
  // answers the same shape, and everything below is unchanged.
  const local = openclawIsAbsent();
  // Which agent is asked about, read from openclaw.json on every probe (a
  // `stat` while the file is unchanged); `getMemoryStatus` does not answer a
  // cached reading about another one. The local arm answers under the same
  // id, so its row is the one picked.
  const agentId = await openclawDefaultAgentId();
  // The probe first, the run state after it. Read the other way round, a
  // cold answer carried the run state from when the probe STARTED — "running"
  // for a pass that had finished eight seconds before the answer arrived.
  const probe = await (local ? localMemoryStatusJson(agentId) : collectMemoryStatusJson(agentId)).then(
    (raw) => ({ raw, ok: true as const }),
    () => ({ raw: null, ok: false as const }),
  );
  const [run, schedule, embedding] = await Promise.all([
    readMemoryRunState(),
    readMemorySchedule(),
    // openclaw.json is what points the OTHER arm's client at an embedder, and
    // on this SKU there is no such file — asked anyway it answers null, which
    // `providerLocation` reports as "unknown" and the card draws as an
    // embedder it cannot place. The local arm embeds through whichever of its
    // two endpoints it is pointed at, so THAT url is the answer: the loopback
    // proxy, or this box's ClawBox AI account. Hard-coded to the proxy, the
    // card said "On device" over an index being embedded in the cloud.
    // A resolver that throws is "not known" (null), as an unreadable file is
    // on the other arm — never a rejected status read.
    local
      ? resolveMemoryEmbedder().then(
        (embedder) => ({ provider: embedder.provider, baseUrl: embedder.baseUrl }),
        () => null,
      )
      : readEmbeddingConfig(),
  ]);
  if (!probe.ok) return unavailableStatus(run, schedule, agentId);
  try {
    const status = await parseMemoryStatus(
      probe.raw, run, schedule, new Date(), embedding?.baseUrl ?? null, embedding ? embedding.provider : null, agentId,
    );
    noteProviderFallback(status);
    noteEmbedderUnavailable(status, probe.raw);
    noteKeywordOnly(status);
    return status;
  } catch {
    return unavailableStatus(run, schedule, agentId);
  }
}

/**
 * The two sides of the configuration, in the device log, for whoever has to
 * confirm they agree after an update.
 *
 * TASK-1024 was diagnosed by asking a customer to run the CLI by hand and read
 * two numbers back, because nothing the box wrote down said which embedder the
 * core had actually settled on — only which one it was using, which looks the
 * same whether or not it was asked for. Neither side is a secret: both are
 * provider ids and model names, never the endpoint and never the key.
 *
 * Said ONCE per verdict. The panel polls this reading every few seconds, and a
 * line per poll is a log nobody can read.
 */
let loggedProviderFallback = "";
function noteProviderFallback(status: ClawKeepMemoryStatus): void {
  const verdict = providerFellBack(status) ? `${status.requestedProvider}>${status.provider}/${status.model}` : "";
  if (verdict === loggedProviderFallback) return;
  loggedProviderFallback = verdict;
  if (!verdict) return;
  console.warn(
    `[clawkeep-memory] the core was configured for "${status.requestedProvider}" and is embedding with `
    + `"${status.provider}" (${status.model || "no model named"}); memory search will not match openclaw.json `
    + "until Memory Shard setup is run again",
  );
}

/**
 * A configured embedder the core could not start, in the device log, once per
 * verdict like the line above — with the fixed labels `coreFailureLabels`
 * finds in the core's reason, which tell a refused key from an endpoint that
 * is not there. The reason itself is never printed: it can be the readiness
 * probe's sentence (`memoryStatusFromGateway` puts it in the reading), and the
 * rule of the line above holds — never the endpoint and never the key. It
 * never reaches the status the API answers either.
 */
let loggedEmbedderUnavailable = "";
function noteEmbedderUnavailable(status: ClawKeepMemoryStatus, raw: unknown): void {
  const verdict = status.errorCode === "embedder_unavailable" ? `${status.requestedProvider}/${status.location}` : "";
  if (verdict === loggedEmbedderUnavailable) return;
  loggedEmbedderUnavailable = verdict;
  if (!verdict) return;
  const reason = coreEmbedderFailure(raw, status.agentId);
  console.warn(
    `[clawkeep-memory] memory search has fallen back to keyword-only: the core could not start the embedder `
    + `openclaw.json names ("${status.requestedProvider}"${status.location === "unknown" ? "" : `, ${status.location}`})`
    + `${reason ? ` — ${reason}` : ""}; ${status.chunks} chunks and no embeddings until it answers and a full reindex runs`,
  );
}

/** The fixed labels for the core's own sentence on why no embedder started. */
function coreEmbedderFailure(raw: unknown, agentId: string): string {
  const custom = asRecord(asRecord(agentStatusRow(raw, agentId).status).custom);
  return coreFailureLabels(cleanString(custom.providerUnavailableReason) || cleanString(asRecord(custom.providerState).reason));
}

/**
 * What the device log may say about a sentence the core wrote on its embedder:
 * the labels of this table whose pattern it matches, in table order, and never
 * a piece of the sentence. The sentence is free text that a remote server can
 * write, and redacting credentials out of it by their shapes always left some
 * shape behind; here the line can only say words written in this file, so
 * nothing the sentence holds can reach the log.
 *
 * Every pattern is linear (no nested quantifier) and only tested, so no match
 * reaches the output. A misread label is a wrong word, never a leak.
 */
const CORE_FAILURE_TABLE: ReadonlyArray<readonly [label: string, pattern: RegExp]> = [
  // HTTP statuses (4xx and 5xx cannot be an address octet).
  ["HTTP 400", /\b400\b/],
  ["HTTP 401", /\b401\b/],
  ["HTTP 402", /\b402\b/],
  ["HTTP 403", /\b403\b/],
  ["HTTP 404", /\b404\b/],
  ["HTTP 408", /\b408\b/],
  ["HTTP 413", /\b413\b/],
  ["HTTP 422", /\b422\b/],
  ["HTTP 429", /\b429\b/],
  ["HTTP 500", /\b500\b/],
  ["HTTP 502", /\b502\b/],
  ["HTTP 503", /\b503\b/],
  ["HTTP 504", /\b504\b/],
  // Node's socket and DNS codes, undici's and the TLS ones worth telling apart.
  ["ECONNREFUSED", /\bECONNREFUSED\b/],
  ["ECONNRESET", /\bECONNRESET\b/],
  ["ETIMEDOUT", /\bETIMEDOUT\b/],
  ["ENOTFOUND", /\bENOTFOUND\b/],
  ["EAI_AGAIN", /\bEAI_AGAIN\b/],
  ["EHOSTUNREACH", /\bEHOSTUNREACH\b/],
  ["ENETUNREACH", /\bENETUNREACH\b/],
  ["EPIPE", /\bEPIPE\b/],
  ["UND_ERR_CONNECT_TIMEOUT", /\bUND_ERR_CONNECT_TIMEOUT\b/],
  ["UND_ERR_HEADERS_TIMEOUT", /\bUND_ERR_HEADERS_TIMEOUT\b/],
  ["UND_ERR_BODY_TIMEOUT", /\bUND_ERR_BODY_TIMEOUT\b/],
  ["UND_ERR_SOCKET", /\bUND_ERR_SOCKET\b/],
  ["CERT_HAS_EXPIRED", /\bCERT_HAS_EXPIRED\b/],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", /\bDEPTH_ZERO_SELF_SIGNED_CERT\b/],
  ["SELF_SIGNED_CERT_IN_CHAIN", /\bSELF_SIGNED_CERT_IN_CHAIN\b/],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", /\bUNABLE_TO_VERIFY_LEAF_SIGNATURE\b/],
  ["ERR_TLS_CERT_ALTNAME_INVALID", /\bERR_TLS_CERT_ALTNAME_INVALID\b/],
  // Words.
  ["timeout", /\btime[ds]? ?out\b/i],
  ["unauthorized", /\bunauthori[sz]ed\b/i],
  ["forbidden", /\bforbidden\b/i],
  ["invalid key", /\binvalid[ _](?:api[ _])?key\b/i],
  ["rate limited", /\brate[ _-]?limit/i],
  ["quota", /quota/i],
  ["not found", /\bnot found\b/i],
  ["refused", /\brefused\b/i],
  ["aborted", /\baborted\b/i],
  ["fetch failed", /\bfetch failed\b/i],
  ["certificate", /\bcertificate\b/i],
];

/** Every label `coreFailureLabels` can say, in the order it says them. */
export const CORE_FAILURE_LABELS: readonly string[] = CORE_FAILURE_TABLE.map(([label]) => label);

/** What it says for a sentence in which no label is found. */
export const CORE_FAILURE_UNRECOGNISED = "no recognised detail";

/**
 * The labels for `said`, joined with ", "; `CORE_FAILURE_UNRECOGNISED` when
 * there are none, and "" for no sentence at all. Only its first 1,000
 * characters are read: text a remote server wrote can be one long run, and
 * matching must stay cheap on the web server's only thread.
 */
function coreFailureLabels(said: string): string {
  const head = said.slice(0, 1_000);
  if (!head) return "";
  const found = CORE_FAILURE_TABLE.filter(([, pattern]) => pattern.test(head)).map(([label]) => label);
  return found.join(", ") || CORE_FAILURE_UNRECOGNISED;
}

/**
 * A keyword-only index, in the device log, once per verdict like the line
 * above. Nothing else on the box said it: the core logs the fallback only
 * while it builds, and on the board this was found on that was nine hours
 * earlier, under a configuration that named no embedder at all.
 */
let loggedKeywordOnly = "";
function noteKeywordOnly(status: ClawKeepMemoryStatus): void {
  const verdict = status.errorCode === "index_keyword_only" ? `${status.provider}/${status.model}` : "";
  if (verdict === loggedKeywordOnly) return;
  loggedKeywordOnly = verdict;
  if (!verdict) return;
  console.warn(
    `[clawkeep-memory] the memory index is keyword-only: ${status.chunks} chunks and no embeddings, while memory `
    + `search is set to "${status.provider}" (${status.model || "no model named"}); every search matches words only `
    + "until a full reindex embeds them",
  );
}

/**
 * Marks the reading stale rather than dropping it. Dropping it made the very
 * next read after every run — the panel's — block on the cold probe, so the
 * button sat on a disabled "Index now" for the whole pass. A stale reading
 * is answered at once with the live run state and refreshed behind it.
 */
export function invalidateMemoryStatusCache(): void {
  statusGeneration++;
  cachedStatusAtMs = 0;
}

/**
 * How many times one reload probes again because the generation moved while
 * its probe ran. One, and bounded on purpose: a run that settles during the
 * probe is the ordinary case (the card polls every 3 s while a run is going,
 * and the probe takes ~8 s), a second invalidation during the retry is a rare
 * one, and a loop that waited for a quiet moment could wait through a whole
 * scheduled pass.
 */
const STATUS_STRADDLE_RETRIES = 1;

/**
 * The probe, repeated once when a run settled underneath it. Observed on the
 * box: the read that flipped the card's `running` off — the one that then
 * polls only every 30 s — carried the MID-REBUILD reading (identity
 * "mismatched", one pending file), so the amber "Run a full reindex" banner
 * sat over an index that had just been rebuilt. A straddled reading is
 * neither stored nor handed to a caller waiting on this probe: the retry's
 * reading is. (A caller that already holds a reading does not wait on this
 * at all — what THAT caller is answered with is `getMemoryStatus`'s rule,
 * through `cachedStatusUnsettled`.)
 *
 * Only the reading that is returned is stored. A straddled one that is about
 * to be probed again is not: the reading already in the cache — from before
 * the run, answered stale to anyone who peeks — is at least consistent, and
 * a mid-rebuild one was never the index the owner will see.
 */
async function probeMemoryStatusSettled(): Promise<ClawKeepMemoryStatus> {
  for (let attempt = 0; ; attempt++) {
    const generation = statusGeneration;
    const status = await loadMemoryStatus();
    const settled = generation === statusGeneration;
    if (settled || attempt >= STATUS_STRADDLE_RETRIES) {
      cachedStatus = status;
      // Invalidated during the retry as well: keep the answer, but as stale,
      // so the next reader refreshes it again instead of trusting a mid-run
      // reading for two minutes.
      cachedStatusAtMs = settled ? Date.now() : 0;
      // A reading taken while a pass was writing the index is of no index
      // the owner will see, and a run's finish marks it so as well — but a
      // pass started by a web server that has since restarted has no finish
      // here, so the probe judges it for itself from the run state it read
      // AFTER the CLI answered. Not stored stale on that account: a stale
      // reading kicks a probe behind every read, and that would boot an
      // OpenClaw process every few seconds for the length of the pass.
      cachedStatusUnsettled = !settled || status.run.status === "running";
      return status;
    }
  }
}

/**
 * The reading this box has — stale, or of an index a run has changed since —
 * or the cold probe when it has none. For the caller that wants a figure
 * from the LAST reading and must never wait for a settled one.
 */
function lastMemoryStatus(): Promise<ClawKeepMemoryStatus> {
  return cachedStatus ? Promise.resolve(cachedStatus) : reloadMemoryStatus();
}

function reloadMemoryStatus(): Promise<ClawKeepMemoryStatus> {
  if (!statusInFlight) {
    // Single-flight: every caller joins the probe already going, retry
    // included, so a burst of reads still boots one OpenClaw process.
    statusInFlight = probeMemoryStatusSettled().finally(() => {
      statusInFlight = null;
    });
  }
  return statusInFlight;
}

/**
 * The CLI probe behind this takes ~8 s on a Jetson (a whole OpenClaw process
 * boots to answer it). A caller with NO reading yet waits for it; once a
 * status has been read, a stale one is answered at once and refreshed in the
 * background — otherwise Settings → Local AI, which polls the inventory every
 * five seconds, froze on a skeleton for eight seconds every half minute.
 *
 * The one other wait is the read after a run: while the cached reading is of
 * an index a pass has changed since (`cachedStatusUnsettled`) and no pass is
 * going now, the answer is the probe's, not the cache's. That read is the
 * card's flip out of "running", and the probe it waits on is the one the
 * finish already started — ~8 s, up to 90 s on a cold box. On the gateway arm
 * it is two calls, memory.status and the embedder's own probe, each bounded by
 * STATUS_TIMEOUT_MS; a socket closed mid-call is asked again after the wait for
 * a starting gateway, so one call can take about twice its bound plus that
 * wait — so the card
 * says "Indexing…" for the length of the probe rather than drawing the
 * mid-rebuild identity for 30 s. `peekMemoryStatus` never waits, and
 * `resolveIndexMode` reads through `lastMemoryStatus` for the same reason.
 *
 * The run state is read at answer time on every path, so a caller that
 * joined a probe already in flight still gets the run as it is now.
 */
export async function getMemoryStatus(): Promise<ClawKeepMemoryStatus> {
  let base = cachedStatus;
  let stale = false;
  if (!base) {
    base = await reloadMemoryStatus();
  } else if (base.agentId !== await openclawDefaultAgentId()) {
    // The owner renamed or re-pointed the default agent since this reading
    // (a `stat` while openclaw.json is unchanged): it describes an agent the
    // box no longer means, while the next pass already indexes the new one,
    // so the answer waits for a reading about the right one.
    base = await reloadMemoryStatus();
  } else if (cachedStatusUnsettled && (await readMemoryRunState()).status !== "running") {
    // Bounded by the probe, not by a quiet moment: when a second pass
    // settled under the retry as well, this answers the retry's reading —
    // flagged unsettled still — and the NEXT read pays one more probe.
    base = await reloadMemoryStatus();
  } else if (Date.now() - cachedStatusAtMs >= STATUS_CACHE_MS) {
    // The refresh decides on the keyword-only rebuild, not the reading served:
    // that one's embedder probe may be hours old.
    stale = true;
    reloadMemoryStatus().then(rebuildKeywordOnlyIndex).catch(() => { /* the next read tries again */ });
  }
  const [live, enabled, setupComplete, planGate] = await Promise.all([
    withLiveRunState(base),
    getMemoryShardEnabled(),
    getMemoryShardSetupComplete(),
    readPlanGate(),
  ]);
  // A "next run" while the switch is off would name an hour at which nothing
  // happens: the scheduler arms no timer at all in that state, and this is the
  // number every surface prints. The schedule itself is left as the owner saved
  // it, so switching back on restores the hour they chose.
  // A keyword-only index read here is rebuilt behind the answer, not before it.
  if (!stale) rebuildKeywordOnlyIndex(live).catch(() => { /* a later read asks again */ });
  return {
    ...live,
    enabled,
    setupComplete,
    planGate,
    nextRunAtMs: enabled ? live.nextRunAtMs : 0,
    reindex: memoryReindexAdvice(live, openclawIsAbsent() ? "local" : "openclaw"),
    autoRebuildHeld: undefined,
  };
}

/**
 * The reading this box already has, or null when it has never been probed —
 * and in that case, start the probe in the background.
 *
 * For the caller that must not wait: the probe boots a whole OpenClaw process
 * (~8 s on a Jetson), and Settings → Local AI polls its inventory every five
 * seconds. Blocking that page on the one row that costs a process boot is what
 * made the first open after a restart sit on a skeleton. A caller that gets
 * null shows everything else and picks this row up on its next poll.
 *
 * Deliberately without the run/schedule refresh `getMemoryStatus` does: this
 * answers "which model embeds, and is it answering", not "is an index run in
 * flight", and it must stay synchronous to be useful here.
 */
export function peekMemoryStatus(): ClawKeepMemoryStatus | null {
  if (!cachedStatus) {
    reloadMemoryStatus().catch(() => { /* the next peek asks again */ });
    return null;
  }
  if (Date.now() - cachedStatusAtMs >= STATUS_CACHE_MS) {
    reloadMemoryStatus().catch(() => { /* keep serving the reading we have */ });
  }
  return cachedStatus;
}

/**
 * Pay the cold probe at boot so the first Settings open after a restart does
 * not — and act on what it read: a keyword-only index gets its rebuild here
 * (see {@link rebuildKeywordOnlyIndex}).
 */
export function warmMemoryStatusCache(): Promise<void> {
  return reloadMemoryStatus()
    .then((status) => rebuildKeywordOnlyIndex(status))
    .then(() => undefined);
}

/**
 * The setting a keyword-only rebuild was last asked for in this process, and
 * when it may be asked for again. After {@link KEYWORD_ONLY_RETRY_MS} when
 * nothing could start (a pass running, the lock held, an update) — otherwise
 * every status read, and the card polls them, would ask again and spawn a lock
 * probe each time. Once a pass started (`startedAtMs`): not again while that
 * pass is the last word or once it SUCCEEDED (a forced rebuild that ran and
 * still left text only would leave it again) — but a pass that FAILED (a wake
 * that timed out, a dropped connection) is asked for again the same interval
 * after it ended. Nothing else retries it on a box where no gateway start
 * comes round and Memory Shard's own passes are off.
 */
let keywordOnlyRebuild: { setting: string; retryAtMs: number; startedAtMs: number | null } | null = null;
const KEYWORD_ONLY_RETRY_MS = 10 * 60_000;

/**
 * THE REBUILD THE CORE NEVER MAKES BY ITSELF, asked for by the web server and
 * not only by a gateway start.
 *
 * An OpenClaw index built while `memory.search` named no embedder holds text
 * only (`memory_index_meta`: model `fts-only`, provider `none` — the pinned
 * core's creation-time fallback). Once an embedder is set the core reads the
 * config, starts the embedder — and leaves that index as it is: its own syncs
 * only mark an index of another model dirty, and a rebuild is the CLI's
 * `openclaw memory index --force` (verified in 2026.10.6's memory-core). The
 * box asked for that rebuild in two places, and both are OpenClaw events: the
 * gateway pre-start (a GATEWAY START, three attempts per setting) and the one
 * pass after ClawBox itself writes the cloud embedder. With Hermes the harness
 * in play on a dual box neither comes round again — switching to Hermes,
 * linking ClawBox AI from Hermes' side and every Hermes turn leave the
 * OpenClaw gateway running as it is, and Memory Shard's own passes are off
 * until the owner turns them on — so the agent's memory stayed keyword-only
 * under a configuration that was right.
 *
 * So the status reading this box already takes (at boot, and whenever the
 * owner or the assistant asks) asks for it too: the same full pass the
 * embedder's write asks for (`embedderChanged`, which the Memory Shard switch
 * does not govern on this arm — the index is the agent's own memory files),
 * through the same `openclaw memory index --agent <default agent> --force`.
 *
 * Only when it can work and only once: a verdict of `index_keyword_only` in a
 * reading that does not hold it back (`autoRebuildHeld`: the embedder's own
 * probe did not pass, or none is set and no probe passed, so the pass would
 * stop the assistant for nothing; a held reading claims nothing, so the next good one asks); no pass
 * running; the lock the gateway's own rebuild and the embeddings check hold
 * free (a pass that met it would end as a failure on the owner's card); no
 * update owning the box; and once per agent and embedder setting per process — a pass
 * that ran and still left text only is not run again until the setting
 * changes or the web server restarts, and the card's "Run a full reindex"
 * stays the owner's way to try again. One that could not start, or started
 * and failed, is asked for again ten minutes later, not on the next read. Nothing here on the edition without
 * OpenClaw, whose index is ClawBox's own and never holds text without vectors.
 */
export async function rebuildKeywordOnlyIndex(status: ClawKeepMemoryStatus): Promise<boolean> {
  if (status.errorCode !== "index_keyword_only" || status.autoRebuildHeld || openclawIsAbsent()) return false;
  // Per agent too: a renamed agent's index is a different index, and one
  // rebuilt for the old name says nothing about it.
  const setting = `${status.agentId}/${status.provider}/${status.model}/${status.location}`;
  // A reading about an agent the box no longer means (renamed or re-pointed
  // since) is no reason to force the index of the one it means now. It claims
  // nothing, so it cannot overwrite the claim of the agent the box does mean:
  // the next reading, about that one, decides. Asked BEFORE the claim is read,
  // so nothing is awaited between reading the claim and taking it.
  if (status.agentId !== await openclawDefaultAgentId()) return false;
  // A newer reading, stored since this one was taken, may hold it back.
  if (cachedStatus?.autoRebuildHeld) return false;
  const claim = keywordOnlyRebuild;
  if (claim?.setting === setting) {
    // The run the reading carries is the live one (both callers read it after
    // the probe), so the pass this process started is judged by its own end.
    const run = status.run;
    const startedPassFailed = claim.startedAtMs !== null
      && run?.status === "failed" && run.startedAtMs >= claim.startedAtMs;
    const retryAtMs = startedPassFailed ? run.finishedAtMs + KEYWORD_ONLY_RETRY_MS : claim.retryAtMs;
    if (Date.now() < retryAtMs) return false;
  }
  // Claimed with no await since the claim was read, so two reads that arrive
  // together cannot both start one; every path that started nothing leaves a
  // retry time.
  keywordOnlyRebuild = { setting, retryAtMs: Number.POSITIVE_INFINITY, startedAtMs: null };
  let started = false;
  let askedAtMs = 0;
  try {
    if ((await readMemoryRunState()).status === "running") return false;
    if (!(await embedLockFree())) return false;
    const { updateInFlight } = await import("@/lib/updater");
    if (await updateInFlight()) return false;
    console.warn(
      `[clawkeep-memory] the memory index is keyword-only while memory search uses "${status.provider}" `
      + `(${status.model || "no model named"}); asking OpenClaw for one full rebuild (memory index --force)`,
    );
    askedAtMs = Date.now();
    const result = await startMemoryIndex("full", "manual", { embedderChanged: true, forAgent: status.agentId });
    started = result.accepted;
    if (started) keywordOnlyRebuild = { setting, retryAtMs: Number.POSITIVE_INFINITY, startedAtMs: askedAtMs };
    else console.warn(`[clawkeep-memory] the keyword-only rebuild was not started: ${result.declined ?? "declined"}`);
    return started;
  } catch (err) {
    console.warn("[clawkeep-memory] the keyword-only rebuild could not be started:", err instanceof Error ? err.message : err);
    return false;
  } finally {
    if (!started) keywordOnlyRebuild = { setting, retryAtMs: Date.now() + KEYWORD_ONLY_RETRY_MS, startedAtMs: null };
  }
}

/**
 * Is the lock every `memory index` on this box takes free right now? Asked the
 * way the pass will take it — `flock -n` — so "free" means the pass would not
 * meet it. Anything but a clean yes (busy, no flock, no data directory) is no.
 */
function embedLockFree(): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("flock", ["-n", "-E", String(LOCK_BUSY_EXIT), EMBED_MIGRATION_LOCK, "true"], { stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

/**
 * Has the core disowned this index? Only ever answered from a reading the
 * probe really produced — `unknown` is the value an unavailable status carries,
 * and it must never be read as a verdict.
 */
function staleIndexIdentity(status: Pick<ClawKeepMemoryStatus, "indexIdentity">): boolean {
  return status.indexIdentity === "mismatched" || status.indexIdentity === "missing";
}

/** The status verdict this module keys its own behaviour on, said once. */
function providerFellBack(status: Pick<ClawKeepMemoryStatus, "errorCode">): boolean {
  return status.errorCode === "provider_mismatch";
}

/**
 * What "Index now" should actually run.
 *
 * Observed on .177, not reasoned about: on a box whose vector index has never
 * been built, `openclaw memory index` WITHOUT `--force` exits 1 with
 * `no such table: memory_index_chunks_vec`, while the same command with
 * `--force` exits 0 and builds it. So the very first click of "Index now" —
 * the most likely click a new owner ever makes — would have failed with a
 * message telling them to check a model that was perfectly fine.
 *
 * There is nothing to preserve when the index is empty, so the first build IS
 * the full build. The run records the mode it really used, and the panel
 * prints it, so "Index now" never claims an incremental pass it did not do.
 *
 * THE SAME RULE FOR AN INDEX THE CORE HAS DISOWNED (TASK-1024). An incremental
 * pass adds and replaces rows inside an index whose identity the core has
 * already rejected; it cannot make that index valid again, so it fails, and
 * every route to it — the owner's "Index now", the nightly schedule — used to
 * fail the same way until somebody found the Full reindex button. After the 4.0
 * update, which changed how text is cut into chunks, that was every box that
 * had ever indexed. There is nothing to preserve in an index that will be
 * thrown away, so here too the honest pass IS the full one, and the run line
 * says "full" because that is what ran.
 *
 * …FOR THE OWNER, NEVER FOR THE SCHEDULE (TASK-1197). A full pass over a
 * disowned index throws away every embedding the box has and spends hours
 * making them again, and that is a decision somebody makes, not one a timer
 * makes at 03:00 because a fingerprint went missing. So a scheduled request
 * against a disowned index answers `null` — no pass at all — and the slot is
 * declined with `full_reindex_required`; the amber banner the status already
 * draws ("… Run a full reindex") is what tells the owner, and the button is how
 * they answer it. Running the incremental pass instead would be no kinder: it
 * cannot make the index valid, so it would fail every night with a message that
 * blames the model. The EMPTY index keeps its upgrade on every trigger, the
 * schedule's included: there is nothing in it to throw away, and a first build
 * is exactly the work an incremental pass into no index would have done.
 *
 * Answered from the cached reading when there is one (stale included, and
 * one a run has changed since: the cost of a stale zero is one more pass
 * over an index that was just built, inside the ten seconds before the
 * refresh lands). Only a box that has never been probed — or whose reading is
 * about another agent than the default, which counts as none (see
 * planIndexPass) — waits for the probe —
 * `lastMemoryStatus` rather than `getMemoryStatus`, which now waits for the
 * settled reading after a run, and a click of "Index now" seconds after a
 * pass must not sit behind that probe — and `startMemoryIndex` asks this
 * AFTER declining a caller that overlaps a run, so that wait never overlaps
 * one.
 */
export async function resolveIndexMode(
  requested: MemoryIndexMode,
  trigger: MemoryIndexTrigger = "manual",
): Promise<MemoryIndexMode | null> {
  const plan = await planIndexPass(requested, trigger, await openclawDefaultAgentId());
  return plan.heldBack ? null : plan.mode;
}

/** What {@link planIndexPass} decided: a pass to run, or none. */
interface IndexPassPlan {
  mode: MemoryIndexMode;
  fellBack: boolean;
  /**
   * The index needs the full pass this trigger may not start: a scheduled
   * request against an index the core has disowned. Nothing runs, and
   * `startMemoryIndex` declines with `full_reindex_required`.
   */
  heldBack: boolean;
}

/**
 * The mode {@link resolveIndexMode} answers, plus the one other thing the same
 * reading already knows: whether the core is embedding with a model the
 * configuration never asked for.
 *
 * Carried forward rather than asked for again at the end, because by the time a
 * pass has failed the cached reading has been dropped (`finish` unsettles it on
 * purpose) and re-probing to word a failure would put a process boot between
 * the owner and their error message.
 *
 * A `full` request STILL COSTS NOTHING. There is nothing to decide about a pass
 * that is already full, and putting a probe in front of the Full reindex button
 * would be a regression for every box that presses it — so that arm reads
 * `cachedStatus` straight and takes "no reading yet" for an answer. NOT
 * `peekMemoryStatus`, which starts a probe in the background when the cache is
 * cold or aged: that is right for a panel that will be rendered again in five
 * seconds and wrong here, where it would boot a second OpenClaw alongside the
 * indexer this call is about to spawn.
 *
 * A box in this state has a reading: the panel carrying the button polls the
 * status to draw the banner that names it, and `warmMemoryStatusCache` pays for
 * the first one at boot. Without one the pass is worded the way it always was.
 *
 * ONLY A READING ABOUT `agentId`, the agent the pass will index, decides
 * anything (TASK-2248). A cached reading from before the owner renamed or
 * re-pointed the default agent is about an index this pass will not touch: its
 * zero chunks would send `--force` to the new agent's populated index unasked.
 * Such a reading counts as none — a box never probed for this agent, which
 * waits for the probe — and if even that answer is about another agent (the
 * config moved again under it) the pass runs as asked, as for a box we know
 * nothing about.
 */
async function planIndexPass(
  requested: MemoryIndexMode,
  trigger: MemoryIndexTrigger,
  agentId: string,
): Promise<IndexPassPlan> {
  if (requested === "full") {
    const seen = cachedStatus?.agentId === agentId ? cachedStatus : null;
    return { mode: "full", fellBack: seen !== null && seen.available && providerFellBack(seen), heldBack: false };
  }
  try {
    // The schedule pays for a FRESH reading. Nobody is waiting on a 03:00 slot,
    // and "empty" is the one verdict that sends `--force` to the core unasked:
    // a cached zero from before a manual pass filled the index would re-embed
    // that index on a timer. The owner's click keeps the cached reading, for the
    // reasons above.
    let status = await (trigger === "schedule" ? reloadMemoryStatus() : lastMemoryStatus());
    if (status.agentId !== agentId) status = await reloadMemoryStatus();
    if (status.agentId !== agentId) return { mode: requested, fellBack: false, heldBack: false };
    // `available` is load-bearing: a failed CLI probe returns the unavailable
    // status, which also reports zero chunks AND an "unknown" identity. Without
    // this check a probe timeout would silently turn a scheduled incremental
    // pass into a --force re-embed of an index that was perfectly fine.
    if (!status.available) return { mode: requested, fellBack: false, heldBack: false };
    const fellBack = providerFellBack(status);
    // Nothing indexed: the first build IS the full one, on every trigger.
    if (status.chunks === 0) return { mode: "full", fellBack, heldBack: false };
    // Nothing EMBEDDED is the same case for the vectors, and the schedule's too:
    // a keyword-only index holds no embedding a full pass could throw away, so
    // holding the slot back for the owner (TASK-1197's reason) protects nothing
    // and leaves search matching words only until somebody clicks.
    if (status.errorCode === "index_keyword_only") return { mode: "full", fellBack, heldBack: false };
    if (staleIndexIdentity(status)) {
      // Disowned: the owner's request is upgraded (TASK-1024), the schedule's
      // is held back (TASK-1197) — see resolveIndexMode.
      return trigger === "schedule"
        ? { mode: requested, fellBack, heldBack: true }
        : { mode: "full", fellBack, heldBack: false };
    }
    return { mode: requested, fellBack, heldBack: false };
  } catch {
    // Same rule when the probe throws: run what was asked rather than
    // upgrading on a box we know nothing about — and claim to know nothing
    // about its provider either, so the failure below is worded generically.
    return { mode: requested, fellBack: false, heldBack: false };
  }
}

/** Takes the run lock. Called inside `runRecordSection` only (see startMemoryIndex). */
async function acquireRunLockInSection(): Promise<boolean> {
  await ensureDataDir();
  try {
    await fs.mkdir(RUN_LOCK_PATH, { mode: 0o700 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const state = await readPersistedRunState();
  if (state.status === "running") {
    // Liveness (the start key) plus the stall rule, never age (TASK-2431).
    const verdict = runningRecordVerdict(state);
    if (verdict === "going") return false;
    await settleStaleRun(state, verdict);
  } else {
    await fs.rm(RUN_LOCK_PATH, { recursive: true, force: true });
  }
  try {
    await fs.mkdir(RUN_LOCK_PATH, { mode: 0o700 });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
}

/**
 * A pass `stopMemoryIndex` ended. The same code as any other interruption —
 * the index is in the same state either way — worded so nobody reads a stop
 * they asked for as a fault, and worded BY MODE, because the two leave
 * different things behind. A stopped incremental pass committed every file it
 * finished, and the next incremental pass skips them. A stopped FULL pass did
 * not: ClawBox's own rebuild empties the store and drops its identity first,
 * and OpenClaw's `--force` builds into a temporary database it never swaps in.
 * The next pass that completes it is a full one (planIndexPass upgrades an
 * incremental ask over the stale identity), so saying "an incremental pass
 * carries on" there would send the assistant to a pass that is not one.
 */
const STOPPED_FAILURE = {
  error: "Indexing was stopped before it finished. An incremental pass carries on from the files already indexed.",
  errorCode: "interrupted" as const,
};
/**
 * A stopped FULL pass, by arm. OpenClaw's `--force` builds into a temporary
 * database it never swapped in, so its index stays as it was. ClawBox's own
 * rebuild emptied the store before it began, so the index holds only what it
 * re-embedded by the stop — "stays as it was" would be untrue there.
 */
const STOPPED_FULL_FAILURE = {
  openclaw: {
    error: "The full reindex was stopped before it finished; the index stays as it was. Only a new full reindex rebuilds it, and that needs the owner's go.",
    errorCode: "interrupted" as const,
  },
  local: {
    error: "The full reindex was stopped before it finished; the index holds only the files it re-embedded so far. Only a new full reindex rebuilds it, and that needs the owner's go.",
    errorCode: "interrupted" as const,
  },
};

/** The two verdicts both arms can reach, said once. */
const TIMED_OUT_FAILURE = {
  error: "Indexing timed out. Try again after the device is idle.",
  errorCode: "timed_out" as const,
};
const INDEX_FAILED_FAILURE = {
  error: "Indexing failed. Check that the embedding model is available, then try again.",
  errorCode: "index_failed" as const,
};
/**
 * A scheduled pass stopped short of rebuilding an index (TASK-1197): the
 * vectors on disk answer to another embedder, and throwing them away is the
 * owner's call, not the schedule's. Nothing was deleted.
 *
 * Says what happened to the pass and stops there, for the reason
 * PROVIDER_MISMATCH_FAILURE gives: the amber banner beside it already carries
 * "Run a full reindex", and the card must not print that instruction twice.
 */
const FULL_REINDEX_REQUIRED_FAILURE = {
  error: "Scheduled run stopped: this index needs a full reindex, which only you can start.",
  errorCode: "full_reindex_required" as const,
};
/**
 * The one failure this module can name a cause for, and the reason TASK-1024
 * needed more than a catch-all.
 *
 * "Check that the embedding model is available" is a fine last word when the
 * box knows nothing, and a bad one when it knows this: the model in the panel
 * is installed, answering and irrelevant, because the core never asked it. The
 * customer checked it, found it healthy, and was left with a button that did
 * not help. Said here instead of left to the banner because the run line is
 * what a failed pass puts in front of the owner.
 *
 * DELIBERATELY NOT THE BANNER'S SENTENCE. The two fire together — the run code
 * is decided from the same verdict the banner is drawn from — and the card
 * showed the identical ninety characters twice, telling the owner to re-run
 * setup in both. This one states what happened to the pass; the banner above it
 * gives the instruction. It still stands alone, because a config put right
 * between the pass and the render clears the banner and leaves this line.
 */
const PROVIDER_MISMATCH_FAILURE = {
  error: "Indexing failed: the embedding model in use is not the one you configured.",
  errorCode: "provider_mismatch" as const,
};

function fixedFailure(
  code: number | null,
  signal: NodeJS.Signals | null,
): { error: string; errorCode: MemoryRunErrorCode } {
  // 124 is `timeout`'s own verdict. Nothing here runs a pass under one — a
  // pass has no time limit — so this words a limit somebody else put on it.
  if (code === 124) return TIMED_OUT_FAILURE;
  // Killed from outside — the OOM killer, an operator, a service restart. The
  // embedding model had nothing to do with it, so do not send the owner to
  // check it; the same words the reconcile uses for a run lost to a reboot.
  if (signal || code === null) return { error: INTERRUPTED_MESSAGE, errorCode: "interrupted" };
  if (code === LOCK_BUSY_EXIT) {
    return { error: "The embedding model is still being set up. Try again in a few minutes.", errorCode: "migration_busy" };
  }
  if (EXEC_FAILURE_EXITS.has(code)) {
    return { error: "OpenClaw is not installed or could not be started.", errorCode: "openclaw_missing" };
  }
  return INDEX_FAILED_FAILURE;
}

/**
 * What the core prints on its way OUT of every run, pass or fail: the receipt
 * for closing the agent database (`[state/agent-db] agent database clean-close
 * receipt: written`, sometimes behind a clock). Never the reason for anything.
 */
const CLOSE_RECEIPT_RE = /\[state\/agent-db\] agent database clean-close receipt\b/;

/** One redraw of the reporter's counter (`Indexing session files… 19158/30949 · elapsed 36:10 · eta 22:15 62%`). */
const PROGRESS_REDRAW_RE = /^Indexing [a-z ]+… \d+\/\d+ · elapsed [\d:]+/;

/**
 * Two more lines that are never the reason a pass failed (TASK-2431): the
 * stale-lease notice a pass prints as it reaps the lease a killed pass left
 * (recovery, not a fault), and `script`'s own line when it is told to end the
 * session. A pass that failed on OpenClaw's memory workspace lock printed both
 * after the error that named the lock.
 */
const RECOVERY_NOTICE_RE = /\[state\/agent-db\] agent database stale lease:|^Session terminated, killing shell/;

/**
 * The CLI's own last word, for the device log.
 *
 * Only the tail is kept (see `createIndexProgressReader`): nothing here needs
 * the transcript — just whatever it said before it gave up. Its LAST line is
 * not that since OpenClaw 2026.11.3: the core closes the agent database after
 * the failure and says so, so every failed pass was logged as "agent database
 * clean-close receipt: written" and the reason one line up — `Memory index
 * failed (main): worker task capacity reached` on the owner's box, after 82
 * minutes with the assistant stopped — was thrown away. The receipt, the
 * counter's redraws and the recovery notices (RECOVERY_NOTICE_RE) are
 * skipped: the last line that says something is the one kept.
 */
export function lastMeaningfulLine(text: string): string {
  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line
      && !CLOSE_RECEIPT_RE.test(line)
      && !PROGRESS_REDRAW_RE.test(line)
      && !RECOVERY_NOTICE_RE.test(line));
  return lines.length ? lines[lines.length - 1].slice(0, 300) : "";
}

/**
 * How a pass ENDED, in the vocabulary of whichever arm ran it.
 *
 * Deliberately raw. The two arms fail in genuinely different ways — an exit
 * code and a signal on one, a thrown error on the other — and flattening that
 * at the source would mean each arm privately deciding what the owner is told.
 * `fixedFailure` and `localFailure` do the wording, in one place, below.
 */
type PassOutcome =
  | { kind: "exit"; code: number | null; signal: NodeJS.Signals | null }
  | { kind: "threw"; error: unknown };

/**
 * One indexing pass, however it is performed.
 *
 * The whole point of the interface is that everything AROUND a pass — the
 * decline, the lock, the run-state file, the liveness reconcile, the stall
 * watchdog, the cache invalidation and the reload behind it — is written once
 * and is the same on both editions. Only the work in the middle differs.
 */
interface IndexPass {
  /**
   * Recorded as `childPid` (with its `childStartKey`), which the lock claim
   * checks with `runIsAlive`. The OpenClaw arm records the indexer's own pid —
   * the CURRENT one, after a retry (see startOpenclawPass). The local arm
   * records THIS process, which is the same fact for a pass that runs inside
   * it: while the web server is up the run is going, and a run lost to a
   * restart reads dead and is reconciled as interrupted — exactly as before.
   */
  readonly pid: number;
  /** Settles when the pass has ended, whatever became of it. */
  ended: Promise<PassOutcome>;
  /** Give up on it. Not the same as failing: the caller decides what to say. */
  abandon(): void;
  /** Its own last words, for the device log and never for the response. */
  tail(): string;
}

/**
 * The pseudo-terminal host for the OpenClaw pass, or null when the box has
 * none — in which case the pass runs on a pipe exactly as it always did and
 * the card keeps its bar with no numbers. See openclaw-index-progress.ts for
 * why a terminal is the only way to get them.
 */
function ptyHost(): string | null {
  const override = process.env.CLAWKEEP_MEMORY_PTY_HOST?.trim();
  for (const candidate of override ? [override] : ["/usr/bin/script", "/bin/script"]) {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return candidate;
    } catch { /* try the next one */ }
  }
  return null;
}

/** How long an exited indexer's pipes may stay open under a descendant before they are let go. */
const PIPES_AFTER_EXIT_MS = 10_000;

/** How often the OpenClaw arm reads its progress. `publishProgress` throttles the writes. */
const OPENCLAW_PROGRESS_POLL_MS = 1_000;
/**
 * The same reading off a terminal, where there are no counts to SHOW but the
 * stall watchdog still has to see the pass move: the chunks in the index it is
 * writing, on a slower clock — it is a COUNT over the whole index, on the web
 * server's event loop — and never drawn on the card.
 */
const OPENCLAW_ACTIVITY_POLL_MS = 15_000;

/**
 * How far a pass has got, on its way to the card and the stall watchdog.
 * `shown: false` is for the watchdog alone: off a terminal the OpenClaw arm
 * has a chunk count but no file counts, and a bar with numbers that never move
 * would be a claim the box cannot back.
 */
type PassProgressReporter = (progress: LocalIndexProgress, shown?: boolean) => void;

/**
 * OpenClaw's memory workspace lock (memory-core `short-term-locks`), named in
 * the error a pass gives up with when another process holds it (TASK-2431).
 *
 * A pass that dies holding it — ended by a stop or by the stall watchdog, the
 * OOM killer — leaves the entry behind. memory-core takes over an entry only
 * once it is more than 60 s old AND its owner is dead, and waits only 10 s for
 * it, so a pass started inside that minute exits 1 with "Timed out waiting for
 * memory workspace lock … (held by <the dead pid>)". That is the failure the
 * box logged as `clean-close receipt: active-leases`: the receipt is only the
 * last thing the CLI prints (see CLOSE_RECEIPT_RE). The agent-database lease the
 * dead pass leaves too is not the problem — the next pass reaps it itself
 * ("stale lease: owner-pid-dead"). Waiting the minute out and running the pass
 * again is the recovery; a holder that is still alive (a gateway still on
 * its way down) is waited for the same way.
 */
const WORKSPACE_LOCK_HELD_RE = /Timed out waiting for memory workspace lock/;
/** Past memory-core's 60 s, with room for the CLI's boot. */
const DEFAULT_WORKSPACE_LOCK_RETRY_MS = 65_000;
/** Retries after the first attempt, before the pass is let fail. */
const WORKSPACE_LOCK_RETRIES = 2;
/** How often the wait between two attempts tells the stall watchdog it is waiting on purpose. */
const WORKSPACE_LOCK_WAIT_BEAT_MS = 1_000;

/** Overridable for tests only: nothing a test can wait out takes 65 s. */
function workspaceLockRetryMs(): number {
  const parsed = Number(process.env.CLAWKEEP_MEMORY_LOCK_RETRY_MS?.trim() || NaN);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 10 * 60_000 ? parsed : DEFAULT_WORKSPACE_LOCK_RETRY_MS;
}

function workspaceLockWasHeld(outcome: PassOutcome, tail: string): boolean {
  return outcome.kind === "exit" && outcome.signal === null && outcome.code !== null && outcome.code !== 0
    && WORKSPACE_LOCK_HELD_RE.test(tail);
}

/**
 * Runs the OpenClaw pass, and runs it again when the CLI gave up on a
 * memory workspace lock that someone else holds — up to WORKSPACE_LOCK_RETRIES
 * times, WORKSPACE_LOCK_RETRY_MS apart (see WORKSPACE_LOCK_HELD_RE). One pass
 * to the caller: `ended` is the last attempt's, `abandon` reaches whichever
 * attempt is current or the wait between two, and `onRespawn` names the new
 * attempt's process so the record and the liveness check follow it. Through
 * the wait the record still names the attempt that has exited; what keeps a
 * reader elsewhere from taking the run for lost then is `supervisorPid`. The
 * wait is told to the stall watchdog all through (`onWaiting`): it is the pass
 * doing what it should, not a pass that has hung, and a stall window set
 * shorter than it would otherwise end the pass in the middle of it.
 */
function startOpenclawPass(
  mode: MemoryIndexMode,
  onProgress: PassProgressReporter,
  agentId: string,
  stallMs: number,
  onRespawn: (pid: number) => void,
  onWaiting: () => void,
): IndexPass {
  let current = startOpenclawAttempt(mode, onProgress, agentId, stallMs, onWaiting);
  let abandoned = false;
  let wake: (() => void) | null = null;
  const ended = (async (): Promise<PassOutcome> => {
    for (let retry = 1; ; retry += 1) {
      const outcome = await current.ended;
      if (abandoned || retry > WORKSPACE_LOCK_RETRIES || !workspaceLockWasHeld(outcome, current.tail())) return outcome;
      const waitMs = workspaceLockRetryMs();
      console.warn(
        `[clawkeep-memory] ${mode} index pass found OpenClaw's memory workspace lock held`
        + ` (a pass that ended without releasing it, or the gateway's own memory work);`
        + ` running it again in ${Math.round(waitMs / 1000)} s (${retry}/${WORKSPACE_LOCK_RETRIES})`,
      );
      // Told to the watchdog all through the wait, not only at its two ends: a
      // window shorter than the wait would otherwise fire inside it.
      onWaiting();
      const beat = setInterval(onWaiting, WORKSPACE_LOCK_WAIT_BEAT_MS);
      beat.unref?.();
      try {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, waitMs);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      } finally {
        clearInterval(beat);
        wake = null;
      }
      if (abandoned) return outcome;
      onWaiting();
      try {
        current = startOpenclawAttempt(mode, onProgress, agentId, stallMs, onWaiting);
      } catch (error) {
        // `spawn` throws at once for some failures (ENOMEM, E2BIG) rather
        // than emitting "error". The pass ends on it like on any other end,
        // so `finish` still settles the record and frees the lock.
        return { kind: "threw", error };
      }
      onRespawn(current.pid);
    }
  })();
  return {
    get pid() { return current.pid; },
    ended,
    abandon: () => {
      abandoned = true;
      wake?.();
      current.abandon();
    },
    tail: () => current.tail(),
  };
}

/**
 * Starts `openclaw memory index --agent <agentId>` (`--force` for a full pass)
 * under the lock every `memory index` on the box takes. Where there is a
 * terminal to run it on, its progress comes from the counts it prints there
 * and from that agent's own database.
 */
function startOpenclawAttempt(
  mode: MemoryIndexMode,
  onProgress: PassProgressReporter,
  agentId: string,
  stallMs: number,
  /** The index was written to: progress for the stall watchdog, whatever the counts say. */
  onActivity: () => void,
): IndexPass {
  const host = ptyHost();
  // The environment the pass is spawned with, so the database watched is the
  // one its pinned state directory names. The scratch copies already there
  // are listed BEFORE the spawn: the one this attempt makes is the new name,
  // whatever the wall clock did (see openclaw-index-progress.ts), and a list
  // taken after the spawn could already hold it.
  const dbPath = openclawAgentDbPath(agentId, openclawEnv());
  const preexisting = scratchIndexNames(dbPath);
  // The agent the status reads (`openclawDefaultAgentId`), so the card's
  // counts and the pass that moves them are about the same index.
  const args = ["memory", "index", "--agent", agentId];
  if (mode === "full") args.push("--force");
  // `--verbose` is what selects the reporter's `line` face — the one that
  // prints the counts. Only asked for where there is a terminal to print them
  // on; on a pipe the reporter prints nothing either way.
  if (host) args.push("--verbose");
  // `-n -E 75` so a busy migration comes back as its own exit code rather than
  // looking like an indexing failure the customer should retry.
  //
  // `--no-fork` is load-bearing, not tidiness. util-linux `flock` defaults to
  // forking the command and waiting on it, so the process under supervision
  // would be the WRAPPER: killing it on a stop or on a failed state write
  // would leave `openclaw memory index` running unsupervised while the lock it
  // was holding is released with the wrapper — the exact opposite of what both
  // of those paths are trying to achieve. With `--no-fork` flock execs into
  // openclaw — and with OPENCLAW_NO_RESPAWN in the environment (see
  // openclawEnv) that is the CLI itself rather than a launcher in front of it.
  const indexer = [
    "flock", "--no-fork", "-n", "-E", String(LOCK_BUSY_EXIT), EMBED_MIGRATION_LOCK, openclawBin(), ...args,
  ];
  // On a terminal, `script` is the one process between this module and the
  // indexer, and it is a faithful stand-in for it: it execs the command (via
  // `sh -c 'exec …'`, so there is no shell left in between), exits when the
  // indexer exits and with its code (`-e`), and forwards the SIGTERM `terminate`
  // sends. SIGKILL, the escalation, closes the terminal under the indexer,
  // which ends it with SIGHUP — nothing in `memory index` handles that — so the
  // lock it holds is released with it rather than outliving the record.
  //
  // stdin is a pipe nothing writes to, never /dev/null: `script` on a
  // non-terminal stdin reacts to EOF, and the pass must not depend on how a
  // given util-linux release does.
  const child = host
    ? spawn(/* turbopackIgnore: true */ host, ptyHostArgs(indexer), {
      env: { ...openclawEnv(), SHELL: "/bin/sh" },
      stdio: ["pipe", "pipe", "pipe"],
    })
    : spawn(indexer[0], indexer.slice(1), { env: openclawEnv(), stdio: ["ignore", "ignore", "pipe"] });
  child.stdin?.on("error", () => { /* nothing is ever written to it */ });
  // What the CLI says — on a terminal its stdout and stderr arrive as one
  // stream — is kept for the device log and NOT for the response: this
  // module's contract is that raw CLI output, paths and provider errors stop
  // here. Without it a run that failed in 1.3 s left the owner with the
  // catch-all "check that the embedding model is available" — about a model
  // that was answering perfectly — and nothing anywhere on the box said why.
  // Draining the pipes is also what keeps a chatty run from blocking on a full
  // one. The same reader picks the reporter's counts out of it.
  const reader = createIndexProgressReader();
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (text: string) => reader.push(text));
  }
  // Files come from the reporter, chunks from the index being written; the
  // two are joined here, on a clock rather than per write, because the chunk
  // count is a database read. Off a terminal nothing is SHOWN and
  // `run.progress` stays null — a bar with numbers that never move would be a
  // claim the box cannot back — but the chunks are still counted, slower, for
  // the stall watchdog (TASK-2431).
  const since = Date.now();
  const readAs = { rebuild: mode === "full", preexisting };
  let chunks = 0;
  /** The write mark at the last reading; `undefined` before the first. */
  let lastWrite: string | null | undefined;
  let poll: NodeJS.Timeout | null = setInterval(() => {
    const counts = host ? reader.latest() : null;
    const counted = countIndexChunks(dbPath, since, readAs);
    if (counted !== null) chunks = counted;
    onProgress({ filesDone: counts?.filesDone ?? 0, filesTotal: counts?.filesTotal ?? 0, chunks }, host !== null);
    // A commit that moved no count — chunks replaced one for one — is
    // progress all the same, and so is a scratch index appearing where the
    // last reading found none; an index nobody writes keeps its mark. The
    // first reading is only the baseline.
    const written = indexWriteMark(dbPath, since, readAs);
    if (written !== null && lastWrite !== undefined && written !== lastWrite) onActivity();
    lastWrite = written;
    // Off a terminal, inside the stall window however short it is set: a
    // window shorter than the clock would end a pass that is writing chunks
    // before its first reading.
  }, host ? OPENCLAW_PROGRESS_POLL_MS : Math.min(OPENCLAW_ACTIVITY_POLL_MS, Math.max(250, Math.floor(stallMs / 4))));
  poll.unref();
  const stopPolling = () => {
    if (poll) clearInterval(poll);
    poll = null;
  };
  // Listen BEFORE the first await. A busy migration lock makes `flock -n`
  // exit in a couple of milliseconds, inside the state write below; with the
  // listeners attached after it, that exit went unseen, the run stayed
  // "running" with a dead pid, and the reconcile later called it interrupted
  // — the one outcome `-E 75` exists to avoid. A spawn error is emitted on
  // the next tick, which without a listener is an unhandled event.
  /** See the `exit` listener below. */
  let pipesOpen: NodeJS.Timeout | undefined;
  let draining: NodeJS.Timeout | undefined;
  const ended = new Promise<PassOutcome>((resolve) => {
    child.once("error", (err) => {
      stopPolling();
      resolve({ kind: "exit", code: (err as NodeJS.ErrnoException).code === "ENOENT" ? 127 : 1, signal: null });
    });
    child.once("close", (code, signal) => {
      clearTimeout(pipesOpen);
      clearInterval(draining);
      stopPolling();
      resolve({ kind: "exit", code, signal });
    });
  });
  // `close` waits for the child's pipes as well as its exit, and a descendant
  // that inherited them can hold them open long after the indexer is gone.
  // Once the indexer itself has exited, its pipes (and the reader on them)
  // are let go PIPES_AFTER_EXIT_MS later, which closes them and ends the
  // attempt with the exit's own code. Never while the indexer still runs.
  child.once("exit", () => {
    // The indexer is done; what is left is its pipes draining, which is not
    // a pass that stopped moving. Told to the stall watchdog until `close`
    // (at most PIPES_AFTER_EXIT_MS), so a window shorter than the drain does
    // not call an indexer that exited 0 stalled.
    onActivity();
    draining = setInterval(onActivity, 1_000);
    draining.unref?.();
    pipesOpen = setTimeout(() => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, PIPES_AFTER_EXIT_MS);
    pipesOpen.unref?.();
  });
  return {
    pid: child.pid ?? 0,
    ended,
    abandon: () => {
      stopPolling();
      terminate(child);
    },
    tail: () => reader.tail(),
  };
}

function startLocalPass(
  mode: MemoryIndexMode,
  onProgress: LocalIndexProgressReporter,
  onHeartbeat: () => void,
  mayDiscard: boolean,
): IndexPass {
  const controller = new AbortController();
  let tail = "";
  // `EMBED_MIGRATION_LOCK` is deliberately not taken here. Its only other
  // holder is `scripts/ensure-local-embeddings.sh`, which writes openclaw.json
  // and never runs on this SKU, so `RUN_LOCK_PATH` is the whole single-flight
  // and a second lock would only be a second thing to leave behind.
  //
  // `mayDiscard` is false for the schedule: the plan's reading can be minutes
  // old, so the pass re-checks the store itself before it empties anything.
  const ended = runLocalIndexPass(mode, controller.signal, onProgress, { mayDiscard, onHeartbeat }).then(
    (result): PassOutcome => {
      // The pass's own numbers exist nowhere else — the run record keeps a
      // status and a duration, not a count — so they are said once, here.
      console.warn(
        `[memory-index] ${mode} pass: ${result.files} files, ${result.chunks} chunks`
        + (result.failures ? `, ${result.failures} unreadable` : "")
        + (result.capped ? " (the index reached its ceiling)" : ""),
      );
      // A success is an exit 0, in the vocabulary the other arm already speaks,
      // so `finish` has one shape to reason about instead of two.
      return { kind: "exit", code: 0, signal: null };
    },
    (error): PassOutcome => {
      tail = error instanceof Error ? error.message : String(error);
      return { kind: "threw", error };
    },
  );
  return {
    pid: process.pid,
    ended,
    abandon: () => controller.abort(),
    tail: () => tail,
  };
}

/**
 * What the owner is told when the LOCAL pass threw.
 *
 * Mapped onto the codes that already exist rather than adding new ones: every
 * one of them is already worded in ten languages, and none of these outcomes is
 * a thing the owner would act on differently. An embedder that would not answer
 * IS "check that the embedding model is available" — including the 502 the
 * MemAvailable guard answers a wake with, which is the box saying it is too
 * busy right now.
 */
function localFailure(error: unknown): { error: string; errorCode: MemoryRunErrorCode } {
  if (error instanceof IndexPassAbortedError) {
    return { error: INTERRUPTED_MESSAGE, errorCode: "interrupted" };
  }
  // A scheduled pass that found, on the store itself, an index its plan had
  // read as valid. Nothing was deleted; what it needs is the owner's rebuild,
  // and "check the embedding model" would send them to a model that is fine.
  if (error instanceof IndexRebuildRequiredError) return FULL_REINDEX_REQUIRED_FAILURE;
  // Everything else — the embedder refusing (EmbeddingUnavailableError), an
  // unreadable store, a bug — reads the same to the owner and has the same
  // next step.
  return INDEX_FAILED_FAILURE;
}

/**
 * Start one indexing pass, or decline because one is going.
 *
 * Takes the mode the caller ASKED for; the mode actually run (an incremental
 * pass on an empty index becomes a full build, see resolveIndexMode) is what
 * the run records. The decline comes first and costs a file read plus a pid
 * check — never the CLI probe. Resolving the mode before the decline made a
 * second "Index now" wait on the cold probe for as long as the run itself
 * took, then start a second run over the first one's record instead of
 * answering 409. The lock afterwards is the authoritative single-flight for
 * the few milliseconds two callers can both pass the read.
 *
 * The owner's switch is read inside that lock, and `declined` says which of
 * the two refusals happened. Both callers check it before they get here, but
 * neither check is the authorisation: the work between it and this point can
 * take seconds — resolveIndexMode may wait on a cold CLI probe — and a switch
 * flipped inside that window would otherwise start the very pass it forbids.
 * Here the read and the start are on the same side of the lock, so an "off"
 * either prevents a run or lands after one had already begun.
 *
 * The third refusal is the schedule's alone: `full_reindex_required`, for an
 * index the core has disowned, which only the owner rebuilds (see
 * resolveIndexMode). It starts nothing, so it takes no lock and writes no run
 * record — the status banner already says what the owner has to do.
 *
 * The fourth is `gateway_indexes`: an incremental pass on OpenClaw, which the
 * running gateway does by itself. The schedule's slot always; the owner's
 * press while the gateway is up. It starts nothing and stops nothing either.
 *
 * `embedderChanged` is the one pass the switch does not govern, and only on
 * the OpenClaw arm: the rebuild the box owes the CORE'S OWN index after it
 * wrote a new embedder into `memory.search` itself. That index exists whether
 * or not Memory Shard is on — it is the agent's MEMORY.md, USER.md and
 * memory/*.md, which the core indexes for its own memory search — and after
 * the write the core pauses vector search over it until a forced rebuild.
 * `ensure-local-embeddings.sh` runs that same rebuild for the other direction
 * with no regard for the switch, and so does the gateway pre-start's for a
 * change of the index's settings. Where ClawBox is the indexer its index holds
 * only the folders the owner chose, so there the switch still decides.
 *
 * `forAgent` is for a caller whose reason to index is a reading about one
 * agent (the keyword-only rebuild): when the box's default agent is no longer
 * that one by the time the pass is planned, nothing starts and the answer is
 * `agent_changed` — a verdict about one agent's index never forces another's.
 */
export async function startMemoryIndex(
  requested: MemoryIndexMode,
  trigger: MemoryIndexTrigger = "manual",
  options: { embedderChanged?: boolean; forAgent?: string } = {},
): Promise<{
  accepted: boolean;
  run: MemoryRunState;
  declined?: "running" | "disabled" | "full_reindex_required" | "agent_changed" | "gateway_indexes";
}> {
  const current = await readMemoryRunState();
  if (current.status === "running") return { accepted: false, declined: "running", run: current };

  // The agent this pass is about, bound before the plan (the read never
  // rejects): the reading that decides the mode and the pass that runs it
  // answer for the same agent, so a default re-pointed in between cannot have
  // the old agent's empty index send `--force` to the new one's populated
  // index. The plan may wait seconds on a probe, so the id is read again after
  // it, and a re-point inside that wait is planned once more for the agent
  // the box means now. Read before the run is on record, too, so nothing
  // between the state write and the spawn below waits on the disk.
  let agentId = await openclawDefaultAgentId();
  let plan = await planIndexPass(requested, trigger, agentId);
  const repointed = await openclawDefaultAgentId();
  if (repointed !== agentId) {
    agentId = repointed;
    plan = await planIndexPass(requested, trigger, agentId);
  }
  const { mode, fellBack, heldBack } = plan;
  if (options.forAgent !== undefined && options.forAgent !== agentId) {
    return { accepted: false, declined: "agent_changed", run: await readMemoryRunState() };
  }
  if (heldBack) return { accepted: false, declined: "full_reindex_required", run: await readMemoryRunState() };
  // OpenClaw 2026.11.3 runs `memory index` only with the gateway stopped, and
  // its running gateway keeps the index current by itself (it syncs on file
  // changes and on search, docs/cli/memory.md). An incremental pass is that
  // same work, so on OpenClaw nothing stops the chat for it: not the
  // schedule's slot, and not the owner's "Index now" while a gateway is up
  // to do it. That press used to stop the assistant, wait a minute for a stop
  // that takes five on a gateway in use, give up and start it again — six
  // minutes down, nothing indexed, three times on the owner's box on
  // 2026-11-15. With no gateway running there is nobody else to do the work
  // and nothing to stop, so the owner's pass runs. A FULL pass (the owner's
  // rebuild, and the one the box itself needs) still runs, offline.
  if (mode === "incremental" && !openclawIsAbsent() && (trigger === "schedule" || await openclawGatewayRuns())) {
    return { accepted: false, declined: "gateway_indexes", run: await readMemoryRunState() };
  }
  const coreIndexRebuild = options.embedderChanged === true && !openclawIsAbsent();
  // Nor does a new embedder over an index that holds NO chunks: the running
  // gateway builds an index with no chunks under the embedder it is configured
  // with before it answers a search (the rule the pre-start's online rebuild in
  // scripts/openclaw-db-maintenance.py relies on), so there are no vectors to
  // re-make and nothing to stop the chat for. Every new box meets this right
  // after setup, when the cloud defaults move the embedder: the offline pass
  // took the gateway down for ~45 s just as the owner sent the first message,
  // which was lost (TASK-3710). An index that cannot be read (null) keeps the
  // offline pass.
  if (coreIndexRebuild && await openclawGatewayRuns()) {
    const dbPath = openclawAgentDbPath(agentId, openclawEnv());
    if (countIndexChunks(dbPath, 0, { preexisting: scratchIndexNames(dbPath) }) === 0) {
      return { accepted: false, declined: "gateway_indexes", run: await readMemoryRunState() };
    }
  }
  let startedAtMs = Date.now();
  let state: PersistedMemoryRunState = {
    status: "running",
    mode,
    trigger,
    startedAtMs,
    finishedAtMs: 0,
    durationMs: 0,
    error: "",
    errorCode: "",
    progress: null,
    childPid: 0,
    childStartKey: "",
    progressAtMs: 0,
    // Written with the very first record, before the spawn (see the field).
    supervisorPid: process.pid,
    supervisorStartKey: processStartKey(process.pid),
  };
  // The lock and the record that claims it, in one section (TASK-2431): a
  // second start that judged the lock between the two would find the previous
  // run's settled record, take the fresh lock for a stale one, and start a
  // second pass beside this one.
  const claim = await runRecordSection(async (): Promise<"claimed" | "running" | "disabled"> => {
    if (!await acquireRunLockInSection()) return "running";
    if (!coreIndexRebuild && !(await getMemoryShardEnabled())) {
      await fs.rm(RUN_LOCK_PATH, { recursive: true, force: true });
      return "disabled";
    }
    // The record carries the time the claim was really made.
    startedAtMs = Date.now();
    state = { ...state, startedAtMs };
    try {
      await writeRunState(state);
    } catch (err) {
      await fs.rm(RUN_LOCK_PATH, { recursive: true, force: true });
      throw err;
    }
    return "claimed";
  });
  if (claim !== "claimed") return { accepted: false, declined: claim, run: await readMemoryRunState() };
  // Every stamp this claim's record carries until the pass is supervised: a
  // reader in this process takes the claim for going by them (see
  // runningRecordVerdict), never by the record's age.
  const claimStamps = new Set<number>([startedAtMs]);
  startingClaims().add(startedAtMs);
  const endStartClaim = () => {
    for (const stamp of claimStamps) startingClaims().delete(stamp);
    claimStamps.clear();
  };
  /**
   * A start that failed before its pass was supervised, settled once the
   * gateway has been started again (the claim stays registered all through
   * that start, so no reader here frees the lock under it): the record —
   * if it is still this claim's — and the claim's end, in one section.
   */
  const failStart = () => runRecordSection(async () => {
    const onRecord = await readPersistedRunState();
    const ours = onRecord.status === "running" && claimStamps.has(onRecord.startedAtMs);
    endStartClaim();
    if (ours) await markInterrupted(onRecord);
  }).catch(() => undefined);

  // The one line that differs by edition. Everything above and below it — the
  // decline, the lock, the state file, the reconcile, the watchdog, the cache —
  // is the same work whoever does the indexing.
  // How far the pass has got, on its way to the card's bar.
  //
  // The run-state file is the only thing every reader of a run shares — the
  // route, the scheduler, another copy of this module (see process-store.ts) —
  // so progress rides on it rather than on an in-memory channel the route
  // handler might not be looking at. That makes each report an atomic file
  // write, which is why the reporter is throttled rather than passed through:
  // a pass over a folder of unchanged files walks thousands of them a second,
  // and the card reads every three.
  let settled = false;
  let reportedAtMs = 0;
  let reportInFlight = false;
  /** The newest write of the running record, for `finish` to wait behind. */
  let progressWritten: Promise<void> = Promise.resolve();
  /**
   * Writes the running record as it is NOW, after every write before it.
   * Never worth failing a run over. `finish` waits on `progressWritten` before
   * it writes the settled record: `writeJsonAtomic` is a write-then-rename with
   * no ordering between two calls, so a report still in flight would otherwise
   * land after the final state and put a running run's bar back over it — for
   * good, since nothing writes the file again. Chained for the same reason, so
   * a retry's new pid (see startOpenclawPass) cannot be overtaken by an older
   * progress write naming the process before it.
   */
  const persistState = (): Promise<void> => {
    progressWritten = progressWritten
      .then(() => writeRunState(state))
      .catch(() => { /* the next write tries again */ });
    return progressWritten;
  };
  /** A report arrived while a write was on its way: write once more after it. */
  let reportWaiting = false;
  const persistThrottled = () => {
    if (settled) return;
    if (reportInFlight) {
      reportWaiting = true;
      return;
    }
    const now = Date.now();
    // The first report always lands, so the bar gets its denominator the
    // moment the scan has one, whatever the clock says.
    if (reportedAtMs && now - reportedAtMs < PROGRESS_WRITE_EVERY_MS) return;
    reportedAtMs = now;
    reportInFlight = true;
    reportWaiting = false;
    void persistState().finally(() => {
      reportInFlight = false;
      // What came in while the disk was slow is not lost until the next
      // report: a pass that goes quiet right after (a stall, a long file)
      // would otherwise leave the record — `progressAtMs` included — behind.
      if (reportWaiting && !settled) {
        reportWaiting = false;
        reportedAtMs = 0;
        persistThrottled();
      }
    });
  };
  // TASK-2431: the stall watchdog, and the record's own note of when the pass
  // last moved for a reader in another process. Created once the pass is on
  // record, below; a report before that only moves `progressAtMs`.
  let watchdog: StallWatchdog | null = null;
  let progressAtMs = 0;
  let lastMark = "";
  const noteMoved = () => {
    if (settled) return;
    progressAtMs = Date.now();
    watchdog?.touch();
    state = { ...state, progressAtMs };
    persistThrottled();
  };
  const publishProgress: PassProgressReporter = (progress, shown = true) => {
    if (settled) return;
    // The record carries the counts and nothing else: the reporter's object
    // is the pass's own and may grow fields no screen should get.
    if (shown) {
      // The bar's first figures always land, whatever wrote the record just
      // before (a heartbeat from the walk carries no figures to show).
      if (!state.progress) reportedAtMs = 0;
      state = {
        ...state,
        progress: { filesDone: progress.filesDone, filesTotal: progress.filesTotal, chunks: progress.chunks },
      };
    }
    const mark = progressMark(progress);
    if (mark === lastMark) {
      persistThrottled();
      return;
    }
    lastMark = mark;
    noteMoved();
  };
  const stallMs = indexStallMs();
  const localArm = openclawIsAbsent();
  /** Every process this pass has run as: one, unless the OpenClaw arm retried. */
  const passPids = new Set<number>();
  // OpenClaw 2026.11.3: `memory index` needs exclusive offline ownership of the
  // state, so the pass runs with the gateway stopped through its service owner
  // and starts it again however the pass ends (done, failed, stopped,
  // abandoned).
  // Ends the run claim's heartbeat (the OpenClaw arm below); a no-op otherwise.
  let releaseClaim: () => Promise<void> = async () => {};
  if (!localArm) {
    // The stop can take minutes (a gateway in use drains until its unit's
    // stop timeout, and the stop is waited out), far longer than a run may sit
    // with no child before the reconcile calls it interrupted and frees the
    // lock — so the claim is re-stamped while it waits.
    // Every stamp this call writes is remembered: the run on record is this
    // call's only while it carries one of them (another run's record carries
    // its own start time).
    const ourStamps = new Set<number>([state.startedAtMs]);
    // The claim's writes run one after another, so none still in flight can
    // land over a record written after it; the heartbeat keeps going until the
    // pass has been spawned, so a stalled write cannot let the claim lapse
    // between the ownership check and the spawn.
    let claimWrites: Promise<void> = Promise.resolve();
    const writeClaim = (next: PersistedMemoryRunState) => {
      claimWrites = claimWrites.then(() => writeRunState(next)).catch(() => { /* the next stamp tries again */ });
      return claimWrites;
    };
    const stamp = () => {
      const at = Math.max(Date.now(), state.startedAtMs + 1);
      ourStamps.add(at);
      claimStamps.add(at);
      startingClaims().add(at);
      state = { ...state, startedAtMs: at };
      return state;
    };
    let keepClaim: ReturnType<typeof setInterval> | null = setInterval(() => { void writeClaim(stamp()); }, 10_000);
    releaseClaim = async () => {
      if (keepClaim) clearInterval(keepClaim);
      keepClaim = null;
      await claimWrites;
    };
    try {
      await stopOpenclawGatewayForOffline();
    } catch (err) {
      await releaseClaim();
      await startOpenclawGatewayAfterOffline().catch(() => undefined);
      await failStart();
      throw err;
    }
    // Still this run's? Every claim write issued so far has landed first;
    // if another run has taken the lock over, the gateway goes back and this
    // call steps aside.
    await claimWrites;
    const now = await readPersistedRunState();
    if (now.status !== "running" || !ourStamps.has(now.startedAtMs)) {
      await releaseClaim();
      endStartClaim();
      await startOpenclawGatewayAfterOffline().catch(() => undefined);
      return { accepted: false, declined: "running", run: await readMemoryRunState() };
    }
    // The pass starts now; the stop's own time is not the pass's.
    await writeClaim(stamp());
    startedAtMs = state.startedAtMs;
  }
  let pass: IndexPass;
  try {
    pass = localArm
      ? startLocalPass(mode, publishProgress, noteMoved, trigger !== "schedule")
      : startOpenclawPass(mode, publishProgress, agentId, stallMs, (pid) => {
        // An attempt whose spawn failed has no pid (its "error" ends it at
        // once): the record keeps the last real one, which stays in
        // `settlingPasses` until `finish`, so no reader takes the run for lost
        // in between. The key is read now, while the new attempt is certainly
        // this one (see below).
        if (settled || !pid) return;
        passPids.add(pid);
        settlingPasses().add(pid);
        state = { ...state, childPid: pid, childStartKey: processStartKey(pid) };
        void persistState();
      }, noteMoved);
  } catch (err) {
    await releaseClaim();
    if (!localArm) await startOpenclawGatewayAfterOffline().catch(() => undefined);
    await failStart();
    throw err;
  } finally {
    // Spawned (or not): the claim's last write lands before the record names the child.
    await releaseClaim();
  }
  // Set once the pass's own work is over: what follows on the OpenClaw arm is
  // the gateway's start, which moves no count, and the stall watchdog must not
  // read that wait as a pass that stopped moving — nor may an owner's stop
  // that arrives in it turn a pass that finished into a stopped one.
  let workEnded = false;
  // A pass given up on (the owner's stop, the stall watchdog) is settled even
  // if it never ends — see `giveUp` below.
  let abandonGrace: NodeJS.Timeout | null = null;
  let settleAbandoned: ((outcome: PassOutcome) => void) | null = null;
  const abandonedEnd = new Promise<PassOutcome>((resolve) => { settleAbandoned = resolve; });
  if (!localArm) {
    // However the pass ended, the assistant is started again — once more after
    // a pause if the first start fails — and a pass whose assistant could not
    // be brought back is recorded as failed, not succeeded. An attempt that
    // never ends after it was given up on counts as ended here too, so the
    // gateway's start is inside the run, and the run lock is not freed (for a
    // next pass to stop the gateway again) until that start is over.
    const inner = pass;
    const ended = Promise.race([inner.ended, abandonedEnd]).then(async (outcome): Promise<PassOutcome> => {
      workEnded = true;
      watchdog?.stop();
      let lastError: unknown = null;
      for (let tryNo = 0; tryNo < 2; tryNo += 1) {
        try {
          await startOpenclawGatewayAfterOffline();
          return outcome;
        } catch (err) {
          lastError = err;
          console.error("[clawkeep-memory] the gateway did not start again after the index pass:", err instanceof Error ? err.message : err);
          if (tryNo === 0) await new Promise((resolve) => setTimeout(resolve, gatewayRestartRetryPauseMs));
        }
      }
      return { kind: "threw", error: new Error(`The assistant could not be started again after the index pass: ${lastError instanceof Error ? lastError.message : String(lastError)}`) };
    });
    // A getter, not a copy: after a retry the pass is a new process.
    pass = {
      get pid() { return inner.pid; },
      ended,
      abandon: () => inner.abandon(),
      tail: () => inner.tail(),
    };
  }
  if (pass.pid) {
    passPids.add(pass.pid);
    settlingPasses().add(pass.pid);
  }
  // The key is read here, while the child is certainly this one: it was
  // spawned a moment ago and its end has not been collected. A child already
  // gone answers "", and that record is kept alive by `settlingPasses` alone
  // until `finish` has written how it ended.
  state = { ...state, childPid: pass.pid, childStartKey: processStartKey(pass.pid) };
  try {
    // The first write that names the pass, which must land (see the catch);
    // later writes queue behind it.
    // Behind any progress write already on its way, so none can land after
    // it and leave the record without the child's name.
    const named = progressWritten.then(() => writeRunState(state));
    progressWritten = named.catch(() => { /* answered by the await below */ });
    await named;
  } catch (err) {
    // Without this, the pass keeps indexing unsupervised while the lock stays
    // on disk with childPid 0; LOCK_START_GRACE_MS later the reconcile calls
    // the live run interrupted and frees the lock, and a second index starts
    // on top of the first. `finish` is not attached yet, so the pass's end
    // cannot write a final state over this cleanup.
    settled = true;
    pass.abandon();
    // A report queued behind the naming write still runs: drained before the
    // lock goes, so no stale "running" record lands over a next pass's.
    await progressWritten.catch(() => undefined);
    // On the OpenClaw arm the gateway is started again behind the attempt's
    // end (SIGKILLed TERMINATE_GRACE_MS after the SIGTERM at the latest), and
    // the lock is held until that start is over: a next pass taking it
    // earlier would have its offline hold cleared by this start.
    // Bounded like any pass given up on: an attempt whose pipes never close
    // is counted as ended ABANDON_SETTLE_MS on, and the gateway started.
    if (!localArm) {
      const bound = setTimeout(() => settleAbandoned?.({ kind: "exit", code: null, signal: null }), ABANDON_SETTLE_MS);
      bound.unref?.();
      await pass.ended.catch(() => undefined);
      clearTimeout(bound);
    }
    // The claim ends in the same turn as the lock: a reader queued before it
    // still sees the claim and declines, one queued after finds no lock.
    await runRecordSection(async () => {
      endStartClaim();
      for (const pid of passPids) settlingPasses().delete(pid);
      await fs.rm(RUN_LOCK_PATH, { recursive: true, force: true }).catch(() => {});
    });
    throw err;
  }
  // Every way a run is given up on — the owner's stop, the stall watchdog —
  // comes through here, and a pass given up on is settled even if it never
  // ends: the OpenClaw arm is SIGKILLed TERMINATE_GRACE_MS after the SIGTERM,
  // but the local arm can only stop at its next check of the signal, and a
  // pass that never reached one must not hold the lock for ever.
  const giveUp = () => {
    pass.abandon();
    if (abandonGrace) return;
    abandonGrace = setTimeout(() => {
      console.warn(
        `[clawkeep-memory] the ${mode} index pass had not ended ${Math.round(ABANDON_SETTLE_MS / 1000)} s`
        + " after it was given up on; recording it as ended",
      );
      settleAbandoned?.({ kind: "exit", code: null, signal: null });
    }, ABANDON_SETTLE_MS);
    abandonGrace.unref?.();
  };
  const supervised: SupervisedPass = {
    startedAtMs,
    abandon: giveUp,
    stopRequested: false,
    get workEnded() { return workEnded; },
  };
  supervisedPass().current = supervised;
  // Supervised from here on: `supervisedHere` answers for the run.
  endStartClaim();
  // Deliberately no cache invalidation here: nothing the probe reports changes
  // until the pass ends, and dropping the reading at spawn time made the
  // panel's very next read block on the cold probe for the whole run.

  // NO CAP on how long a pass runs (TASK-2431; see the note above
  // LOCK_START_GRACE_MS). A pass is given up on only once it has stopped
  // MOVING for the stall window — see memory-index-stall.ts.
  let stalled = false;
  watchdog = startStallWatchdog(stallMs, () => {
    if (workEnded) return;
    stalled = true;
    giveUp();
  });
  const finish = async (outcome: PassOutcome) => {
    // Before anything else: a report that lands after this point would put a
    // running run's bar back over the settled record.
    settled = true;
    watchdog?.stop();
    if (abandonGrace) clearTimeout(abandonGrace);
    if (supervisedPass().current === supervised) supervisedPass().current = null;
    const finishedAtMs = Date.now();
    // An OpenClaw pass that was given up on is never a success, whatever came
    // back: on a terminal `script` answers the SIGTERM it passes on with an
    // exit 0 of its own, and a stopped pass was recorded as "succeeded". The
    // local arm's outcome is the pass's own word — one that finished before
    // it reached a check of the signal did finish.
    const givenUp = stalled || supervised.stopRequested;
    const ok = outcome.kind === "exit" && outcome.code === 0 && (localArm || !givenUp);
    // The stall first, because it is the one verdict that does not depend on
    // which arm ran: whatever the pass said on its way out, the watchdog is
    // what ended it. After that each arm is worded by its own mapper.
    const mapped = ok
      ? null
      : stalled
        ? STALLED_FAILURE
        : supervised.stopRequested
          ? (mode === "full" ? STOPPED_FULL_FAILURE[localArm ? "local" : "openclaw"] : STOPPED_FAILURE)
          : outcome.kind === "threw"
            ? localFailure(outcome.error)
            : fixedFailure(outcome.code, outcome.signal);
    // The catch-all, and ONLY the catch-all, gives way to the cause the plan
    // already found. Every other verdict above is a fact about how this pass
    // ended — a stall, a signal, a missing binary — and stays what it is:
    // a box whose config the core ignored can still be killed by the OOM
    // killer, and "re-run setup" would be the wrong thing to say about that.
    const failure = mapped && fellBack && mapped.errorCode === "index_failed"
      ? PROVIDER_MISMATCH_FAILURE
      : mapped;
    if (failure) {
      const how = outcome.kind === "exit"
        ? `exit ${outcome.code ?? "none"}${outcome.signal ? `, ${outcome.signal}` : ""}`
        : "threw";
      const why = stalled ? `no progress for ${stallMinutes(stallMs)} min; ` : "";
      console.warn(
        `[clawkeep-memory] ${mode} index run failed (${failure.errorCode}, ${how}): `
        + `${why}${lastMeaningfulLine(pass.tail()) || "it said nothing"}`,
      );
    }
    const finalState: PersistedMemoryRunState = {
      ...state,
      status: ok ? "succeeded" : "failed",
      finishedAtMs,
      durationMs: Math.max(0, finishedAtMs - startedAtMs),
      error: failure ? failure.error : "",
      errorCode: failure ? failure.errorCode : "",
      // The bar belongs to a pass that is going. A finished run says what it
      // did in its own line — mode, trigger, duration — and the index's real
      // counts are the card's own figures by then.
      progress: null,
      childPid: 0,
      childStartKey: "",
      progressAtMs: 0,
      supervisorPid: 0,
      supervisorStartKey: "",
    };
    // See `persistState`: no report may still be on its way to the file.
    await progressWritten;
    // Tried more than once: left unwritten, the record says "running" beside a
    // reaped pid and the next read calls this pass interrupted, whatever it
    // did. Not for ever, though — the lock and the marker below are released
    // either way, because holding them over a disk that stays full would
    // refuse every later run until the web server restarted, and the reconcile
    // then says "interrupted", which is at worst the owner being told to run
    // it again.
    // The settled record and the lock's release in one `runRecordSection`
    // turn (TASK-2431): a start in between would find the settled record,
    // take the lock for its own, and have it removed under it by this
    // release.
    await runRecordSection(async () => {
      for (let attempt = 1; attempt <= SETTLED_WRITE_ATTEMPTS; attempt += 1) {
        try {
          await writeRunState(finalState);
          break;
        } catch (err) {
          if (attempt === SETTLED_WRITE_ATTEMPTS) {
            console.warn(`[clawkeep-memory] could not record how the ${mode} index run ended:`, err);
          } else {
            await new Promise((resolve) => setTimeout(resolve, SETTLED_WRITE_RETRY_MS * attempt));
          }
        }
      }
      // Only now: until the settled record is on disk, a reader must not take
      // the reaped pid for a lost run.
      for (const pid of passPids) settlingPasses().delete(pid);
      await fs.rm(RUN_LOCK_PATH, { recursive: true, force: true }).catch(() => {});
    });
    // Whatever the cache holds now — the reading from before the pass, or one
    // a TTL probe took while the pass was writing the index — predates the
    // index the owner will see. The invalidation alone only marked it stale,
    // and the very next read was answered from it: the card's flip out of
    // "running", drawing "Run a full reindex" over an index that had just
    // been rebuilt (F-C). Unsettled, the next read that finds no run going
    // waits for the probe below instead.
    cachedStatusUnsettled = true;
    invalidateMemoryStatusCache();
    // Refresh behind the finished run rather than on the next read, so the new
    // counts are there by the time the owner looks, not ten seconds after.
    // Awaited only so that `memoryPassSettled` resolves after it: nothing
    // waits on `finish` itself, and the probe starts at this same moment.
    await reloadMemoryStatus().catch(() => { /* the next read tries again */ });
  };
  // A pass that rejected instead of ending is settled the same way: left
  // unhandled, the record would say "running" and the lock stay for good.
  // The OpenClaw arm's `ended` already gives up on an attempt that never ends
  // (and then starts the gateway); the local arm's is raced here.
  passSettling().current = (localArm ? Promise.race([pass.ended, abandonedEnd]) : pass.ended)
    .then(finish, (error: unknown) => finish({ kind: "threw", error }));

  return { accepted: true, run: publicMemoryRunState(state) };
}

/**
 * Stop the running pass, if this process is supervising it. The pass ends the
 * way an interrupted one does — on the local arm between two files, on the
 * OpenClaw arm by SIGTERM to its CLI child — and its own `finish` writes the
 * settled record, frees the lock and refreshes the status, so a stop leaves
 * nothing behind that the next pass trips over. Files an incremental pass
 * indexed before the stop stay indexed; a stopped full pass is completed only
 * by another full one (see STOPPED_FULL_FAILURE).
 *
 * `stopped: false` when there is nothing this process can stop: no pass
 * running, or a run record that is not the pass held here (one a restarted
 * server left behind is reconciled by `readMemoryRunState` itself).
 */
export async function stopMemoryIndex(): Promise<{ stopped: boolean; run: MemoryRunState }> {
  const run = await readMemoryRunState();
  const held = supervisedPass().current;
  if (run.status !== "running" || !held || held.startedAtMs !== run.startedAtMs || held.workEnded) {
    return { stopped: false, run };
  }
  held.stopRequested = true;
  held.abandon();
  return { stopped: true, run };
}
