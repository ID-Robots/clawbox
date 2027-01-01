import { exec as execCb, execFile as execFileCb } from "child_process";
import { promisify } from "util";
import { readFile, realpath, rm, writeFile } from "fs/promises";
import { existsSync, lstatSync, readdirSync, readFileSync } from "fs";
import path from "./runtime-path";
import { installedOpenclawVersion, openclawSkippedLine, openclawUpdateSkip, type OpenclawUpdateSkip } from "./openclaw-update-skip";
import { get, getKnown, set, setMany } from "./config-store";
import {
  CONFIG_PATH,
  findOpenclawBin,
  GATEWAY_PORT,
  restartGateway,
  runOpenclawConfigSet,
  runOpenclawConfigSetBatch,
  openclawIsAbsent,
  gatewayIsAbsent,
} from "./openclaw-config";
import {
  LEGACY_EXEC_APPROVALS_RE,
  legacyExecApprovalsBlocker,
} from "./openclaw-doctor-blocker";
import {
  DOCTOR_SERVICE_OWNERSHIP_RE,
  withExternalGatewaySupervisor,
} from "./openclaw-doctor-ownership";
import { hasHermesHarness, readEdition, type EditionName } from "./edition-source";
import { runHermesCli } from "./hermes-cli";
import { hermesHome } from "./hermes-env";
import { waitForPortOpen } from "./port-probe";
import { monotonicNow } from "./monotonic-clock";
import { gatewayStartBudgetMs, waitForGatewayStartBeforeStop } from "./gateway-start-guard";
import { parseHermesVersion } from "./version-utils";
import { isSafeBranch } from "./update-branch";
import {
  probeUpdateHost,
  resolveUpdateChannel,
  UpdateChannelError,
  workstationRefMissingReason,
  workstationRefMissingUpdateError,
  type UpdateChannel,
} from "./update-channel";
import { classifyUpdaterHandover } from "./updater-handover";
import { startRootStep } from "./root-step-runner";
import { preserveLocalEdits } from "./local-edits";
import { watchRootStepProgress } from "./root-step-follow";
import {
  setUpdateLock,
  clearUpdateLock,
  isUpdateLocked,
  updateLockHeldByLiveProcess,
  readUpdateLockHolder,
  holderFromAnotherBoot,
  type UpdateLockHolder,
} from "./update-lock";
import {
  hasX64DesktopIntegration,
  hasX64Install,
  X64_DESKTOP_CORE_STEP_TIMEOUT_MS,
  X64_DESKTOP_GATEWAY_READY_WAIT_MS,
} from "./x64-integration";
import {
  UNIT_JOB_SETTLE_BUDGET_MS,
  describeUnitState,
  readUnitState,
  runUnitJob,
  unitIsStopped,
  unitJobWasCanceled,
  waitForUnitJob,
  type UnitJobOutcome,
} from "./gateway-unit-job";
import { probeMainChatSession, verifyGatewaySessions, withSimulatedSessionFault } from "./gateway-session-check";
import {
  describeStillStarting,
  formatWaited,
  readGatewayStartState,
  waitForGatewayStart,
  type GatewayStartVerdict,
} from "./gateway-start-wait";
import {
  OpenclawStateMaintenanceError,
  isOpenclawMaintenanceRefusal,
  withOpenclawMaintenanceRetry,
} from "./openclaw-maintenance";
import {
  GATEWAY_DRAIN_MAX_MS,
  activeAgentWork,
  describeAgentRuns,
  describeAgentWork,
  drainGatewayForStop,
  gatewayCall,
  resumeGatewayAdmission,
  updateBusyWaitMs,
  waitForAgentWork,
  type UpdateBusyWait,
} from "./update-busy";
import {
  X64_ROOT_STEPS_SKIPPED,
  classifyX64RootStepExit,
  classifyX64RootStepGap,
  rebuildAsOwner,
  restartUiProcess,
  x64SkippedStepsWarning,
} from "./x64-install-update";

/**
 * "An update was accepted and then lost its process" — written where the lock
 * is released, so the verdict outlives the process that reached it.
 *
 * The fault this records is a web server being replaced, so a verdict kept only
 * in memory is one the next replacement erases; the box has to remember. It is
 * cleared when a new run starts and when the owner dismisses the result.
 */
const UPDATE_INTERRUPTED_KEY = "update_interrupted_at";
/**
 * When this run dispatched its rebuild step — `{ boot, uptime }`: the boot's id
 * and the seconds since that boot — beside `update_needs_continuation`: what a
 * note from that step must match to count (rebuildKeptBuild, TASK-2517).
 */
const UPDATE_REBUILD_DISPATCHED_KEY = "update_rebuild_dispatched";
/**
 * The owner's "Update anyway" (`runtime.ignoreBusy`), beside
 * `update_needs_continuation`: the restart ends the process that held it, and
 * the continuation of the SAME run must not wait again. Written with every
 * flag write, so no later run inherits it; read and cleared with the flag.
 */
const UPDATE_IGNORE_BUSY_KEY = "update_ignore_busy";
/**
 * Beside the stamp: how the run was cut short and which step it was on, from
 * the lock holder's record (`{ cause, step? }`). Written before the stamp and
 * inert without it — the verdict's wording and the resume both need the stamp
 * — so a stale detail can never resume anything on its own.
 */
const UPDATE_INTERRUPTED_DETAIL_KEY = "update_interrupted_detail";

// The sentence an interrupted run is reported with, from the client-safe
// module: it is the IDENTITY of that verdict, and the route and the tests have
// to be able to name it without pulling this file's Node built-ins in with it.
export { INTERRUPTED_MESSAGE } from "./update-constants";
import {
  INTERRUPTED_MESSAGE_PREFIX,
  ASSISTANT_DOWN_STEP_IDS,
  interruptedMessage,
  interruptedStepError,
  type InterruptionCause,
  type InterruptionDetail,
  TRIAL_TARGET_UNSUPPORTED_CODE,
  TRIAL_TARGET_UNSUPPORTED_MESSAGE,
} from "./update-constants";
import { TRIAL_ENV_PATH } from "./trial";
import { collectBuildIdentity, resolveBuildDir, type DriftReport } from "./build-identity";
import {
  clearRollbackTarget,
  recordRollbackTarget,
  rollBackCheckoutAfterFailedUpdate,
  rollbackWarningMessage,
  type RollbackDeps,
} from "./update-checkout-rollback";
export { DRIFT_RESOLVED_CODE } from "./drift-codes";
import {
  driftFact,
  DRIFT_RESOLVED_CODE,
  isBuildAxisCode,
  isDriftCode,
  type DriftCode,
} from "./drift-codes";
import type { AuthProfileEntries } from "./subscription-surface";
import { OFFICIAL_CHANNEL_PLUGINS } from "./openclaw-channels";
import { openclawStateDir, readAgentSchemaVersions, readStateSchemaVersion, statePath } from "./openclaw-state-store";
import {
  assessHarnessDowngrade,
  compareHarnessVersions,
  HARNESS_DOWNGRADE_BACKUP_FAILED_CODE,
  HARNESS_DOWNGRADE_CODE,
  harnessDowngradeMessage,
  installerKeepsNewerOpenclaw,
  parseHermesPin,
  type DowngradeMoment,
  type HarnessDowngradeDetail,
  type HarnessDowngradeErrorCode,
  type SchemaOnDisk,
} from "./harness-downgrade";
import {
  backUpBeforeDowngrade,
  clearDowngradeAuthorization,
  downgradeAuthorizedFor,
  downgradeBackupDirFor,
  lowerConfigStamp,
  putBackClientCredentials,
  setAsideClientCredentials,
  writeDowngradeAuthorization,
} from "./harness-downgrade-backup";
import {
  describeOpenclawMigration,
  doctorFixBudgetMs,
  doctorRecordRefusal,
  doctorRunCompleted,
  migrationBudgetMs,
  openclawDatabaseBytes,
  readOpenclawMigrationStatus,
} from "./openclaw-migration-status";
import { installedOpenclawCoreVersion } from "./openclaw-core-generation";
import { dbMaintenanceRunning, markOpenclawDoctorDue, recordOpenclawDoctorComplete } from "./openclaw-db-maintenance";
import { isRepairRunning } from "./gateway-repair";
import { OS_UPDATE_BUSY, osUpdateRunning } from "./os-updates";
import { redactCredentialShapes } from "./incident-sanitize";
import {
  closeUpdateLog,
  finishUpdateUnitFollows,
  followUpdateUnit,
  logUpdateCommand,
  logUpdateStepEnd,
  logUpdateStepStart,
  openUpdateLog,
} from "./update-raw-log";
import {
  CHATGPT_AGENT_RUNTIME_ID,
  hasChatgptOauthProfile,
  isLegacyChatgptProvider,
  isLegacyCodexRef,
  profileProviderId,
} from "./chatgpt-subscription";

const PROJECT_DIR = process.env.CLAWBOX_ROOT || "/home/clawbox/clawbox";
const UPDATE_BRANCH_FILE = path.join(PROJECT_DIR, ".update-branch");
/**
 * The card for edits saved by the restart step's own save. Step 1's save
 * arrives as `local-edits-saved` through install.sh's CLAWBOX-WARN marker, and
 * `warnUpdate` keeps the first card per code — so a second save needs its own
 * code or the second place the owner's work went would never be named.
 */
const LOCAL_EDITS_SAVED_BEFORE_RESTART = "local-edits-saved:restart";
// Pinned OpenClaw version — single source of truth shared with install.sh
// so the in-UI "Latest" column reflects the ClawBox-approved release, not
// whatever npm last published. Bump the file in a PR → beta → main and the
// fleet follows. See install.sh::step_openclaw_install for the matching read.
const OPENCLAW_TARGET_FILE = path.join(PROJECT_DIR, "config", "openclaw-target.txt");
// Hardcoded fallback used only when the pin file is missing or unreadable.
// MUST stay in sync with install.sh::OPENCLAW_VERSION so the UI's "Latest"
// column reports the same version that `install.sh --step openclaw_install`
// would actually deploy. Without this both sides diverged: the UI returned
// null and reported "no update", while install.sh would still install
// 2026.5.3-1 — confusing.
//
// It is the THIRD copy of the pin (install.sh, install-x64.sh, here), and
// nothing in the code can derive it: it exists precisely for the moment the file
// the other two read cannot be read. So the guard is a test —
// `harness-pins.test.ts`, "pins the same core version everywhere it is written
// down" — which fails if any of the four drifts. What drift costs,
// measured on this value: with the pin file unreadable, install.sh falls back to
// 2026.9.3 while this fell back to 2026.8.1, so `readUpdateStatus` answered
// `{target: null, updateAvailable: false}` — "no OpenClaw update available" over a
// box that has one, the false-success shape — and `reinstallManagedPluginPayload`
// pinned the channel plugins to `@2026.8.1` on a 2026.9.3 core.
const OPENCLAW_VERSION_FALLBACK = "2026.12.22";

/**
 * The state-DB schema each pinned core supports, read from the published
 * package's own `package.json` (`openclaw.schemaVersions.state`) — not from
 * release notes, which do not carry the number. The `harness-contract` CI job
 * fails when the row for the pin disagrees with the package.
 *
 * It exists because OpenClaw NEVER downgrades a state schema. Once a core has
 * opened `~/.openclaw/state/openclaw.sqlite` it migrates the file forward and
 * every older core then refuses it outright ("uses newer schema version N;
 * this build supports M"). A pin that moves BACKWARDS past such a box, or an
 * update that installs a core older than the file on disk, leaves the device
 * with an assistant that cannot start — so the pin bump has to carry the
 * schema it implies, and the updater has to be able to compare the two before
 * it installs anything.
 *
 * Exact-match only, and deliberately so: a pin this table has never seen
 * answers `null` and the pre-flight below stands down rather than guessing a
 * number for it. Guessing in either direction is worse than not asking —
 * too low refuses a healthy box, too high lets the mid-run failure through
 * that this whole check exists to replace.
 */
const OPENCLAW_STATE_SCHEMA_BY_VERSION: Readonly<Record<string, number>> = {
  "2026.8.1": 15,
  "2026.9.3": 16,
  "2026.9.4": 17,
  "2026.10.2": 20,
  "2026.10.3": 20,
  "2026.10.6": 20,
  "2026.10.7": 20,
  "2026.10.9": 20,
  "2026.11.3": 22,
  "2026.11.5": 36,
  "2026.11.12": 40,
  "2026.12.2": 41,
  "2026.12.6": 42,
  "2026.12.22": 42,
};

/**
 * The AGENT-database schema each pinned core supports
 * (`openclaw.schemaVersions.agent`, from the same published package.json), for
 * the same reason as the state table above: an older core refuses an agent
 * database a newer one has migrated, and `doctor --fix` cannot repair a newer
 * schema. The two move separately — 2026.10.6 took the agent databases to 25
 * and left the state database on 20 — so a guard that read the state schema
 * alone let a box that had run 2026.10.6 switch to a branch pinning 2026.10.3,
 * whose repair step then refused every agent database and left the gateway
 * stopped. Exact-match only, and checked by the same `harness-contract` job.
 */
const OPENCLAW_AGENT_SCHEMA_BY_VERSION: Readonly<Record<string, number>> = {
  "2026.8.1": 19,
  "2026.9.3": 19,
  "2026.9.4": 19,
  "2026.10.2": 24,
  "2026.10.3": 24,
  "2026.10.6": 25,
  "2026.10.7": 25,
  "2026.10.9": 25,
  "2026.11.3": 27,
  "2026.11.5": 38,
  "2026.11.12": 42,
  "2026.12.2": 43,
  "2026.12.6": 45,
  "2026.12.22": 48,
};

/** The state schema `version` supports, or null when this pin is not in the table. */
export function openclawStateSchemaFor(version: string | null | undefined): number | null {
  if (!version) return null;
  return OPENCLAW_STATE_SCHEMA_BY_VERSION[version.trim()] ?? null;
}

/** The agent-database schema `version` supports, or null when this pin is not in the table. */
export function openclawAgentSchemaFor(version: string | null | undefined): number | null {
  if (!version) return null;
  return OPENCLAW_AGENT_SCHEMA_BY_VERSION[version.trim()] ?? null;
}

/**
 * The OpenClaw this device is meant to converge on — NOT npm's latest.
 *
 * The pin file is canonical; `OPENCLAW_PIN_VERSION` overrides it for QA exactly
 * as it does in install.sh and gateway-pre-start.sh; the compiled constant is
 * the last resort for the one moment the file cannot be read.
 */
async function readPinnedOpenclawVersion(): Promise<string> {
  const envPin = process.env.OPENCLAW_PIN_VERSION?.trim();
  if (envPin) return envPin;
  try {
    const raw = await readFile(OPENCLAW_TARGET_FILE, "utf-8");
    return raw.trim().split(/\s+/)[0] || OPENCLAW_VERSION_FALLBACK;
  } catch {
    return OPENCLAW_VERSION_FALLBACK;
  }
}

const execShell = promisify(execCb);
const execFile = promisify(execFileCb);

/**
 * Run git without a shell.
 *
 * `CLAWBOX_ROOT` is an environment-provided path and update branches come from
 * a persisted preference. Passing both as argv keeps shell metacharacters inert
 * (branch grammar is validated separately by isSafeBranch) and centralizes the
 * repository/safe-directory arguments every updater git call requires.
 */
function execGit(
  projectDir: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number; env?: NodeJS.ProcessEnv },
) {
  return execFile(
    "git",
    ["-c", `safe.directory=${projectDir}`, "-C", projectDir, ...args],
    options,
  );
}

/**
 * git's own switch for "never ask a human for a credential".
 *
 * Every ClawBox fetches this repository anonymously and has no credential to
 * offer. Without this, a git run that inherits a tty — a support engineer's
 * `install.sh` in a terminal, a root unit started from one — blocks on a
 * username prompt nobody is there to type, and the update hangs instead of
 * failing. With it the refusal is deterministic and immediate.
 */
const GIT_NO_PROMPT_ENV: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };

/**
 * Whether this check actually compared the device against the RELEASE remote.
 *
 * `reachable: false` is the fact /update/versions used to lose: the fetch was
 * swallowed, HEAD was compared against a STALE `origin/<branch>` and the box
 * told its owner "You're up to date" while it had not managed to ask.
 *
 * It is the payload's one "I could not look" channel, and every surface that
 * renders the verdict already reads it — the System Update screen and card, the
 * Settings sidebar subtitle, the setup wizard's auto-advance, /update/status's
 * synthesised "completed", and `device_status`'s `waiting`. So it covers every
 * way the check can fail to land, not only a refused network call: a remote
 * that was never the release remote (an `origin` pointing at a bundle on this
 * device) and a target the box could not resolve are the same unknown, and
 * rendering either as a green all-clear is the bug.
 */
export interface RemoteReachability {
  reachable: boolean;
  /**
   * GitHub answered a public repository's anonymous `git-upload-pack` with
   * 401. git words that as "could not read Username", which names credentials
   * a ClawBox never has — so it is classified here rather than shown raw.
   */
  refusedAnonymously?: boolean;
  /**
   * Present — and only ever `"device"` — when the failure is HERE rather than on
   * the network: an `origin` that is not the release remote, no update branch to
   * compare against, or a local git read that did not answer. "Couldn't reach
   * the update server" is the wrong sentence for those and sends the owner to
   * the router instead of to the setting, which is the same distinction
   * isMissingRef() draws for a deleted branch.
   *
   * ABSENT is the network case — a refusal, a timeout, no DNS — which is what
   * every reason meant before this field existed, so an older client reads
   * exactly as it did. There is deliberately no `"network"` value to test for:
   * nothing writes one, and a surface comparing against it would take the wrong
   * branch on every real network fault.
   */
  cause?: "device";
  /** One owner-facing sentence. Absent when the remote answered. */
  reason?: string;
}

const REMOTE_REACHABLE: RemoteReachability = { reachable: true };

/**
 * Measured on the dev network, 2026-09-02 (TASK-655): GitHub answers git's
 * protocol-v2 POST to `/git-upload-pack` with `HTTP 401` and a body reading
 * "Repository not found." — for a PUBLIC repository — once an address has used
 * up its anonymous allowance. On the day it was measured the GET to
 * `/info/refs` kept answering while the POST did not, which is why the fetch
 * failed and `ls-remote` did not. That was the state that afternoon, NOT a
 * property of the endpoint: the GET is refused too, which is why it is retried
 * and why getTargetVersion has a branch for it being unreachable.
 *
 * git reports it as `fatal: could not read Username for 'https://github.com'`.
 * That sentence points at credentials; the cause is an anonymous-access
 * refusal, and no ClawBox has a credential to add. Two people lost an
 * afternoon to that wording before it was measured.
 *
 * Narrow on purpose. `Authentication failed` and `terminal prompts disabled`
 * are the same 401 seen through another git version, but they ALSO fire on a
 * QA box pointed at a private fork — where "the repository is public and the
 * device needs no password" would be a false diagnosis. Only the measured
 * signature earns that sentence; see refusalReason().
 */
function isAnonymousFetchRefusal(text: string): boolean {
  return /could not read Username|could not read Password|Repository not found/i.test(text);
}

/** The same 401 in a spelling that does not prove the remote is public. */
function isCredentialRefusal(text: string): boolean {
  return isAnonymousFetchRefusal(text)
    || /Authentication failed|terminal prompts disabled/i.test(text);
}

/**
 * No DNS — this box is not on the network at all.
 *
 * Told apart from a refusal because the answers differ: a refusal is worth
 * asking again in a moment; "there is no network" is not, and retrying it only
 * spends the owner's time on a question already answered.
 */
function isOffline(text: string): boolean {
  return /Could not resolve host|Temporary failure in name resolution|Network is unreachable/i.test(text);
}

/**
 * The remote answered, and what it said is that this ref does not exist.
 *
 * A CONFIGURATION answer, not a network one: an operator who pinned Settings →
 * System Update → Advanced to a branch that has since been deleted has a pin
 * problem, and reporting it as "could not reach GitHub" sends them to the
 * router instead of to the setting.
 */
function isMissingRef(text: string): boolean {
  return /couldn't find remote ref|Remote branch .* not found/i.test(text);
}

/** A refusal, a timeout or a transient fault — all worth asking again. */
function isRetryableRemoteFailure(err: unknown, text: string): boolean {
  if (isOffline(text) || isMissingRef(text)) return false;
  if (isCredentialRefusal(text)) return true;
  // A git killed by execFile's own timeout has usually printed nothing, so
  // there is no text to classify — and a stalled connection is the case a
  // retry helps most. `killed`/`signal` is the only evidence there is.
  const e = err as { killed?: boolean; signal?: string } | undefined;
  if (e?.killed || e?.signal) return true;
  return /Connection (?:timed out|refused|reset)|early EOF|RPC failed|The requested URL returned error: 5\d\d|unable to access/i
    .test(text);
}

function errorText(err: unknown): string {
  const e = err as { stderr?: string; stdout?: string; message?: string } | undefined;
  return [e?.stderr, e?.stdout, e?.message].filter(Boolean).join("\n").trim();
}

/**
 * Attempts and backoff for a refused fetch.
 *
 * Measured (TASK-655, 19:27): with GitHub letting roughly one anonymous fetch
 * in three through, and one in-app update needing three separate fetches to
 * succeed in a row, an update had a few percent chance of completing. git has
 * no retry of its own — neither 2.34 (the boxes) nor 2.43 (the dev PC) carries
 * a `fetch.retry`/`http.retry` knob — so it lives here.
 *
 * TWO budgets, because the callers pay different prices for the wrong one. The
 * UPDATE path is a one-shot operation the owner is watching and losing it costs
 * a whole run, so it gets the full three attempts. The VERSION CHECK is polled
 * by four surfaces: a long retry there is dead time on every poll, and the
 * refusal it is answering is caused by too many anonymous requests from this
 * address — which a blanket 3x would feed. It asks twice, briefly, and only
 * with calls whose answer it reads: the tag `ls-remote` and the pinned
 * branch's fetch (getTargetVersion says why there is no third).
 */
const REMOTE_FETCH_ATTEMPTS = 3;
const REMOTE_CHECK_ATTEMPTS = 2;
/**
 * An override that is not a non-negative number of milliseconds is replaced
 * with the default, and said out loud.
 *
 * `Number("garbage")` is NaN, `Number(" ")` is 0, and a negative value stays
 * negative; `setTimeout` treats all three as 0, so the retries would still run
 * but back-to-back — removing the one thing the policy depends on, and sending
 * the anonymous requests in the burst that causes the refusal being retried.
 *
 * The upper bound is here for the opposite reason, and it is why this clamps a
 * RANGE where the shell knobs deliberately do not: `setTimeout` above
 * 2^31 - 1 ms does not wait longer, it fires on the next tick with a
 * `TimeoutOverflowWarning`. A huge value would therefore be INVERTED into no
 * delay at all rather than honoured, and `reachOrigin` multiplies by the
 * attempt number on top. Ten minutes is far past any sane version-check
 * backoff and leaves the product three orders of magnitude clear of the limit.
 */
const MAX_RETRY_DELAY_MS = 600_000;

function retryDelayMsFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  const parsed = trimmed === "" ? Number.NaN : Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_RETRY_DELAY_MS) {
    console.warn(`[Updater] ${name}="${raw}" is not a number of milliseconds `
      + `between 0 and ${MAX_RETRY_DELAY_MS}, using ${fallback}`);
    return fallback;
  }
  return parsed;
}

const REMOTE_RETRY_DELAY_MS = retryDelayMsFromEnv("UPDATER_REMOTE_RETRY_DELAY_MS", 4000);
const REMOTE_CHECK_RETRY_DELAY_MS = retryDelayMsFromEnv("UPDATER_REMOTE_CHECK_RETRY_DELAY_MS", 1200);

const ANONYMOUS_REFUSAL_REASON =
  "GitHub refused this ClawBox's anonymous request for the update repository. "
  + "The repository is public and the device needs no password — GitHub answers 401 to anonymous git "
  + "requests from an address that has made too many. Try again in a few minutes.";

/** One owner-facing sentence for a failed reach. */
function refusalReason(err: unknown, text: string): string {
  if (isAnonymousFetchRefusal(text)) return ANONYMOUS_REFUSAL_REASON;
  if (isCredentialRefusal(text)) {
    return "The update repository refused this device's request for credentials it does not have. "
      + "If this box is pointed at a private fork, it needs a remote it can read anonymously.";
  }
  if (isOffline(text)) {
    return "This ClawBox could not look up github.com — check the network connection and try again.";
  }
  if (isMissingRef(text)) {
    return "The update branch this ClawBox is pinned to no longer exists on GitHub. "
      + "Choose a different branch in Settings → Updates → Advanced options.";
  }
  const e = err as { killed?: boolean; signal?: string } | undefined;
  if (e?.killed || e?.signal) {
    return "The update repository did not answer in time — the connection may be slow or blocked. Try again.";
  }
  // Last resort. errorText() on a spawn failure is Node's own
  // `Command failed: git -c safe.directory=…`: an argv is not an explanation,
  // so only its last line goes out, and only when there is nothing better.
  return `Could not reach the update repository: ${text.split("\n").pop() || "unknown error"}`;
}

/**
 * Whether `origin` is an address a release could have been fetched FROM.
 *
 * The bundle deploy path repoints `origin` at a git bundle it copies onto the
 * device and restores the GitHub remote when it finishes — so a box whose
 * deploy has not finished has an `origin` that is a file on its own disk.
 * Every git call against it succeeds, and the bundle by construction contains
 * exactly the commit the box already has, so the version check found no delta
 * and the card rendered a green "You're up to date — Every component is on the
 * latest release" over a box a merge behind its pinned branch (measured
 * 2026-09-10). `reachable: true` was true of a FILE.
 *
 * Written so an unfamiliar transport reads as a NETWORK one: flagging a real
 * remote would be the false failure on the other side of the same card. Only
 * what is positively on this device — a path, a bundle, a `file://` URL — is
 * refused.
 */
function isReleaseRemoteUrl(url: string): boolean {
  const u = url.trim();
  const scheme = u.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//)?.[1]?.toLowerCase();
  if (scheme) return scheme !== "file";
  // git's other network spelling, which has no scheme: `user@host:path`, and
  // `host:path` — where the user comes from ~/.ssh/config, which a dev box is
  // entitled to be set up with. Without the `user@` the part before the colon
  // has to LOOK like a host (a dot, no slash) so a path does not pass as one.
  if (/^[^/\\:]+@[^/\\:]+:/.test(u)) return true;
  return /^[^/\\:.][^/\\:]*\.[^/\\:]*:/.test(u);
}

/**
 * Whether this device's `origin` is the update repository at all.
 *
 * Asks git for the one fact the check was missing, locally and without the
 * network: `git remote get-url origin`. An unreadable origin is NOT downgraded
 * here — a box with no usable `origin` fails the fetch too, and that verdict
 * already says so in git's own words. Only positive evidence (an origin that
 * reads back and is not a network address) contradicts a fetch that
 * "succeeded".
 *
 * `remote get-url` and not `ls-remote --get-url`, which also answers locally
 * and additionally expands `url.<base>.insteadOf`: for a remote that does not
 * exist, `ls-remote --get-url` prints the NAME back ("origin") rather than
 * failing, which would turn "this box has no origin" — the one case that must
 * fail open to the fetch's own verdict — into a refusal worded about a remote
 * called origin. Nothing on a ClawBox configures `insteadOf`; a person who
 * does has deliberately pointed their box at a mirror.
 *
 * Only the FIRST line is judged: `remote.origin.url` can be multi-valued
 * (`set-url --add`), and a second line must not ride in on the first one's
 * scheme.
 */
async function checkReleaseRemote(projectDir: string): Promise<RemoteReachability> {
  let url: string;
  try {
    const { stdout } = await execGit(projectDir, ["remote", "get-url", "origin"], { timeout: 10_000 });
    url = String(stdout ?? "").split("\n")[0].trim();
  } catch {
    return REMOTE_REACHABLE;
  }
  if (!url || isReleaseRemoteUrl(url)) return REMOTE_REACHABLE;
  return {
    reachable: false,
    cause: "device",
    reason: `This ClawBox's "origin" is not the update repository — it points at ${url}, which is not a `
      + "network address, so this check never reached GitHub and cannot say whether an update is waiting.",
  };
}

/**
 * The remote answered, and the box still has no commit to compare against.
 *
 * A verdict the check does not have, rather than a verdict of "no update":
 * `target: null` beside a reachable remote is what every surface renders as
 * "you have the latest".
 */
function unresolvedTargetReason(branch: string): RemoteReachability {
  return {
    reachable: false,
    cause: "device",
    reason: `This ClawBox could not work out which commit its update branch (${branch}) points at, `
      + "so it cannot say whether an update is waiting.",
  };
}

/**
 * There is a `.update-branch` and it cannot be used.
 *
 * An unreadable file (EACCES, EIO), or a pinned value `isSafeBranch` refuses.
 * Both used to answer "the remote is reachable" over a comparison that never
 * happened — and then the tag list, which between releases says "the latest
 * tag is the one I have", supplied the green all-clear to a box dozens of
 * commits behind its branch. Unlike a MISSING pin, which follows the branch the
 * updater would resolve (see `resolveEffectiveUpdateBranch`), a pin that is
 * there and says nothing usable is evidence of nothing: the check says it does
 * not know rather than guessing which branch the operator meant.
 */
function noUpdateBranchReason(): RemoteReachability {
  return {
    reachable: false,
    cause: "device",
    reason: "This ClawBox records no update branch it can use to compare itself against, so it cannot say "
      + "whether an update is waiting. Set the update branch in Settings → Updates → Advanced options.",
  };
}

/**
 * Run a git network command, retrying a refused or transient attempt.
 *
 * Returns how it went rather than throwing: every caller here wants to carry
 * on and SAY the remote could not be reached, which is the whole point — the
 * old `.catch(() => {})` is what turned a refusal into "up to date".
 */
async function reachOrigin(
  projectDir: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number; attempts?: number; retryDelayMs?: number; log?: boolean },
): Promise<RemoteReachability> {
  return (await readFromOrigin(projectDir, args, options)).remote;
}

/**
 * The same policy, for a call whose OUTPUT is the answer.
 *
 * `RemoteReachability` travels into the /update/versions payload, so git's
 * stdout is returned beside it rather than added to it.
 */
async function readFromOrigin(
  projectDir: string,
  args: string[],
  /** `log`: each attempt, its output and its exit into the update's raw log. */
  options: { timeout: number; maxBuffer?: number; attempts?: number; retryDelayMs?: number; log?: boolean },
): Promise<{
  remote: RemoteReachability;
  stdout: string;
  /** origin answered that the ref asked for does not exist (isMissingRef). */
  missingRef: boolean;
}> {
  const attempts = options.attempts ?? REMOTE_FETCH_ATTEMPTS;
  const retryDelayMs = options.retryDelayMs ?? REMOTE_RETRY_DELAY_MS;
  let lastText = "";
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const attemptGit = () => execGit(projectDir, args, {
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        env: { ...process.env, ...GIT_NO_PROMPT_ENV },
      });
      const { stdout } = options.log ? await logUpdateCommand(["git", ...args], attemptGit) : await attemptGit();
      return { remote: REMOTE_REACHABLE, stdout: String(stdout ?? ""), missingRef: false };
    } catch (err) {
      lastErr = err;
      lastText = errorText(err);
      if (attempt === attempts || !isRetryableRemoteFailure(err, lastText)) break;
      console.warn(
        `[Updater] git ${args[0]} attempt ${attempt}/${attempts} failed, retrying: `
        + lastText.split("\n").pop(),
      );
      await delay(retryDelayMs * attempt);
    }
  }
  return {
    remote: {
      reachable: false,
      refusedAnonymously: isAnonymousFetchRefusal(lastText),
      reason: refusalReason(lastErr, lastText),
    },
    stdout: "",
    missingRef: isMissingRef(lastText),
  };
}

const VALID_HOST = /^[A-Za-z0-9.\-:]+$/;
const PING_TARGETS = (process.env.PING_TARGETS || "8.8.8.8,1.1.1.1")
  .split(",")
  .map((t) => t.trim())
  .filter((t) => t && VALID_HOST.test(t));

interface UpdateStepDef {
  id: string;
  label: string;
  timeoutMs: number;
  command?: string;
  requiresRoot?: boolean;
  failFast?: boolean;
  customRun?: () => Promise<void>;
  /**
   * A budget overrun doesn't fail the update for this step — it's marked
   * completed and the run carries on. For steps whose content is non-fatal
   * by design (post_update: every fixup inside is `|| warn`), an overrun
   * painting "Update failed" on a successful update is misleading. The
   * quiesced runner still waits for the root unit to settle before advancing;
   * genuine unit failures still fail.
   */
  advisoryOnOverrun?: boolean;
  /**
   * Whether this step applies to the device it is about to run on. Absent
   * means "always applies".
   *
   * install.sh's step bodies already no-op per edition, but they cannot answer
   * this question: by the time bash runs, the UI line exists and the step's
   * timeout is already ticking. A predicate here lets the runner DROP the step
   * from the list entirely, so a Hermes owner is never shown OpenClaw work
   * being "completed" on a box that has no OpenClaw.
   */
  applies?: () => boolean;
  /**
   * A root step asked first, with the gateway left running, that either does
   * this step's work on its fast path or changes nothing (see
   * rootStepTookFastPath). Only the full update's `openclaw_install` has one:
   * the OpenClaw-only update is the owner's repair, and it always runs the
   * full step.
   */
  fastPathStep?: string;
  /**
   * On an x64 PC, skip this step outright when the installed core already
   * equals the pin (see openclawStepSkip). Only the full update's
   * `openclaw_install` has it. The OpenClaw-only update is the owner's repair
   * and always runs the step, and on the appliance `fastPathStep` stays the
   * rule because install.sh's gate asks more than the version.
   */
  skipWhenCoreAtPin?: boolean;
}

/** Thrown by execAsRoot when OUR wait budget expired but the unit runs on. */
class BudgetOverrunError extends Error {}

export type StepStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed";

export interface StepState {
  id: string;
  label: string;
  status: StepStatus;
  error?: string;
  /**
   * What the step is doing RIGHT NOW, in install.sh's own words.
   *
   * The labels above are deliberately coarse — "Applying system fixups" covers
   * nineteen sub-phases, among them a CUDA compile and several hundred-MB
   * downloads, and on a Jetson that one step runs for fifteen minutes behind
   * four unchanging words. This carries the installer's current headline
   * ("Building CTranslate2 with CUDA for sm_87", "Installing CUDA-enabled
   * PyTorch for Jetson (~300 MB)") so the screen can say which of them it is.
   *
   * OPTIONAL, and absent is the normal case: only root steps are watched, the
   * watcher is read-only, and a step that says nothing simply has no detail —
   * the UI then looks exactly as it did before. Cleared when the step ends, so
   * a finished step never keeps the last thing it happened to be doing.
   */
  detail?: string;
}

export type UpdatePhase =
  | "idle"
  | "running"
  | "completed"
  | "failed";

/**
 * A non-fatal problem the update noticed and worked around.
 *
 * Krasi's ruling on build drift is WARN + AUTO-REPIN, not block: a box whose
 * deployed build or checkout has wandered still updates, but it has to SAY so
 * — silently converging is how the drift went unnoticed for a fortnight. The
 * `code` is machine-readable so a caller can act on it; `message` is the line
 * shown in the update log, written server-side alongside the step labels.
 */
export interface UpdateWarning {
  code: string;
  message: string;
}

export interface UpdateState {
  phase: UpdatePhase;
  steps: StepState[];
  currentStepIndex: number;
  error?: string;
  /**
   * Warnings raised during this run, oldest first. Optional rather than
   * required so every existing construction of an UpdateState — and every
   * client reading one — keeps compiling and behaving exactly as before.
   */
  warnings?: UpdateWarning[];
  /**
   * What `error` is, for a refusal the screen says in the owner's language:
   * the run would install an older harness than the one that wrote the box's
   * data, or the backup the override takes first could not be taken. Absent
   * for every other failure, whose `error` is shown as it is.
   */
  errorCode?: HarnessDowngradeErrorCode | typeof TRIAL_TARGET_UNSUPPORTED_CODE;
  /** The harnesses and versions behind a `harness_downgrade` refusal. */
  downgrade?: HarnessDowngradeDetail;
  /**
   * Set while the runner holds a gateway stop back for active agent work
   * (`withGatewayStopHeldForAgentWork`), so /updating can say so and offer
   * "Update anyway". Absent the rest of the time.
   */
  busyWait?: UpdateBusyWait;
}

/** The card a run gets when it stopped the gateway with agent work still active. */
export const UPDATE_BUSY_WAIT_EXPIRED = "update_busy_wait_expired";

export { RESTART_STEP_ID } from "./update-constants";
import { RESTART_STEP_ID } from "./update-constants";
import {
  clawboxDisabledEntryId,
  clearPluginRepair,
  readPluginRepairs,
  recordPluginRepair,
} from "./plugin-repair";
// The id rule, from the PURE module rather than through `plugin-repair`: it is
// string work with no `fs` behind it, and taking it from the reader would tie a
// pure helper to that module's surface for no reason.
import { canonicalPluginId } from "./plugin-repair-id";
// The retry a core update owes the rows an older core left (TASK-1088), and
// the release it is bounded by.
import { retryPluginRepairsAfterCoreUpdate } from "./plugin-repair-after-update";
import { currentCoreRelease } from "./plugin-repair-run";
// The journal of THIS run of a root step, in one place: `systemctl show -p
// InvocationID` cannot answer it (systemd has collected the instance by the
// time anyone asks), and the same read is owed to the follow in
// root-step-follow.ts.
import {
  DISPATCH_VERDICT_LINE,
  readRootStepJournalTail,
  rootStepJournalArgs,
  rootStepUnit,
} from "./root-step-journal";

// Ceiling for the rebuild/restart hand-off: bun build alone runs minutes on a
// Jetson, plus the config/redeploy steps before it and the reboot after.
//
// 20 min, raised from 15 (TASK-670). `do_rebuild` may now run `next build` a
// SECOND time when the first died on a file that changed under its own file
// trace, and nothing extends this deadline once the wait has started: past it
// `waitForRebuildToTakeOver` throws AND clears `update_needs_continuation`, so
// a rebuild that actually worked would be reported red and post_update,
// hermes_edition and gateway_verify would never run. One extra build is 2-4
// min on a Jetson; this covers it with the same margin the original carried.
const REBUILD_TAKEOVER_TIMEOUT_MS = 1_200_000;

// The root unit that performs the rebuild + restart. Distinct from
// RESTART_STEP_ID ("restart"), which is the UI step's identity — querying
// `clawbox-root-update@restart.service` would hit a unit that doesn't exist
// (and `systemctl show -p Result` reports "success" for unloaded units, which
// would silently disable the failure detection below).
const REBUILD_ROOT_STEP = "rebuild_reboot";

/**
 * The rebuild's own verdict: install.sh `do_rebuild` prints exactly this, with
 * what failed and why, for every failure after it stops the dashboard — and
 * before it restores the previous build and runs its exit guard.
 */
const REBUILD_FAILED_LINE = /^Error: rebuild failed \(exit \d+\)/;

/** `systemctl show <unit> -p Result --value`, or null if unqueryable. */
async function getRootStepResult(stepId: string): Promise<string | null> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/systemctl",
      ["show", rootStepUnit(stepId), "-p", "Result", "--value"],
      { timeout: 10_000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** `systemctl show <unit> -p ActiveState --value`, or null if unqueryable. */
async function getRootStepActiveState(stepId: string): Promise<string | null> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/systemctl",
      ["show", rootStepUnit(stepId), "-p", "ActiveState", "--value"],
      { timeout: 10_000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * False only when systemd positively reports the unit as settled. An unanswered
 * query is not "stopped": never move the tree under a possible build.
 */
async function rootStepStillRunning(stepId: string): Promise<boolean> {
  const state = await getRootStepActiveState(stepId);
  return state === null || !/^(?:inactive|failed)$/.test(state);
}

function rootStepResultFailed(result: string | null): boolean {
  return result !== null && result !== "success";
}

/**
 * Read the BUILD_ID of the build the SERVER RUNS FROM.
 *
 * The service runs with cwd `.next/standalone`, so the assets it serves come
 * from `.next/standalone/.next` — and `.next` "can be a newer half-finished
 * build", as build-identity.ts's own comment puts it. Reading the wrong tree
 * would answer "the rebuild produced a new build" about a directory nobody
 * serves.
 *
 * The serving tree is chosen by the ENTRY POINT, not by `resolveBuildDir`.
 * That helper picks the standalone tree only when its BUILD_ID is present and
 * otherwise falls back to `.next` — which is precisely the state a failed
 * rebuild leaves: the standalone tree exists and its BUILD_ID does not. Falling
 * back there would read a `.next/BUILD_ID` nobody serves, `buildMissing` would
 * be false, and the continuation would mark the update complete over a box that
 * cannot boot. `standalone/server.js` is what production-server.js requires, so
 * its presence is what says which tree is the serving one.
 *
 * …and the entry is followed through `realpath` rather than assumed to sit at
 * `.next/standalone`. `postbuild` (package.json) SEARCHES for it — Next nests
 * the standalone tree whenever `outputFileTracingRoot` resolves above the
 * project — copies the assets and the identity stamp beside the real entry, and
 * symlinks `.next/standalone/server.js` at it. On such a box
 * `.next/standalone/.next/BUILD_ID` does not exist, so reading the literal path
 * would answer "" and turn every successful update into "the device restarted
 * with no build at all": a false failure over a rebuild that worked.
 */
async function readBuildId(): Promise<string> {
  try {
    const entry = path.join(PROJECT_DIR, ".next", "standalone", "server.js");
    const serving = existsSync(entry)
      ? path.join(path.dirname(await realpath(entry)), ".next")
      : await resolveBuildDir(PROJECT_DIR);
    return (await readFile(path.join(serving, "BUILD_ID"), "utf-8")).trim();
  } catch {
    return "";
  }
}

/**
 * Where install.sh's rebuild step notes that it KEPT the build it found,
 * because that build already was this checkout's (`record_rebuild_kept_build`,
 * TASK-2517): "<BUILD_ID> <boot id> <seconds since boot>", root's, on disk —
 * the reboot arm ends that step with a reboot, and this half then resumes in
 * the next boot.
 */
function rebuildKeptNote(): string {
  return process.env.CLAWBOX_REBUILD_KEPT_BUILD || "/var/lib/clawbox/rebuild-kept-build";
}

/** Where this boot's id is read. */
function bootIdFile(): string {
  return process.env.CLAWBOX_BOOT_ID_FILE || "/proc/sys/kernel/random/boot_id";
}

/**
 * This boot and the seconds since it began, or null where either cannot be
 * read: the clock the rebuild step's note is written on. Monotonic within the
 * boot, so a clock step during an update can neither fake nor hide an order.
 */
async function bootMoment(): Promise<{ boot: string; uptime: number } | null> {
  try {
    const boot = (await readFile(/* turbopackIgnore: true */ bootIdFile(), "utf-8")).trim();
    const uptime = Number((await readFile("/proc/uptime", "utf-8")).trim().split(/\s+/)[0]);
    if (!/^[0-9a-f-]{8,64}$/.test(boot) || !Number.isFinite(uptime) || uptime <= 0) return null;
    return { boot, uptime };
  } catch {
    return null;
  }
}

/**
 * Did THIS run's rebuild step keep the build that is serving, rather than fail
 * to produce one? The continuation demands a changed BUILD_ID as evidence of a
 * rebuild; a step that found the build already current (an update with nothing
 * new) leaves the same one, and says so in its note instead. Only positive
 * evidence counts: the note names exactly the serving build, and was written in
 * the boot this run dispatched the step in and after that moment. The note's
 * boot is compared with the DISPATCH's, never with the boot reading it, so a
 * kept build that ended in the reboot arm's reboot still counts, while a note an
 * older run left can never stand for this one (install.sh also clears it at the
 * top of every rebuild step). Anything unreadable is a no.
 */
async function rebuildKeptBuild(buildId: string, dispatched: unknown): Promise<boolean> {
  if (!buildId || !dispatched || typeof dispatched !== "object") return false;
  const { boot, uptime } = dispatched as { boot?: unknown; uptime?: unknown };
  if (typeof boot !== "string" || !boot || typeof uptime !== "number" || !Number.isFinite(uptime) || uptime <= 0) {
    return false;
  }
  let note: string;
  try {
    note = (await readFile(/* turbopackIgnore: true */ rebuildKeptNote(), "utf-8")).trim();
  } catch {
    return false;
  }
  const match = /^([A-Za-z0-9_-]+) ([0-9a-f-]+) ([0-9]+(?:\.[0-9]+)?)$/.exec(note);
  return !!match && match[1] === buildId && match[2] === boot && Number(match[3]) >= uptime;
}

/**
 * The wall-clock moment this run dispatched its rebuild step, from its record,
 * or null for a record that does not carry one (an older updater's).
 */
function rebuildDispatchedWallClock(dispatched: unknown): number | null {
  const at = dispatched && typeof dispatched === "object" ? (dispatched as { at?: unknown }).at : undefined;
  return typeof at === "number" && Number.isFinite(at) && at > 0 ? at : null;
}

/**
 * Wait for the rebuild_reboot root unit to take this process down (it
 * restarts clawbox-setup / reboots the box on success). The old
 * implementation was a blind 30s sleep that resolved SUCCESS — so a rebuild
 * that failed (or merely outlived the sleep) let the update march on to
 * "Update complete" while the box kept serving the old build, with the
 * promised restart never coming. Watch the unit instead: a failure surfaces
 * as a failed step with the real error, and only systemd killing us counts
 * as success — this function never returns normally.
 */
async function waitForRebuildToTakeOver(dispatchedAt: number): Promise<never> {
  const deadline = monotonicNow() + REBUILD_TAKEOVER_TIMEOUT_MS;
  let message = "Rebuild did not restart ClawBox within the expected window";
  while (monotonicNow() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    if (rootStepResultFailed(await getRootStepResult(REBUILD_ROOT_STEP))) {
      const lastLog = await readRootStepFailure(REBUILD_ROOT_STEP, dispatchedAt);
      message = lastLog
        ? `Rebuild failed: ${lastLog}`
        : "Rebuild failed — see clawbox-root-update@rebuild_reboot logs";
      break;
    }
  }
  // Either way the restart isn't coming — clear the flag so the next server
  // start doesn't "continue" a rebuild that never happened.
  await setMany({ update_needs_continuation: undefined, [UPDATE_REBUILD_DISPATCHED_KEY]: undefined, [UPDATE_IGNORE_BUSY_KEY]: undefined });
  throw new Error(message);
}

/**
 * systemd's own lifecycle notes, which `journalctl -u` interleaves with the
 * step's output. Everything a unit says about itself carries the unit name and
 * a colon ("…service: Main process exited…", "…service: Failed with result…",
 * "…service: Consumed 8.523s CPU time."); the start/stop announcements name
 * the unit's DESCRIPTION instead, so they are matched by their opening verb.
 */
const SYSTEMD_LIFECYCLE_LINE =
  /^(?:Starting|Started|Stopping|Stopped|Reloading|Reloaded|Failed to start|Scheduled restart job|Triggering OnFailure|Deactivated successfully)\b/;

/**
 * sudo/su/PAM bookkeeping. install.sh runs most of the rebuild through
 * `as_clawbox_login`, and every one of those logs a session-open and a
 * session-close into the same unit's journal — so even after systemd's own
 * lines are gone, the last line is often "session closed for user clawbox".
 */
const SESSION_BOOKKEEPING_LINE =
  /^(?:pam_\w+\(|\(to \S+\) \S+ on |\S+ : (?:TTY|PWD|USER)=)/;

/**
 * install.sh's markers for the web server (a warning, where the local edits
 * were saved): never the reason a step failed. With only the clawbox-uid lines
 * of a unit readable, the saved-edits marker was the owner's "error" while git
 * fetch's root-written `fatal:` line was out of sight (TASK-3179).
 */
const STEP_MARKER_LINE = /^CLAWBOX-(?:WARN\b|LOCAL-EDITS:)/;

/**
 * The line that says WHY a root step failed.
 *
 * The LAST line never is: systemd's accounting epilogue always follows the
 * exit. On 2026-09-05 the restart step recorded
 * "clawbox-root-update@rebuild_reboot.service: Consumed 8.523s CPU time." as
 * the failure while `Error: rebuild failed (exit 137)` — the OOM-killed build —
 * sat four lines above it, and that is the sentence the System Update page
 * showed the owner. install.sh says every fatal thing as `echo "Error: …" >&2`,
 * so the newest of those wins; failing that, the last line the STEP itself
 * wrote, once systemd's and sudo's lines are out of the way.
 *
 * `own` is the step's own verdict line, for a caller that knows its shape: it
 * outranks a later error line, which is then something the step did AFTER it
 * failed (its exit guard's git, say), not the reason.
 */
function getStepFailureLine(logText: string, unit: string, own?: RegExp): string | null {
  const lines = logText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !line.startsWith(`${unit}:`)
      && !SYSTEMD_LIFECYCLE_LINE.test(line)
      && !SESSION_BOOKKEEPING_LINE.test(line)
      && !STEP_MARKER_LINE.test(line)
      && !DISPATCH_VERDICT_LINE.test(line));
  const verdict = own ? lines.findLast((line) => own.test(line)) : undefined;
  if (verdict) return verdict;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^(?:error|fatal)\b/i.test(lines[i])) return lines[i];
  }
  // Nothing in the step SAID why. Before falling back to whatever the step
  // happened to print last, ask systemd how the process ended: a shell the OOM
  // killer took never reaches its own `Error:` branch, so on the box that
  // matters most there is no sentence to find. Without this, the banner became
  // an unrelated progress line — "Rebuild failed: Swapfile already active: 4G"
  // is what an owner was shown for an update killed for memory (TASK-1022).
  const killed = getKillNote(logText);
  if (killed) return killed;
  if (lines.length === 0) return null;
  return lines[lines.length - 1];
}

/**
 * systemd's epitaph for the step, which the filter above deliberately drops
 * from the owner-facing line because it carries the unit name. It is the one
 * record of a process that was KILLED rather than one that reported a failure:
 * `…: Main process exited, code=killed, status=9/KILL` when the shell itself
 * was signalled, and `code=exited, status=137/n/a` when it was a child the
 * shell then reported as 128+9.
 */
const MAIN_PROCESS_EXIT_LINE = /Main process exited, code=(\w+), status=(\d+)/;

/**
 * systemd's verdict when the cgroup's own OOM event fired — the ONLY thing in
 * a unit's journal that PROVES memory. `status=9/KILL` is equally the shape of
 * a stop timeout, `systemctl kill`, a watchdog and an operator, and telling an
 * owner their device ran out of memory over any of those sends them after a
 * problem they do not have. An OOM is the likeliest end for the rebuild step
 * on this hardware; likeliest is not the same as known.
 */
const OOM_RESULT_LINE = /Failed with result 'oom-kill'/;

/**
 * Deliberately says "the step", not "the build": this is the failure line for
 * EVERY root step — apt_update and the rest — and only one of them is a build.
 */
function getKillNote(logText: string): string | null {
  const match = logText.match(MAIN_PROCESS_EXIT_LINE);
  if (!match) return null;
  const status = Number(match[2]);
  if (!Number.isFinite(status)) return null;
  const signal = match[1] === "killed"
    ? status
    : status > 128 && status < 160 ? status - 128 : null;
  if (signal === null) return null;
  if (signal !== 9) {
    return `Error: the step was killed by signal ${signal} (exit ${128 + signal})`;
  }
  return OOM_RESULT_LINE.test(logText)
    ? "Error: the step was killed by the kernel's OOM killer (exit 137) — the device ran out of memory. Free memory and Retry."
    : "Error: the step was killed (SIGKILL, exit 137) without reporting a reason — the journal shows no OOM kill, so a stop or a timeout looks the same.";
}

/**
 * The marker install.sh writes for a fixup that failed WITHOUT failing its step.
 *
 * `step_post_update` runs nineteen fixups, every one of them non-fatal by
 * design — refusing to finish an update because a VNC unit refresh failed would
 * be the worse outcome — and each said so with `|| echo "  Warning: …"`, which
 * reaches the journal and nothing else. The step exits 0, so the run reported
 * "Applying system fixups" completed and the owner was told an update had
 * worked in full when part of it had not. install.sh now re-states those
 * failures on `CLAWBOX-WARN[<code>]:` lines, and the two `openclaw doctor --fix`
 * refusals in `step_openclaw_install` carry the same marker.
 *
 * The CODE is part of the marker rather than derived from the prose, so a
 * condition install.sh reports and a condition this file reports for itself
 * collapse to one card: `warnUpdate` de-duplicates by code, and the doctor
 * refusal is raised on both paths (`runOpenclawDoctorFix` during
 * `gateway_verify`, and install.sh's own call inside `step_openclaw_install`).
 *
 * NOT a channel invented beside an existing one. install.sh's
 * `record_provision_failure` is the non-fatal-failure channel it already has —
 * and it is fatal by construction: it makes the dispatched step's exit code
 * non-zero, which paints a whole good update red over a VNC refresh. Its own
 * comment asks for exactly this ("there is no quieter surface for it today.
 * Whoever adds one should start here", install.sh:1699-1705); this is that
 * surface, and that block now points at it.
 *
 * `CLAWBOX-WARN[code]: message`, or `CLAWBOX-WARN: message` with no code.
 */
const STEP_WARNING_LINE = /^CLAWBOX-WARN(?:\[([a-z0-9._:-]{1,60})\])?:\s*(.+)$/i;

/** How much of a marker line reaches the owner's card. */
const STEP_WARNING_MAX_CHARS = 300;

/**
 * The ceiling for a read of a root step's WHOLE run, which fails outright when
 * the run outgrows it. Node's 1 MiB default is within reach of the longest
 * steps (an `openclaw_install` with doctor's transcript wrote 126 KB in
 * `-o cat` form; `rebuild_reboot` and `post_update` were not measured). A
 * chosen margin, not a measured need.
 */
const ROOT_STEP_JOURNAL_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Raise every marker THIS dispatch of a root step left in its journal.
 *
 * Read after the step settles, whatever its outcome: a step that failed reports
 * through its own error, and one that succeeded — or overran its advisory
 * budget — over a fixup that did not is the case nothing else could see.
 * Bounded like `readRootStepFailure` — to this run, and to a line and time
 * ceiling — and never fatal: a journal that cannot be read must not fail an
 * update that worked.
 *
 * `sinceMs` is when the runner dispatched this step, and it is what keeps a
 * previous update's markers out of this run's cards — see root-step-journal.ts
 * for why it, and not systemd's invocation id, is the bound.
 */
async function collectRootStepWarnings(stepId: string, sinceMs: number): Promise<void> {
  let stdout = "";
  try {
    // The WHOLE run: a marker can be its first line or its last, and any `-n`
    // drops one end (root-step-journal.ts). Not `--grep` either, which exits 1
    // on the clean run that has no marker.
    ({ stdout } = await execFile(
      "/usr/bin/journalctl",
      rootStepJournalArgs(stepId, { sinceMs }),
      { timeout: 10_000, maxBuffer: ROOT_STEP_JOURNAL_MAX_BUFFER },
    ));
  } catch (err) {
    console.warn(
      `[Updater] ${stepId}: its journal could not be read for skipped fixups (${err instanceof Error ? err.message : String(err)})`,
    );
    return;
  }
  const seen = new Set<string>();
  for (const raw of String(stdout ?? "").split(/\r?\n/)) {
    // ANCHORED. `step_openclaw_install` prints doctor's whole transcript
    // verbatim, and other steps print git/npm output: a line that merely
    // QUOTES the marker is not this box raising a warning.
    const match = STEP_WARNING_LINE.exec(raw.trim());
    if (!match) continue;
    const code = match[1] ? match[1].toLowerCase() : `step-warning:${stepId}`;
    const message = match[2].trim().slice(0, STEP_WARNING_MAX_CHARS);
    if (!message || seen.has(code)) continue;
    seen.add(code);
    warnUpdate(code, message);
  }
  // PERSISTED, like the drift warnings beside them: the premise of this whole
  // branch is that the web server is replaced mid-run, and the second half
  // restores its warnings from disk.
  if (seen.size > 0) await persistWarnings();
}

/**
 * The line that says why THIS run of a root step failed.
 *
 * Bounded by `sinceMs` for the same reason the warning read above is: the
 * journal is persistent and a failed unit's tail runs back through the
 * owner's previous attempt. A second run killed by its timeout before
 * install.sh printed an error of its own would otherwise be reported with the
 * FIRST attempt's `Error:` line — `getStepFailureLine` takes the newest error
 * line in what it is given, and unbounded that is not necessarily this run's.
 *
 * The post-restart continuation runs in a process that did not dispatch the
 * rebuild, so it takes the moment from the rebuild's dispatch record.
 * `sinceMs: null` is a record that carries none (an older updater wrote it): it
 * reads the unit's history as it always has, where only the `failed` gate keeps
 * it to the latest run.
 *
 * `lines` is how much of THIS run's tail is searched, and `own` the step's own
 * verdict line (getStepFailureLine). The unbounded read keeps its 40 lines and
 * no `own`: a wider window, or a preferred line, reaches into earlier runs.
 */
async function readRootStepFailure(
  stepId: string,
  sinceMs: number | null,
  { lines = 40, own }: { lines?: number; own?: RegExp } = {},
): Promise<string | null> {
  const unit = rootStepUnit(stepId);
  try {
    // Without `--since`, `-n 40` IS the unit's last 40 entries on every
    // journalctl; with it, only the tail reader is (root-step-journal.ts).
    if (sinceMs === null) {
      const { stdout } = await execFile("/usr/bin/journalctl", ["-u", unit, "-n", "40", "--no-pager", "-o", "cat"], { timeout: 10_000 });
      return getStepFailureLine(stdout, unit);
    }
    return getStepFailureLine(await readRootStepJournalTail(stepId, { sinceMs, lines, timeoutMs: 10_000 }), unit, own);
  } catch {
    return null;
  }
}

/**
 * Start a root systemd service in fire-and-forget mode.
 * Used for steps that will kill the current process (rebuild, reboot).
 */
async function startRootServiceFireAndForget(stepId: string): Promise<void> {
  // Followed into the raw log until this process is replaced; the next one
  // reads the unit on from where this one stopped (update-raw-log.ts).
  const follow = followUpdateUnit(stepId);
  try {
    await startRootStep(stepId, { noBlock: true, timeoutMs: 10_000 });
  } catch (err) {
    await follow.finish();
    throw err;
  }
}

/**
 * Determine which branch to update to, in priority order:
 * 1. `.update-branch` file in project root (survives factory reset + git reset)
 * 2. Current branch if it tracks a remote (or if origin carries it)
 * 3. DETACHED HEAD: the branch the device can be shown to have come from
 * 4. "main", only where main is not a guess about somebody else's device
 *
 * Rule 1 survives a factory reset because the reset route wipes `data/`,
 * `~/.openclaw`, `~/.clawkeep` and a list of home dotfiles — never the project
 * root itself — and survives `git reset --hard` because the file is gitignored.
 * Both are pinned by src/tests/unit/install-update-branch-pin.test.ts.
 *
 * The pin is written by install.sh (persist_update_branch_pin) and by the
 * operator through /setup-api/system/update-branch. install.sh writes it for an
 * explicit CLAWBOX_BRANCH, and — when the device carries no pin at all — adopts
 * the branch the checkout is already sitting on, because rule 2 is weak: a
 * branch's upstream *link* does not survive a re-clone even though the branch
 * does, and an unpinned device then falls silently through to `main`.
 *
 * Rules 2 and 4 are why a rejected pin is worse than no pin: an unreadable or
 * malformed value does not fail the update, it quietly becomes `main`. The
 * validator is therefore shared with the Settings route and mirrored by
 * install.sh's `is_safe_git_ref` — see src/lib/update-branch.ts.
 *
 * RULE 3 exists because `main` is the fleet release channel, so resolving to it
 * without evidence is not an update — it is a channel change, and the auto-repin
 * then makes it permanent. `git symbolic-ref HEAD` FAILS on a detached HEAD,
 * which is what a support engineer leaves behind after `git checkout <sha>`, and
 * that failure used to land straight on the `main` default: one debugging
 * checkout silently retargeted (and, since PR #463, permanently repinned) a beta
 * device onto main (hwtest-round1, 2026-08-24). A detached device is now
 * resolved from what it can prove about itself, and refuses the update if it can
 * prove nothing — a refusal an operator can fix in one click is better than a
 * silent move nobody sees.
 */
export type BranchSource =
  /** `.update-branch` — the operator's/installer's explicit record. */
  | "pin-file"
  /** `git symbolic-ref HEAD` — the branch the checkout is on. */
  | "checkout-branch"
  /** Detached HEAD, resolved from the build stamp / refs that contain HEAD. */
  | "detached-recovered"
  /** Nothing said otherwise: `main`. Never auto-pinned. */
  | "default"
  /**
   * A ClawBox Workstation's own channel (src/lib/update-channel.ts): the
   * `workstation` branch, ahead of every rule above. Never pinned — it follows
   * from the hardware (or CLAWBOX_UPDATE_CHANNEL), not from a record.
   */
  | "workstation-channel";

export interface ResolvedBranch {
  /** Local branch to checkout */
  local: string;
  /** Full upstream ref to reset to (e.g. "origin/feature/foo") */
  upstream: string;
  /** How the answer was reached. Only evidence-backed sources may be pinned. */
  source: BranchSource;
}

/**
 * Thrown when the device cannot say which branch it belongs to and the only
 * remaining answer would be a guess. Fails the update step with a message the
 * owner can act on, instead of moving the device to another channel.
 */
export class UnresolvableUpdateBranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnresolvableUpdateBranchError";
  }
}

/**
 * git output, or null when the command failed OR answered nothing. Every caller
 * here wants a ref name, so an empty answer is as useless as a failure.
 *
 * execFile with an argument array, never a shell string — `projectDir` and the
 * branch names below are interpolated into git refs.
 */
async function gitRef(projectDir: string, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execGit(
      projectDir,
      args,
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function originHasBranch(projectDir: string, branch: string): Promise<boolean> {
  return !!(await gitRef(projectDir, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`));
}

/** The branch the DEPLOYED build was compiled from, per its own stamp. */
async function stampedBuildBranch(projectDir: string): Promise<string | null> {
  for (const dir of [path.join(projectDir, ".next", "standalone", ".next"), path.join(projectDir, ".next")]) {
    try {
      const raw: unknown = JSON.parse(await readFile(path.join(dir, "build-info.json"), "utf-8"));
      const branch = (raw as { branch?: unknown })?.branch;
      if (typeof branch === "string" && branch.trim() && branch.trim() !== "HEAD") return branch.trim();
    } catch {
      // No stamp in this tree — try the next one.
    }
  }
  return null;
}

/**
 * Which branch does a detached checkout belong to? Three independent kinds of
 * evidence, best first:
 *
 *   1. the build stamp — what the running build was compiled from. Written at
 *      build time on this device, so it survives the checkout that detached
 *      HEAD and describes what the box has actually been serving;
 *   2. local branches that CONTAIN HEAD — git's own record that this commit is
 *      on that branch;
 *   3. `git name-rev` against origin's refs — the same question asked of the
 *      remote-tracking refs, which is all a re-clone leaves.
 *
 * `main` is accepted only when it appears as evidence, never as a fallback, and
 * is ordered last so a box that carries any other candidate keeps its channel.
 * A candidate is only used when origin actually carries the branch: resolving
 * to a branch that has no upstream would fail the update at
 * `reset --hard origin/<branch>` instead of at this readable message.
 */
async function recoverDetachedBranch(projectDir: string): Promise<string | null> {
  const candidates: string[] = [];

  const stamped = await stampedBuildBranch(projectDir);
  if (stamped) candidates.push(stamped);

  const contains = await gitRef(
    projectDir, "for-each-ref", "--format=%(refname:short)", "--contains", "HEAD", "refs/heads",
  );
  if (contains) candidates.push(...contains.split("\n").map((l) => l.trim()).filter(Boolean));

  const named = await gitRef(projectDir, "name-rev", "--name-only", "--refs=refs/remotes/origin/*", "HEAD");
  if (named && named !== "undefined") {
    const cleaned = named.replace(/^remotes\//, "").replace(/^origin\//, "").replace(/[~^].*$/, "").trim();
    if (cleaned) candidates.push(cleaned);
  }

  const ordered = [
    ...candidates.filter((c) => c !== "main"),
    ...candidates.filter((c) => c === "main"),
  ];

  for (const candidate of ordered) {
    if (!isSafeBranch(candidate) || candidate === "HEAD") continue;
    if (await originHasBranch(projectDir, candidate)) return candidate;
  }
  return null;
}

/**
 * The update channel this checkout follows (src/lib/update-channel.ts).
 * Throws UpdateChannelError when it cannot be decided without guessing.
 */
function currentUpdateChannel(projectDir: string): UpdateChannel {
  return resolveUpdateChannel(probeUpdateHost(projectDir));
}

export async function resolveUpdateBranch(projectDir: string = PROJECT_DIR): Promise<ResolvedBranch> {
  const main: ResolvedBranch = { local: "main", upstream: "origin/main", source: "default" };

  // 0. A ClawBox Workstation follows its own channel, ahead of the pin: the
  // pin on a Workstation is the branch install-x64.sh installed from, and
  // following it is exactly the "Workstation on beta" this channel replaces.
  // Every other box answers `branch` and goes on below, unchanged. A channel
  // that cannot be decided throws (UpdateChannelError), like rule 3 refuses a
  // guess: the update fails with the reason instead of moving the box.
  const channel = currentUpdateChannel(projectDir);
  if (channel.kind === "workstation") {
    return { local: channel.ref, upstream: `origin/${channel.ref}`, source: "workstation-channel" };
  }

  // 1. Check .update-branch file
  try {
    const pinned = (await readFile(path.join(projectDir, ".update-branch"), "utf-8")).trim();
    if (pinned && isSafeBranch(pinned)) {
      return { local: pinned, upstream: `origin/${pinned}`, source: "pin-file" };
    }
  } catch { /* file doesn't exist */ }

  const current = await gitRef(projectDir, "symbolic-ref", "--short", "HEAD");

  // 2. On a branch: its configured upstream, else origin's copy of it.
  if (current) {
    // Sitting on main IS evidence — it just happens to agree with the default.
    // Distinguished from it so the fleet's main devices do not each report a
    // "could not tell which branch this is" warning every update.
    if (current === "main") return { ...main, source: "checkout-branch" };
    if (!isSafeBranch(current)) return main;

    const upstream = await gitRef(projectDir, "rev-parse", "--abbrev-ref", `${current}@{u}`);
    if (upstream && isSafeBranch(upstream)) {
      return { local: current, upstream, source: "checkout-branch" };
    }
    // The upstream LINK does not survive a re-clone even though the branch
    // does. origin/<current> existing is the same evidence by another route,
    // and using it keeps a re-cloned beta box on beta instead of main.
    if (await originHasBranch(projectDir, current)) {
      return { local: current, upstream: `origin/${current}`, source: "checkout-branch" };
    }
    // A branch origin does not carry: updating to it would fail at the reset.
    return main;
  }

  // Not a git checkout at all (a fresh install about to clone) — main is the
  // repository's default branch, not a guess about a device.
  if (!(await gitRef(projectDir, "rev-parse", "--git-dir"))) return main;

  // 3. Detached HEAD — resolve from evidence, or refuse.
  const recovered = await recoverDetachedBranch(projectDir);
  if (recovered) {
    return { local: recovered, upstream: `origin/${recovered}`, source: "detached-recovered" };
  }

  throw new UnresolvableUpdateBranchError(
    "This device is not on a branch (detached HEAD), carries no update pin, and nothing on it "
    + "records which branch it was built from. Refusing to update, because the only remaining "
    + "answer is \"main\" — the fleet release channel — and moving this device there would be a "
    + "channel change, not an update. Set the update branch in Settings → Updates → Advanced options "
    + "(or check out the branch this device belongs to) and run the update again.",
  );
}

/** The branch this box follows for updates, and how that was decided. */
export interface EffectiveUpdateBranch {
  /** Branch on `origin` that the version check compares HEAD against. */
  branch: string;
  /**
   * `unresolved` is the one answer an update does not share: a detached HEAD
   * with no pin and no evidence, which `resolveUpdateBranch()` refuses. The
   * check still looks at `main`; the update asks for a branch first.
   */
  source: BranchSource | "unresolved";
}

/**
 * Which branch this box follows, for the two places that only LOOK: the
 * version check and System Update → Advanced options.
 *
 * The same rules as `resolveUpdateBranch()`, so the check compares against the
 * branch an update would actually move to — with one difference. Where that
 * function refuses (a detached HEAD with nothing on it naming a branch), this
 * answers `main`, the release channel, marked `unresolved`. Refusing there is
 * right for an UPDATE, which would otherwise change the device's channel on a
 * guess; for a look it only made releases invisible. A box with no recorded
 * branch could not say whether v4.1.0 was waiting, and its owner could not see
 * which branch to enter.
 *
 * Nothing is written: `main` is never auto-pinned (see `repinUpdateBranch`).
 */
export async function resolveEffectiveUpdateBranch(
  projectDir: string = PROJECT_DIR,
): Promise<EffectiveUpdateBranch> {
  try {
    const resolved = await resolveUpdateBranch(projectDir);
    // The version check fetches `origin <branch>` and compares against
    // `origin/<branch>`, so name the branch on origin, not the local one — a
    // local branch may track an origin branch of another name.
    const branch = resolved.upstream.startsWith("origin/")
      ? resolved.upstream.slice("origin/".length)
      : resolved.local;
    // It is interpolated into git argv below; `origin/-x` passes the check the
    // full upstream got, and `-x` would be read as an option.
    if (!isSafeBranch(branch)) return { branch: "main", source: "default" };
    return { branch, source: resolved.source };
  } catch (err) {
    if (err instanceof UnresolvableUpdateBranchError) return { branch: "main", source: "unresolved" };
    throw err;
  }
}

/**
 * Record a warning on the running update: journal + update log.
 *
 * De-duplicated by code, because the same condition can be observed twice in
 * one run (before the rebuild and again by the post-update verification) and a
 * doubled line reads like two separate problems.
 */
/**
 * After the gateway answers: is it a working assistant, or one whose agents'
 * databases the migration did not reach? The pre-start that just ran wrote what
 * it found (src/lib/openclaw-migration-status.ts). Said as a warning on the
 * update's own result — the update did what it could, and a green "Completed"
 * over agents that refuse every turn is the silent ready this replaces.
 */
async function warnIfOpenclawDatabasesDegraded(): Promise<void> {
  const status = await readOpenclawMigrationStatus().catch(() => null);
  if (status) warnUpdate("openclaw-migration-degraded", describeOpenclawMigration(status));
}

function warnUpdate(code: string, message: string): void {
  console.warn(`[Updater] WARNING: ${message}`);
  if (!runtime.state.warnings) runtime.state.warnings = [];
  if (runtime.state.warnings.some((w) => w.code === code)) return;
  runtime.state.warnings.push({ code, message });
}

/**
 * Persist this run's warnings across the reboot the rebuild step performs.
 *
 * Drift is detected BEFORE the rebuild and the device restarts moments later,
 * so without this the one line the owner most needs to see is the one line the
 * reboot eats.
 */
const CHECKOUT_ROLLED_BACK = "checkout-rolled-back";

/** The updater's real git + store, for update-checkout-rollback (TASK-1423). */
function rollbackDeps(): RollbackDeps {
  return {
    readState: async () => {
      const identity = await collectBuildIdentity(PROJECT_DIR);
      return {
        buildCommit: identity.build?.commit ?? null,
        head: identity.checkout.commit,
        branch: identity.checkout.branch,
      };
    },
    git: async (args) => {
      await execGit(PROJECT_DIR, args, { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
    },
    get,
    set,
  };
}

/** Never throws: a box that cannot record the target still updates. */
async function recordCheckoutRollbackTarget(): Promise<void> {
  try {
    await recordRollbackTarget(rollbackDeps());
  } catch (err) {
    console.warn("[Updater] Could not record the checkout rollback target:", err instanceof Error ? err.message : err);
  }
}

/**
 * A failed run leaves the checkout where step 1 moved it while the box keeps
 * serving the previous build. Put the checkout back so the two agree. Never throws.
 */
async function rollBackCheckoutIfStranded(): Promise<void> {
  try {
    // A rebuild that outlived the updater's wait may still be building from
    // this tree; moving it underneath would break that build. Leave the
    // target for the run that follows.
    if (await rootStepStillRunning(REBUILD_ROOT_STEP)) {
      console.warn("[Updater] Rebuild still running — not moving the checkout");
      return;
    }
    const outcome = await rollBackCheckoutAfterFailedUpdate(rollbackDeps());
    if (outcome.rolledBack) {
      console.log(`[Updater] Checkout rolled back to ${outcome.target.commit.slice(0, 7)} to match the served build`);
    } else if (outcome.reason === "git-failed") {
      console.error(`[Updater] Could not roll the checkout back: ${outcome.error}`);
    }
    const message = rollbackWarningMessage(outcome);
    if (message) warnUpdate(CHECKOUT_ROLLED_BACK, message);
  } catch (err) {
    console.warn("[Updater] Checkout rollback check failed:", err instanceof Error ? err.message : err);
  }
}

async function dropCheckoutRollbackTarget(): Promise<void> {
  try {
    await clearRollbackTarget(rollbackDeps());
  } catch {
    // A stale target is harmless: the rollback re-checks the served build.
  }
}

async function persistWarnings(): Promise<void> {
  await set("update_warnings", runtime.state.warnings?.length ? JSON.stringify(runtime.state.warnings) : undefined);
}

/**
 * Take back a warning about a gateway this step has since replaced, in memory
 * and in the persisted copy: the check that follows warns again if the new one
 * earns it.
 */
async function dropUpdateWarning(code: string): Promise<void> {
  const warnings = runtime.state.warnings ?? [];
  if (!warnings.some((w) => w.code === code)) return;
  runtime.state.warnings = warnings.filter((w) => w.code !== code);
  await persistWarnings();
}

async function restoreWarnings(): Promise<UpdateWarning[]> {
  try {
    const raw = await get("update_warnings");
    if (typeof raw !== "string") return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (w): w is UpdateWarning =>
        !!w && typeof (w as UpdateWarning).code === "string" && typeof (w as UpdateWarning).message === "string",
    );
  } catch {
    return [];
  }
}

/**
 * AUTO-REPIN. A device with no usable `.update-branch` is not blocked and is
 * not left as it was: it is pinned to the branch this very update resolved,
 * so the next one converges on the tested commit by record rather than by
 * whatever `git symbolic-ref` happens to answer after a re-clone.
 *
 * This writes the same file install.sh's persist_update_branch_pin writes and
 * that resolveUpdateBranch reads — one pin mechanism, not a second one. An
 * existing, VALID pin is never overwritten: that value is the operator's
 * choice (Settings → update branch) and repinning it would silently move a QA
 * box off the branch it was put on.
 *
 * Returns the warnings to raise rather than raising them, so the decision can
 * be tested against a throwaway directory without a running update.
 *
 * `projectDir` is a parameter for that reason alone; every caller passes
 * PROJECT_DIR.
 *
 * `source` is the load-bearing argument: a pin is a RECORD, so it may only be
 * written from evidence. A branch reached by falling through to the default is
 * a guess, and pinning a guess makes it permanent — that is how one
 * `git checkout <sha>` on a beta device turned into "pinned to main forever"
 * (hwtest-round1, 2026-08-24). `main` itself is never auto-pinned even when it
 * IS the evidence: it is already the fallback, so a pin changes nothing today
 * and would only freeze a device an operator later moves by hand — the same
 * rule install.sh's adoptable_checkout_branch applies.
 */
export async function repinUpdateBranch(
  resolved: string,
  projectDir: string = PROJECT_DIR,
  source: BranchSource = "checkout-branch",
): Promise<UpdateWarning[]> {
  // The Workstation channel is not a record either: it follows from the
  // hardware, and a pin written from it would outlive an override back to the
  // branch rules (CLAWBOX_UPDATE_CHANNEL=branch). The pin is left as it is.
  if (source === "workstation-channel") return [];
  if (source === "default") {
    return [{
      code: "repin-skipped",
      message:
        `This box carries no update pin and nothing on it records which branch it belongs to — `
        + `updating from "${resolved}" this once, without pinning a guess.`,
    }];
  }
  if (resolved === "main") return [];

  const pinFile = path.join(projectDir, ".update-branch");
  let existing: string | null = null;
  try {
    existing = (await readFile(pinFile, "utf-8")).trim();
  } catch {
    // No pin file at all — the common unpinned case.
  }

  if (existing && isSafeBranch(existing)) return [];

  if (!isSafeBranch(resolved)) {
    return [{
      code: "repin-refused",
      message: `Cannot pin this device: "${resolved}" is not a usable branch name.`,
    }];
  }

  try {
    await writeFile(pinFile, `${resolved}\n`, { mode: 0o644 });
    return [{
      code: "repinned",
      message: existing
        ? `This box carried an unusable update pin ("${existing}") — re-pinned to the tested branch "${resolved}".`
        : `This box carried no update pin — pinned to the tested branch "${resolved}" so future updates are repeatable.`,
    }];
  } catch (err) {
    return [{
      code: "repin-failed",
      message: `Could not write the update pin: ${err instanceof Error ? err.message : "unknown error"}`,
    }];
  }
}

/**
 * Report — never block — a box whose deployed build or checkout has drifted.
 *
 * The condition this exists for: a device serving assets built from one commit
 * while its source tree sits on another. Two features 404'd on such a box for
 * a fortnight and nothing anywhere said why. Returns one warning per problem,
 * and an empty list for a healthy box — and for a box it could not read, since
 * a diagnosis must never be what fails an update. A caller that has to tell
 * "no drift" from "could not look" takes `measureDrift` below instead.
 */
export async function collectDriftWarnings(
  projectDir: string = PROJECT_DIR,
): Promise<UpdateWarning[]> {
  const measured = await measureDrift(projectDir);
  return measured ? driftWarnings(measured.drift) : [];
}

/** The report's own `codes`/`reasons`, paired, as update warnings. */
function driftWarnings(drift: DriftReport): UpdateWarning[] {
  return drift.codes
    .map((code, i) => ({ code: code as string, message: drift.reasons[i] as string | undefined }))
    .filter((w): w is UpdateWarning => !!w.message);
}

/**
 * What a fresh drift measurement says, keeping the facts a warning list drops.
 *
 * `codes` alone cannot answer "is this condition GONE?", because
 * `collectBuildIdentity` never throws: every reader inside it swallows its own
 * failure, so a `git rev-parse origin/<branch>` that timed out arrives as
 * `checkoutVsPin: "unknown"` with NO code — indistinguishable, in a flattened
 * list, from a box measured to be on its tested commit. Retiring a warning on
 * that is the false-success class over the very warning that says the box is
 * broken, so the tri-state travels with the codes and every retirement below
 * needs a POSITIVE verdict.
 */
export interface DriftMeasurement {
  drift: DriftReport;
  /** `.update-branch` carries a usable branch — the exact negation of `no-pin`. */
  pinned: boolean;
  /** `null` when `git status` could not be read, which is not "clean". */
  dirty: boolean | null;
}

/**
 * The drift diagnosis, or null when the read itself threw.
 *
 * Same reader as the status route and the About panel (`collectBuildIdentity`
 * — disk sha, BUILD_ID and the pin), so this adds no probe of its own.
 */
async function measureDrift(
  projectDir: string = PROJECT_DIR,
): Promise<DriftMeasurement | null> {
  try {
    const identity = await collectBuildIdentity(projectDir);
    return { drift: identity.drift, pinned: identity.pin.pinned, dirty: identity.checkout.dirty };
  } catch (err) {
    // Documented never to happen — kept because a diagnosis must never be what
    // fails an update, and because "we could not look" must never read as "it
    // is fixed".
    console.warn("[Updater] Could not read build identity:", err);
    return null;
  }
}

/**
 * Has this condition been measured GONE? Never "no code was emitted".
 *
 * Each code is answered by the fact that raised it, on the axis it belongs to:
 * an axis that came back `"unknown"` retires nothing.
 */
function measuredResolved(code: DriftCode, measured: DriftMeasurement): boolean {
  switch (code) {
    case "checkout-dirty":
      return measured.dirty === false;
    case "no-pin":
      return measured.pinned;
    case "checkout-behind-pin":
      return measured.drift.checkoutVsPin === "match";
    case "build-from-other-commit":
    case "build-info-not-for-deployed-assets":
    case "build-predates-checkout":
    case "build-unstamped":
      // The comparison ALONE, never the aggregate `buildVsCheckout`: that one
      // is downgraded to "drift" by an uncommitted change, so a stray
      // untracked file after `post_update` would keep a build warning the
      // rebuild HAS resolved alive for ever — and it is promoted OUT of
      // "unknown" by the same override, which would retire one the comparison
      // never made. The four codes resolve together because they are
      // alternatives for one condition, which `buildIsCheckout` answers.
      return measured.drift.buildIsCheckout === "match";
    default: {
      // A code added to DRIFT_CODES without a rule here fails to typecheck, and
      // at runtime keeps its warning: a condition nobody answered is not one
      // this run resolved.
      const unanswered: never = code;
      void unanswered;
      return false;
    }
  }
}

function resolvedDriftMessage(observed: UpdateWarning[], anyDriftLeft: boolean): string {
  const facts = observed.map((w) => driftFact(w.message)).join(" ");
  return anyDriftLeft
    ? `When this update started: ${facts} That much the update resolved.`
    : `When this update started: ${facts} The update resolved that — nothing further is needed.`;
}

/**
 * What a FINISHED run should say about the drift it was diagnosed with.
 *
 * The diagnosis is deliberately taken before step 1 and kept across the reboot
 * (see `captureDriftBaseline`) — that part stays: a box 71 commits behind its
 * own pin must not update in silence. What was missing is the other end. The
 * warnings describe a tree the run has since moved, and they were still being
 * shown, present tense, beside `phase: "completed"`: measured on the OpenClaw
 * box on 2026-09-07, an owner whose update had just put the box on the tested
 * commit was told "run Update to realign" by it.
 *
 * Pure, so every combination is testable without a device: `previous` is what
 * the run collected, `measured` is the box as it is NOW — or `null` when the
 * read threw, in which case nothing is retired.
 *
 * A code stays live unless it was MEASURED gone, and then carries the sentence
 * from that measurement rather than the pre-run one. What was resolved is kept
 * as one past-tense line quoting what the box actually looked like, minus the
 * call to action — the shas survive, so a support engineer can still tell a box
 * one commit behind from one 71 behind.
 *
 * One-directional on purpose: codes the fresh sample raises that the run never
 * saw are NOT added here — the status route and the About panel already read
 * live drift off an idle box, and a completion is not the place to invent a new
 * warning.
 */
export function reconcileDriftWarnings(
  previous: UpdateWarning[],
  measured: DriftMeasurement | null,
): UpdateWarning[] {
  if (measured === null) return previous;
  if (!hasDriftWarning(previous)) return previous;

  const measuredNow = driftWarnings(measured.drift);
  const live = new Map(measuredNow.map((w) => [w.code, w]));
  // The build codes are alternatives for one condition, so a box still drifted
  // under a DIFFERENT one of them is described by the sentence measured now —
  // otherwise a migration between them would keep the pre-run text on screen.
  const liveBuildAxis = measuredNow.find((w) => isBuildAxisCode(w.code));
  const resolved: UpdateWarning[] = [];
  const next: UpdateWarning[] = [];
  const emitted = new Set<string>();

  for (const warning of previous) {
    if (!isDriftCode(warning.code)) {
      next.push(warning);
      continue;
    }
    if (measuredResolved(warning.code, measured)) {
      resolved.push(warning);
      continue;
    }
    // Still drifted, or the axis could not be read: keep it. The freshly
    // measured sentence when there is one, the captured one otherwise — the
    // last thing the box could actually be seen to say.
    const substitute = live.get(warning.code)
      ?? (isBuildAxisCode(warning.code) ? liveBuildAxis : undefined);
    // A warning list restored from a box that predates this fix can carry two
    // build codes: it was written from two samples. They are one condition, so
    // once the measurement has spoken for that axis a second warning about it
    // can only be the superseded one — dropped, rather than shown beside the
    // sentence that replaced it or doubling its code in a list the codes key.
    if (isBuildAxisCode(warning.code) && liveBuildAxis && emitted.has(liveBuildAxis.code)) {
      continue;
    }
    const current = substitute && !emitted.has(substitute.code) ? substitute : warning;
    emitted.add(current.code);
    next.push(current);
  }

  if (resolved.length > 0) {
    next.push({
      code: DRIFT_RESOLVED_CODE,
      message: resolvedDriftMessage(resolved, next.some((w) => isDriftCode(w.code))),
    });
  }
  return next;
}

/** Is there anything here for a finished run to re-measure? */
function hasDriftWarning(warnings: UpdateWarning[]): boolean {
  return warnings.some((w) => isDriftCode(w.code));
}

/**
 * Take the drift diagnosis BEFORE the first step touches the repository.
 *
 * The warnings used to be collected inside the `restart` step — step 7 of 9 —
 * on the assumption that nothing before it moved the tree. Step 1
 * (`bootstrap_updater` → install.sh `sync_repo_to_update_target`) does exactly
 * that: `fetch`, `reset --hard HEAD`, `checkout`, `reset --hard <upstream>`. By
 * the time step 7 asked, the customer's tree was clean and at the remote head,
 * so the WARN named the POST-sync commit and a whole class of drift reported
 * nothing at all: a tracked-file modification (discarded by step 1) and
 * `checkout-behind-pin` (resolved by step 1) both arrived invisible. A box 71
 * commits behind its own pin completed an update without one word about it
 * (hwtest-round1, 2026-08-24).
 *
 * So the diagnosis is taken here, first, and persisted immediately — the run
 * reboots halfway through and only persisted warnings survive it. It is now
 * the ONLY sample taken during the run: the step-7 one described the sync
 * rather than the box, and mixing the two under `warnUpdate`'s first-wins
 * de-duplication is what put two contradictory sentences in front of an owner
 * (TASK-757). A run that FINISHES re-measures once, at the end, where the
 * answer is about the box as it then is.
 */
async function captureDriftBaseline(): Promise<void> {
  for (const w of await collectDriftWarnings()) warnUpdate(w.code, w.message);
  await persistWarnings();
}

/**
 * Delete the orphan `.deployed-sha` marker if this device carries one.
 *
 * Nothing in this repository writes or reads it — it is left over from the
 * pre-3.9 hand-deploy method — but an untracked file in the project root makes
 * `git status --porcelain` non-empty, which the drift engine reads as "the code
 * on disk matches no commit". A QA box therefore raised the About-screen drift
 * banner while its build, checkout and BUILD_ID all agreed, and it cost two
 * rounds of QA a false lead (hwtest-round1, 2026-08-24).
 *
 * It is also in .gitignore now, which stops it faking drift — and stops
 * `git clean -fd` from removing it, since -fd spares ignored paths. So the
 * updater removes it explicitly, after the baseline diagnosis above has already
 * recorded what the box looked like on arrival.
 *
 * Never throws: a device that cannot delete a stale marker still updates.
 */
export async function removeOrphanDeployedSha(projectDir: string = PROJECT_DIR): Promise<boolean> {
  const marker = path.join(projectDir, ".deployed-sha");
  try {
    await rm(marker, { force: true });
    return true;
  } catch (err) {
    console.warn(`[Updater] Could not remove stale .deployed-sha: ${err instanceof Error ? err.message : err}`);
    return false;
  }
}

async function updateClawBoxAndReboot(): Promise<void> {
  // Fix .git ownership — previous root operations (install.sh) may have
  // created root-owned files (e.g. FETCH_HEAD) that block git pull as clawbox.
  await execAsRoot("fix_git_perms", 30_000);

  await syncCheckoutForRebuild();

  // Captured before the dispatch, so the failure read below cannot miss a line
  // the unit wrote in its first moments — nor pick up the previous attempt's.
  // Wall clock on purpose, like every journal `--since` here: the journal
  // stamps its lines with it. Deadlines use `monotonicNow()`.
  const rebuildDispatchedAt = Date.now();
  // Record the pre-rebuild build identity in the flag: BUILD_ID changes on
  // every successful `next build`, so the continuation can demand positive
  // evidence the rebuild actually happened. Without it, a power cycle in the
  // few seconds between unit failure and our watcher noticing would reset the
  // unit's systemd state and let the continuation fake a completed update.
  // …and when it dispatched the step, on the boot's own count, so the
  // continuation can tell this run's "kept the build" note from an older one —
  // and on the wall clock above, which keeps the continuation's read of the
  // unit's journal to this run (readRootStepFailure).
  await setMany({
    update_needs_continuation: (await readBuildId()) || "no-previous-build",
    [UPDATE_REBUILD_DISPATCHED_KEY]: { ...(await bootMoment()), at: rebuildDispatchedAt },
    [UPDATE_IGNORE_BUSY_KEY]: runtime.ignoreBusy ? true : undefined,
  });
  try {
    await startRootServiceFireAndForget(REBUILD_ROOT_STEP);
  } catch (err) {
    // Refused before systemd could queue the unit (sudo, the launcher, or the
    // `systemctl start` the launcher execs): no restart is coming, so the flag
    // goes, as waitForRebuildToTakeOver clears it. Left, it held every later
    // start and background job off until the server next restarted. A dispatch
    // cut off by its own timeout may have queued the unit: that flag stays.
    if (!(err as { killed?: boolean }).killed) {
      await setMany({ update_needs_continuation: undefined, [UPDATE_REBUILD_DISPATCHED_KEY]: undefined, [UPDATE_IGNORE_BUSY_KEY]: undefined })
        .catch((clearErr) => console.warn(
          "[Updater] Could not clear the continuation flag of a rebuild that never started:",
          clearErr instanceof Error ? clearErr.message : clearErr,
        ));
    }
    throw err;
  }
  await waitForRebuildToTakeOver(rebuildDispatchedAt);
}

/**
 * The restart step on a PC installed with install-x64.sh: the same checkout
 * sync, then the rebuild and the restart as the desktop OWNER — the account
 * this server runs as — instead of the appliance's `rebuild_reboot` root unit,
 * which that PC's root helper does not have and whose last act is a reboot.
 *
 * No `fix_git_perms` first: on that PC every Git operation in the checkout,
 * this update's included, runs as its owner, so there is no root-owned file for
 * it to repair.
 *
 * The continuation flag is the appliance's, written the same way and judged the
 * same way after the restart (a new BUILD_ID or a failed step), so the second
 * half of the update — post_update and gateway_verify — resumes exactly as it
 * does after the appliance's reboot. Only the UI restarts; the PC never does.
 */
async function updateClawBoxAsOwner(): Promise<void> {
  await syncCheckoutForRebuild();
  // No rebuild step runs on this path, so no dispatch moment: cleared, so a
  // record an appliance run left can never travel with this flag.
  await setMany({
    update_needs_continuation: (await readBuildId()) || "no-previous-build",
    [UPDATE_REBUILD_DISPATCHED_KEY]: undefined,
    [UPDATE_IGNORE_BUSY_KEY]: runtime.ignoreBusy ? true : undefined,
  });
  try {
    await rebuildAsOwner(PROJECT_DIR, {
      onCommand: logUpdateCommand,
      onProgress: (detail) => {
        const running = runtime.state.steps[runtime.state.currentStepIndex];
        if (running?.status === "running") running.detail = detail;
      },
    });
  } catch (err) {
    // The previous build is back in place (or reclaimed on the next start), so
    // there is no restart to continue from — the same rule as
    // waitForRebuildToTakeOver.
    await setMany({ update_needs_continuation: undefined, [UPDATE_REBUILD_DISPATCHED_KEY]: undefined, [UPDATE_IGNORE_BUSY_KEY]: undefined });
    throw new Error(`Rebuild failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  await restartUiProcess();
}

/**
 * Step 1 on a PC installed with install-x64.sh: fetch the update branch and
 * move the checkout onto it, as the owner.
 *
 * The appliance's `bootstrap_updater` is a root unit that runs install.sh out of
 * the checkout it just fetched. That PC's root side must never run the
 * owner-writable checkout (clawbox-x64-root-step.sh says why), so there is no
 * root equivalent to call — and none is needed: the fetch, the save of local
 * edits and the reset are all things the owner can do to their own tree. Moving
 * the tree here, before the package and OpenClaw steps, keeps the appliance's
 * order: `openclaw_install` reads the NEW release's pin.
 */
async function syncCheckoutAsOwner(): Promise<void> {
  const { local, upstream } = await fetchUpdateBranchAsOwner(PROJECT_DIR);
  // The code install.sh's step 1 raises for the same save, so the restart
  // step's own save recognises it the way it does on the appliance.
  await syncCheckoutToUpstream(local, upstream, "local-edits-saved");
}

/**
 * The first half of `syncCheckoutAsOwner`: resolve the update branch and fetch
 * it, touching nothing else. Throws with the owner's sentence when it cannot.
 *
 * On the Workstation channel a branch origin does not carry is not "the pin
 * no longer exists, choose another one" (refusalReason's sentence for a
 * deleted QA branch): nothing has been released to Workstations yet, and the
 * box stays on what it has — it is never moved to the pin or to main instead.
 * Thrown before the tree is touched, so step 1 fails with the checkout as it was.
 */
export async function fetchUpdateBranchAsOwner(projectDir: string = PROJECT_DIR): Promise<ResolvedBranch> {
  const resolved = await resolveUpdateBranch(projectDir);
  const { upstream, source } = resolved;
  const slash = upstream.indexOf("/");
  const remote = slash > 0 ? upstream.slice(0, slash) : "";
  const branch = slash > 0 ? upstream.slice(slash + 1) : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote) || !isSafeBranch(branch)) {
    throw new Error(`This ClawBox cannot fetch its update branch: ${upstream} is not a remote branch the updater can name.`);
  }
  console.log(`[Updater] Fetching ${upstream} as the desktop owner (resolved from: ${source})`);
  const fetched = await readFromOrigin(
    projectDir,
    ["fetch", "--quiet", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`],
    // Every attempt, with git's own output, into the update's raw log.
    { timeout: 120_000, log: true },
  );
  if (!fetched.remote.reachable) {
    if (source === "workstation-channel" && fetched.missingRef) {
      await dropStaleChannelRef(projectDir, branch);
      throw new Error(workstationRefMissingUpdateError(branch));
    }
    throw new Error(fetched.remote.reason ?? `Could not fetch ${upstream}. Check the internet connection and try again.`);
  }
  return resolved;
}

/**
 * Point the checkout at the update branch for the rebuild that follows — both
 * hosts' restart step. Repins and the orphan marker first, then the hard sync.
 */
async function syncCheckoutForRebuild(): Promise<void> {
  // Throws UnresolvableUpdateBranchError rather than retargeting a device that
  // cannot say which branch it belongs to; this step is failFast, so the owner
  // gets the message instead of a silent channel change.
  const { local, upstream, source } = await resolveUpdateBranch(PROJECT_DIR);

  console.log(`[Updater] Updating to branch: ${local} (upstream: ${upstream}, resolved from: ${source})`);

  // AUTO-REPIN. The drift WARN that used to sit here was a SECOND sample, and
  // it is gone: step 1 has already moved the tree by now, so every code it
  // could still raise describes the sync rather than the box the owner has —
  // `build-from-other-commit` fires on EVERY run here, the build being the old
  // one until the rebuild replaces it. `warnUpdate` de-duplicates by code with
  // the first observation winning, so its only effect was to add those to a
  // list captured before step 1, and the owner was handed two present-tense
  // sentences disagreeing about which sha was the code on disk (measured on
  // the OpenClaw box, 2026-09-07). The baseline is the diagnosis, and a run
  // that finishes re-measures; one sample each, at the two moments that mean
  // something. Neither step can stop the update.
  //
  // Only pin what the device can prove about itself — see repinUpdateBranch.
  for (const w of await repinUpdateBranch(local, PROJECT_DIR, source)) warnUpdate(w.code, w.message);
  await persistWarnings();

  // The orphan marker fakes a dirty tree; drop it now that the baseline
  // diagnosis has already recorded the state the box arrived in.
  await removeOrphanDeployedSha(PROJECT_DIR);

  await syncCheckoutToUpstream(local, upstream, LOCAL_EDITS_SAVED_BEFORE_RESTART);
}

/**
 * Save local edits, then hard-sync the checkout to `upstream`, which must
 * already be on disk. `savedCode` is the card a save is announced under.
 */
async function syncCheckoutToUpstream(local: string, upstream: string, savedCode: string): Promise<void> {
  // Hard-sync to upstream. The device is an appliance — the working tree
  // must always match what we ship, period. Local edits made via SSH /
  // partial earlier updates / branch flips are discarded.
  //
  // Order matters:
  //   1. fetch — pull the new refs.
  //   2. reset --hard HEAD — drop any modifications to currently-tracked
  //      files. Without this, `git checkout` aborts with "Your local
  //      changes to the following files would be overwritten" the moment
  //      a tracked file diverges from the target branch's version of
  //      that file. That was the historical update failure mode users
  //      reported on stuck devices.
  //   3. checkout — switch to the target branch, creating it from the
  //      upstream ref if it doesn't yet exist locally (covers fresh
  //      clones that only have the original branch).
  //   4. reset --hard <upstream> — force the branch ref + working tree
  //      to exactly match upstream.
  //   5. clean -fd — drop untracked files (stale build artefacts, scripts
  //      from a partial merge, etc.) so they can't shadow new code. -fd
  //      not -fdx: gitignored dirs (data/, .env, node_modules, .next)
  //      are preserved so we don't nuke user state or force a multi-
  //      minute rebuild.
  const gitOptions = { timeout: 60_000, maxBuffer: 2 * 1024 * 1024 };
  // NO fetch here. This used to be the THIRD anonymous fetch of one update —
  // after the Node updater's own and step 0's (`bootstrap_updater` →
  // install.sh `sync_repo_to_update_target`) — and the heaviest, because it
  // asked for ALL refs. Step 0 is `failFast` and has already fetched origin AND
  // hard-reset this tree to `upstream`, so this one could only ever re-fetch
  // refs the run already has, while giving GitHub a third chance to refuse the
  // whole update: an attempt on 2026-09-02 got through the first two, ran
  // steps 1-8 for three and a half minutes, and died here (TASK-655).
  //
  // What replaces it is the question the reset actually depends on — is the ref
  // on this device? — asked of the refs already on disk. Dropping the fetch
  // without asking that would be a false success: `reset --hard` to a ref that
  // was never fetched fails with git's own argv, and nothing would say why.
  // The commit is resolved ONCE: the trial-support check and the reset both
  // take this sha, so a version check moving `upstream` in between cannot make
  // the reset install a commit that was never checked.
  let target: string;
  try {
    target = (await execGit(PROJECT_DIR, ["rev-parse", "--verify", `${upstream}^{commit}`], gitOptions)).stdout.trim();
  } catch {
    throw new Error(
      `This ClawBox has no local copy of ${upstream}. Step 1 of this update was supposed to fetch it — `
      + "run the update again, and if it keeps failing, GitHub may be refusing this address's anonymous requests.",
    );
  }
  // A trial box never moves onto code without trial support (TASK-3179): asked
  // again of the very commit the reset below takes, which a fetch since the run's
  // check before step 1 (step 1's own) may have moved. Nothing is touched yet.
  if (existsSync(TRIAL_ENV_PATH) && (await showAtRef(target, "scripts/trial/pool-agent.mjs")) === null) {
    throw new Error(TRIAL_TARGET_UNSUPPORTED_MESSAGE);
  }
  // SAVE, then reset and clean. Step 1 already saved whatever the tree held
  // when the update started (install.sh runs the same script before its own
  // resets); this catches anything written since, so nothing the two commands
  // below remove is lost without a word. A save that fails stops the update
  // here — this step is failFast — with the tree untouched. TASK-1316.
  //
  // The script is the one this build carries (local-edits.ts), because the
  // tree was moved by step 1 and may be a release that never had it. And a save
  // step 1's card already names is not a second place the owner's work went:
  // the script names a save it recognises rather than writing another.
  const saved = await preserveLocalEdits(PROJECT_DIR);
  const alreadyNamed = saved !== null && saved.savedTo !== "git-stash"
    && (runtime.state.warnings ?? []).some((w) => w.message.split(/\s+/).includes(saved.savedTo));
  if (saved && !alreadyNamed) {
    warnUpdate(savedCode, saved.message);
    await persistWarnings();
  }
  // Each into the update's raw log as it would read typed by hand.
  const git = (args: string[]) => logUpdateCommand(["git", ...args], () => execGit(PROJECT_DIR, args, gitOptions));
  await git(["reset", "--hard", "HEAD"]);
  try {
    await git(["checkout", local]);
  } catch {
    await git(["checkout", "-b", local, target]);
  }
  await git(["reset", "--hard", target]);
  await git(["clean", "-fd"]);
}

// First-time `npm install -g openclaw` on cold Jetson caches routinely runs
// 2-3 min; shared across both UPDATE_STEPS and OPENCLAW_UPDATE_STEPS so the
// two flows can't drift apart.
const OPENCLAW_INSTALL_TIMEOUT_MS = 300_000;
// What a schema migration costs on a Jetson Nano, per GiB of OpenClaw database:
// the 9.x -> 10.x `doctor --fix` of a box with ~10 GB agent databases took
// about 40 minutes. Rounded up to five minutes a GiB.
const OPENCLAW_MIGRATION_MS_PER_GIB = 300_000;

/**
 * How long the updater waits for `openclaw_install` on the appliance, for a
 * box whose OpenClaw databases weigh `databaseBytes`.
 *
 * The step runs the new core's schema migration, which is minutes per gigabyte
 * of agent database, and this is only the CLIENT's wait: the root unit carries
 * on past it (`TimeoutStartSec=7200`, config/clawbox-root-update@.service). With
 * the flat five minutes a ~10 GB box's 40-minute migration was reported failed
 * while it still ran, the gateway came back on a core whose agents' databases
 * were half-way through — up, and every agent degraded — and a Retry met a core
 * already replaced. The desktop integration's budget has the same reason
 * (X64_DESKTOP_CORE_STEP_TIMEOUT_MS) and is the ceiling here too.
 */
export function openclawInstallTimeoutFor(databaseBytes: number): number {
  return migrationBudgetMs(databaseBytes, {
    baseMs: OPENCLAW_INSTALL_TIMEOUT_MS,
    perGibMs: OPENCLAW_MIGRATION_MS_PER_GIB,
    capMs: X64_DESKTOP_CORE_STEP_TIMEOUT_MS,
  });
}

async function applianceOpenclawInstallTimeoutMs(): Promise<number> {
  const bytes = await openclawDatabaseBytes(openclawTreePaths().openclawHome).catch(() => 0);
  return openclawInstallTimeoutFor(bytes);
}
const GATEWAY_HEALTH_WAIT_MS = Number(process.env.GATEWAY_HEALTH_WAIT_MS || "30000");
const GATEWAY_RECOVERY_WAIT_MS = Number(process.env.GATEWAY_RECOVERY_WAIT_MS || "45000");
const GATEWAY_WAIT_INTERVAL_MS = Number(process.env.GATEWAY_WAIT_INTERVAL_MS || "1500");
// The unit's own TimeoutStartSec (config/clawbox-gateway.service), not a
// tunable: a pre-start still running at this point is killed by systemd
// itself, so the wait below never outlives the thing it waits for.
const GATEWAY_PRE_START_TIMEOUT_MS = 600_000;
// How long a gateway systemd says is still starting is waited for, after the
// windows above have passed: the same ceiling, since a box with large agent
// databases spends minutes of it in the pre-start and more loading them once
// the process is up (see `@/lib/gateway-start-wait`). Tunable for tests only.
const GATEWAY_START_LIMIT_MS = Number(process.env.GATEWAY_START_LIMIT_MS || String(GATEWAY_PRE_START_TIMEOUT_MS));
const GATEWAY_START_POLL_MS = Number(process.env.GATEWAY_START_POLL_MS || "5000");
const GATEWAY_START_POLL_MAX_MS = Number(process.env.GATEWAY_START_POLL_MAX_MS || "15000");
// The session check after the gateway listens (`ensureGatewayServesSessions`):
// how long a gateway that cannot be asked yet — its first 10-20 s refuse every
// connect with "gateway starting" — is asked again, how long a gateway the
// check restarted has to answer (a fresh start may spend a while in the same
// reclamation), and how long one `chat.history` may take on a loaded Jetson.
// Tunable for tests only, and a typo is the default rather than a budget: a
// NaN window would give a restarted gateway one ask (sessionWaitMs).
function sessionWaitMs(name: string, fallback: number): number {
  const value = Number(process.env[name] || fallback);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
const GATEWAY_SESSION_WINDOW_MS = sessionWaitMs("GATEWAY_SESSION_WINDOW_MS", 60_000);
const GATEWAY_SESSION_RECOVERY_WINDOW_MS = sessionWaitMs("GATEWAY_SESSION_RECOVERY_WINDOW_MS", 120_000);
const GATEWAY_SESSION_POLL_MS = sessionWaitMs("GATEWAY_SESSION_POLL_MS", 3_000);
const GATEWAY_SESSION_CALL_TIMEOUT_MS = 15_000;
// The floor of the update's `doctor --fix` bound; it grows with the databases.
const DOCTOR_FIX_TIMEOUT_MS = 90_000;

/**
 * How long the update's `openclaw doctor --fix` (gateway_verify, and the
 * standalone OpenClaw update's gateway_restart) may run on a box whose OpenClaw
 * databases weigh `databaseBytes`: the old flat 90 s plus two minutes a GiB,
 * never past twenty minutes (`doctorFixBudgetMs`).
 *
 * The flat 90 s was cut off on every box with ~3 GB of agent databases, so the
 * repairs doctor exists to make in the verify never landed there. The cap is
 * what keeps the verify sane: the gateway is stopped for the whole run, and a
 * schema migration, the one thing that legitimately takes longer, belongs to
 * `openclaw_install`'s own budget.
 */
export function doctorFixTimeoutFor(databaseBytes: number): number {
  return doctorFixBudgetMs(databaseBytes, DOCTOR_FIX_TIMEOUT_MS);
}

const ROOT_STEP_SETTLE_TIMEOUT_MS = Number(process.env.ROOT_STEP_SETTLE_TIMEOUT_MS || "7200000");
const LEGACY_GATEWAY_BLOCKER_RE =
  /installs\.json|conflicting plugin install metadata|carl_pir|belongs to agent piper/i;
// The core names the plugin in its refusal — `Plugin "discord" requires
// capability consent…` — so the id is captured rather than hard-coded, and
// `managedPluginNeedingConsent` decides whether it is one ClawBox may answer
// for. Not global: `.match()` and `.test()` share this object.
const PLUGIN_CAPABILITY_CONSENT_RE =
  /Plugin\s+["']?([A-Za-z0-9@._/-]+?)["']?\s+requires capability consent/i;
// The OTHER refusal, and the one a core upgrade produces (TASK-602). Plugin
// payloads live under `~/.openclaw/npm/projects/openclaw-<id>-<hash>__
// openclaw-generation__g-<generation>`, keyed to the core that installed them,
// so a core bump leaves them unreachable. The core's startup verification then
// refuses readiness with its own sentence — `formatStartupPluginSmokeFailure`
// in the installed 2026.8.1 bundle prints
//
//     - Plugin "discord": configured plugin payload verification failed
//       (<reason>): <detail>. Run `openclaw update repair` to retry plugin repair.
//
// — and consent is not what is missing: the package is not on disk to consent
// to. Matched on the core's own words rather than on the reason code, which is
// an internal enum. Not global, for the same reason as the pattern above.
const PLUGIN_PAYLOAD_VERIFICATION_RE =
  /Plugin\s+["']?([A-Za-z0-9@._/-]+?)["']?\s*:\s*configured plugin payload verification failed/i;
const CURRENT_GATEWAY_PRE_START = path.join(PROJECT_DIR, "scripts", "gateway-pre-start.sh");
const GATEWAY_QUIESCED_ROOT_STEPS = new Set(["openclaw_install", "post_update"]);

// A serialized root step deliberately leaves the gateway stopped. Its next
// health check must repair/start it instead of accepting a stale listener or
// spending the normal readiness window waiting for a service we stopped.
let gatewayNeedsRecovery = false;

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function waitForGateway(timeoutMs: number): Promise<boolean> {
  return waitForPortOpen(GATEWAY_PORT, "127.0.0.1", {
    timeoutMs,
    intervalMs: GATEWAY_WAIT_INTERVAL_MS,
    probeTimeoutMs: 1_000,
  });
}

/** The running step's detail line, or none. Ignored once the step has ended. */
function showRunningStepDetail(detail: string | undefined): void {
  const running = runtime.state.steps[runtime.state.currentStepIndex];
  if (running?.status === "running") running.detail = detail;
}

/**
 * Wait for clawbox-gateway the way systemd sees it, not for one flat window.
 *
 * `firstWindowMs` is the port-only window this call site always had, so a
 * gateway that starts quickly is answered exactly as before. Past it the unit
 * is followed: still starting (pre-start, auto-restart, up but not listening)
 * means wait on, up to GATEWAY_START_LIMIT_MS, with the update screen saying
 * so; failed, stopped or crash-looping ends the wait at once. A box with a
 * large memory database reached "not listening on port 18789" a few seconds
 * before its gateway came up, and the owner read that red X as a broken update.
 *
 * `afterRestart`: this process has just started the unit and systemd took the
 * restart, so a unit systemctl cannot describe is still the one starting.
 * Before any restart there is no such evidence, and "could not look" goes on
 * to the repair, as it always did.
 */
async function waitForGatewayToStart(firstWindowMs: number, afterRestart: boolean): Promise<GatewayStartVerdict> {
  let lastLogged = "";
  try {
    const verdict = await waitForGatewayStart({
      waitForPort: waitForGateway,
      readState: () => readGatewayStartState("clawbox-gateway.service"),
      firstWindowMs,
      limitMs: GATEWAY_START_LIMIT_MS,
      pollMs: GATEWAY_START_POLL_MS,
      maxPollMs: GATEWAY_START_POLL_MAX_MS,
      unknownIsStarting: afterRestart,
      onStillStarting: (state, waitedMs) => {
        showRunningStepDetail(describeStillStarting(state, waitedMs));
        // Once per change of state, not per round: ten minutes of rounds would
        // bury the one line that says where the start stood.
        const described = state ? describeUnitState(state) : "unknown";
        if (described !== lastLogged) {
          lastLogged = described;
          console.log(`[Updater] clawbox-gateway still starting after ${formatWaited(waitedMs)}: ${described}`);
        }
      },
    });
    if (verdict.kind === "listening" && verdict.waitedMs > firstWindowMs) {
      console.log(`[Updater] clawbox-gateway listening after ${formatWaited(verdict.waitedMs)}`);
    }
    return verdict;
  } finally {
    showRunningStepDetail(undefined);
  }
}

/**
 * What a gateway wait that did not end listening found, as the head of the
 * step's error. Always opens with the sentence the update has always used, so
 * nothing that reads it loses its anchor; what follows says which ending it was.
 */
function gatewayNotListeningPrefix(verdict: Exclude<GatewayStartVerdict, { kind: "listening" }>): string {
  const base = `OpenClaw gateway is not listening on port ${GATEWAY_PORT}`;
  const unit = verdict.state ? `clawbox-gateway.service is ${describeUnitState(verdict.state)}` : null;
  if (verdict.kind === "timed-out") {
    return `${base} after ${formatWaited(verdict.waitedMs)} of waiting for it to start${unit ? ` (${unit})` : ""}`;
  }
  switch (verdict.reason) {
    case "unit-failed":
    case "unit-stopped":
      return unit ? `${base} (${unit})` : base;
    case "crash-loop":
      return `${base} (clawbox-gateway.service restarted ${verdict.restarts} times while starting)`;
    default:
      return base;
  }
}

/**
 * Restart the gateway for the recovery below, and leave its readiness to the
 * wait that follows.
 *
 * A restart whose job is still running after the client's 60 s and the 360 s
 * settle budget is a pre-start still at work — the unit allows it 600 s, and
 * the database housekeeping in it is budgeted for most of that — so it is the
 * start the wait follows, not a failure. A restart systemd finished with the
 * unit down, or never answered about, still throws.
 */
async function restartGatewayForRecovery(): Promise<void> {
  try {
    await restartGateway({ awaitReady: false, restartSettleMs: UNIT_JOB_SETTLE_BUDGET_MS });
  } catch (err) {
    // By name, not `instanceof`: two dozen suites import this module beside a
    // `@/lib/openclaw-config` mock without the class, where `instanceof
    // undefined` would throw (openclaw-config-mock-completeness.test.ts).
    if (!(err instanceof Error) || err.name !== "GatewayNotReadyError") throw err;
    console.warn(`[Updater] ${err.message}; following the unit's start instead`);
  }
}

/**
 * Where this device's OpenClaw tree is, in one place.
 *
 * The two-line derivation below appeared three times — in `openclawChildEnv`,
 * in `runCurrentGatewayPreStart` and in `readOpenclawConfigForRepair` — and
 * three copies of a rule is two chances for them to disagree about which
 * config a repair is reasoning over.
 *
 * PURE, and it returns the paths only. It deliberately does NOT build an
 * environment: the three callers set genuinely different ones and one shared
 * env would be wrong for all of them. `runCurrentGatewayPreStart` spawns a bash
 * script that reads ClawBox's own names and must pin those; `openclawChildEnv`
 * feeds the core CLI, which reads only `OPENCLAW_CONFIG_PATH` /
 * `OPENCLAW_STATE_DIR`; `readOpenclawConfigForRepair` spawns nothing at all and
 * only wants a path to read.
 *
 * `OPENCLAW_HOME` is read here as a FALLBACK and must never be exported to a
 * child: ClawBox uses that name for the `.openclaw` directory itself, while the
 * OpenClaw CLI reads it as the ACCOUNT home and builds its tree at
 * `$OPENCLAW_HOME/.openclaw`. Each caller that spawns something deletes it.
 */
function openclawTreePaths(): { home: string; openclawHome: string } {
  const home = process.env.CLAWBOX_HOME_DIR || process.env.HOME || "/home/clawbox";
  const openclawHome = process.env.CLAWBOX_OPENCLAW_HOME
    || process.env.OPENCLAW_HOME
    || path.join(home, ".openclaw");
  return { home, openclawHome };
}

/**
 * The environment that pins an `openclaw` child to THIS device's real config.
 *
 * Same rule as `runCurrentGatewayPreStart`: the CLI reads `OPENCLAW_HOME` as
 * the ACCOUNT home and builds its tree at `$OPENCLAW_HOME/.openclaw`, while
 * ClawBox uses that name for the `.openclaw` directory itself — so an
 * inherited one makes the core answer about a second, empty config. That does
 * not matter for a command whose answer is thrown away; it matters a great
 * deal for one whose answer is printed to the owner as the reason his gateway
 * is dead.
 */
function openclawChildEnv(): NodeJS.ProcessEnv {
  const { home, openclawHome } = openclawTreePaths();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    OPENCLAW_STATE_DIR: openclawHome,
    OPENCLAW_CONFIG_PATH: path.join(openclawHome, "openclaw.json"),
  };
  delete env.OPENCLAW_HOME;
  return env;
}

/** Everything a failed child said, whichever stream it said it on. */
function commandOutput(err: unknown): string {
  const detail = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
  return [detail.stdout, detail.stderr, detail.message]
    .map((part) => (typeof part === "string" ? part : ""))
    .join("\n");
}

/**
 * `openclawChildEnv()` plus this device's claim on the gateway's lifecycle.
 *
 * WRAPPED HERE rather than folded into `openclawChildEnv`, and the distinction
 * is not cosmetic. `OPENCLAW_SUPERVISOR_MODE=external` also disables the core's
 * self-update and refuses every `openclaw gateway` mutation — irrelevant to
 * `doctor --fix`, which mutates no service, and a trap for the next command
 * that reaches for the shared helper. `config validate` and the `config set`
 * batches keep the plain environment they have always had.
 *
 * Both callers of the function below already run inside `withGatewayQuiesced`,
 * so the unit is stopped and started by ClawBox around them. The declaration is
 * what stops the core from refusing anyway — see `@/lib/openclaw-doctor-ownership`.
 */
function doctorChildEnv(): NodeJS.ProcessEnv {
  return withExternalGatewaySupervisor(openclawChildEnv());
}

/**
 * Run the core's own repair, and RECORD whether it worked.
 *
 * Still non-fatal, and that is load-bearing: doctor exiting non-zero because
 * the gateway holds its state directory is the gateway proving it is alive
 * (install.sh:step_gateway_legacy_state_recovery, measured 2026-09-06), so the
 * restart + positive port probe that follows remains the verdict, not the exit
 * code — which is why neither caller branches on this, and it returns nothing.
 * What changed is that the exit code is no longer DISCARDED: a doctor that
 * could not finish is the single most useful fact about an update that then
 * finds no gateway, and swallowing it silently is what left a customer box
 * dark for 25 hours with "Applying system fixups — completed" on screen
 * (TASK-737).
 *
 * A run that exited 0 and, by install.sh's rule (`doctorRunCompleted`),
 * finished its migration is recorded the way install.sh records its own run
 * (`recordOpenclawDoctorComplete`): that fresh `complete`, with its time, is
 * what lets the next updates start the gateway without doctor for 30 days.
 * Any other run marks the recorded one due again (`markOpenclawDoctorDue`), so
 * the next update runs doctor again, as it did at every update before.
 */
async function runOpenclawDoctorFix(): Promise<void> {
  // No openclaw binary on the Hermes edition — nothing to doctor.
  if (openclawIsAbsent()) return;
  // Measured per run, before doctor touches them: the verify's doctor reads
  // every agent database, and a flat 90 s stopped it on every ~3 GB box.
  const databaseBytes = await openclawDatabaseBytes(openclawTreePaths().openclawHome).catch(() => 0);
  const timeoutMs = doctorFixTimeoutFor(databaseBytes);
  // Said on every run, not only when doctor is cut off: the bound it was given
  // is what tells a field log "not long enough" apart from "stuck".
  console.log(`[Updater] openclaw doctor --fix: bound ${Math.round(timeoutMs / 1000)}s `
    + `for ${(databaseBytes / 1024 ** 3).toFixed(2)} GiB of OpenClaw databases`);
  let ran: { stdout?: unknown; stderr?: unknown };
  try {
    // Asked again while another holder has the state under maintenance: the
    // core refuses before it acts (`@/lib/openclaw-maintenance`).
    ran = await withOpenclawMaintenanceRetry((timeout) => execFile(openclawBin(), ["doctor", "--fix", "--yes", "--non-interactive"], {
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      env: doctorChildEnv(),
    }), { timeoutMs, label: "openclaw doctor --fix" });
  } catch (err) {
    logDoctorMarkedDue("did not complete", await markOpenclawDoctorDue());
    // WHICH failure this was, and what the owner can do about it (TASK-754).
    // A doctor blocked by a legacy exec-approvals file migrated NOTHING, and
    // its own closing sentence is advice for the command that is blocked —
    // exactly what #754 removed from the subscription sign-in route. This
    // warning IS the Settings → System Update surface, and on the one box the
    // core-upgrade chain still leaves dark (an approvals file holding a real
    // decision, which `gateway-pre-start.sh` will not move) the one manual step
    // is the owner's: move that file aside himself.
    const said = commandOutput(err);
    if (LEGACY_EXEC_APPROVALS_RE.test(said)) {
      const blocker = legacyExecApprovalsBlocker(said, openclawTreePaths().openclawHome);
      warnUpdate("openclaw-doctor-fix-failed", `\`openclaw doctor --fix\` migrated nothing. `
        + `Legacy exec approvals exist at ${blocker}, and the core refuses every config and session `
        + `migration while that file is there. ClawBox never moves one that holds approvals of yours: `
        + `review it, move it aside by hand, and restart the gateway.`);
      return;
    }
    // The refusal that made this warning fire on EVERY beta update of a box
    // whose gateway is the ClawBox system unit: doctor would not start because
    // it could not confirm who owns that unit, so no update ever applied a
    // doctor migration. `doctorChildEnv()` answers that question now, which
    // means reaching this branch is an older core that has no such setting —
    // and the useful sentence is the one naming the device update, not the
    // core's own "stop it through its service owner", which this updater had
    // already done.
    if (DOCTOR_SERVICE_OWNERSHIP_RE.test(said)) {
      warnUpdate("openclaw-doctor-fix-failed", `\`openclaw doctor --fix\` migrated nothing. `
        + `This device's OpenClaw could not confirm that ClawBox manages the gateway service, so it `
        + `refused to start even with the gateway stopped. Config and session migrations are still `
        + `pending; install the latest device update, which ships an OpenClaw that accepts ClawBox as `
        + `the gateway's owner.`);
      return;
    }
    warnUpdate("openclaw-doctor-fix-failed", `\`openclaw doctor --fix\` did not complete. `
      + `Config and session migrations it performs may still be pending: ${describeDoctorFailure(err, timeoutMs)}`);
    return;
  }
  const output = [ran?.stdout, ran?.stderr].map((part) => (typeof part === "string" ? part : "")).join("\n");
  if (!doctorRunCompleted(output)) {
    logDoctorMarkedDue("exited 0 but its migration did not finish", await markOpenclawDoctorDue());
  } else if (await recordOpenclawDoctorComplete()) {
    console.log("[Updater] openclaw doctor --fix: completed; its run is recorded complete");
  } else {
    console.log("[Updater] openclaw doctor --fix: completed, but its run could not be recorded; the record stays as it was");
  }
}

/**
 * What the update's log says after a doctor run that did not complete, by the
 * helper's own answer. "Due" holds as well when there was nothing to write (no
 * record, or one already due), which the helper also answers true.
 */
function logDoctorMarkedDue(how: string, markedDue: boolean): void {
  console.log(`[Updater] openclaw doctor --fix: ${how}; ${markedDue
    ? "its recorded run is due, so the next update runs doctor again"
    : "its recorded run could not be marked due, so the record stays as it was"}`);
}

/**
 * Why doctor did not finish, in words worth reading.
 *
 * NOT `err.message`: node sets it to `Command failed: <the whole argv>`, so a
 * warning built from its first line would name the command back at the owner
 * and nothing else. Doctor states its own blocker — `Legacy exec approvals
 * exist at …` is the one this card is about — and it states it in the output,
 * so that is what is quoted. A killed child is called killed, with the bound
 * it was actually given, because a timeout and a refusal are not the same
 * problem.
 */
function describeDoctorFailure(err: unknown, timeoutMs: number): string {
  const ended = err as { killed?: boolean; signal?: unknown } | null;
  if (ended?.killed) {
    return `it was still running after ${Math.round(timeoutMs / 1000)}s and was stopped`;
  }
  // node sets `killed` only for a kill it sent (the bound above); a signal
  // without it came from elsewhere (the OOM killer, a stray kill, doctor's own
  // crash), and doctor's last line is then progress, not the reason.
  if (typeof ended?.signal === "string") return `it was killed by ${ended.signal} from outside the updater`;
  const said = commandOutput(err)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    // Its own summary frame is drawn with box-drawing characters and says
    // nothing; the sentence that names the blocker is plain text.
    .filter((line) => !/^[\u2500-\u257f\u25c6\u2502]/.test(line) && !line.startsWith("Command failed:"));
  return said.at(-1) ?? "it gave no reason";
}

/**
 * The core's own verdict object, or null when it could not be asked.
 *
 * One place, because the answer has two readers with opposite interests: the
 * diagnosis below wants `issues[]` on a config the core REFUSES (exit 1), and
 * the plugin repair wants `warnings[]` on one it ACCEPTS (exit 0) — measured on
 * 2026.8.1, a config whose entries name plugins that are not installed is
 * `{"valid":true,…,"warnings":[…]}` with exit 0. Reading the payload on both
 * exits is what lets one CLI call answer either question.
 *
 * Null for "no answer", never an invented one: a half-installed core whose node
 * engine is wrong exits non-zero here too, and treating that as a verdict would
 * be a false failure over a config that is fine.
 */
interface CoreConfigVerdict {
  /** The CLI exited 0 — the core's own "the gateway will load this". */
  accepted: boolean;
  /** Its JSON payload, or null when there was none to read. */
  payload: Record<string, unknown> | null;
}

/** Run `openclaw config validate --json` once and hand back what it said. */
async function askCoreToValidateConfig(): Promise<CoreConfigVerdict | null> {
  if (openclawIsAbsent()) return null;
  let accepted = true;
  let text: string;
  try {
    // A validate that lands while a gateway start or a doctor run holds the
    // state is refused with "retry when it finishes", worded as `valid:false`
    // on `<root>`. Asked again; still refused, it is NO verdict (below), never
    // the core refusing this device's configuration.
    const { stdout } = await withOpenclawMaintenanceRetry((timeout) => execFile(openclawBin(), ["config", "validate", "--json"], {
      timeout,
      maxBuffer: 2 * 1024 * 1024,
      // SIGKILL at the deadline, the counterpart of the `-k 5` the boot
      // script's validate bounds carry (TASK-741): node's `execFile` sends
      // `killSignal` ONCE and never escalates, so the default SIGTERM leaves a
      // validator that ignores it running with nothing to stop it, holding this
      // recovery open past its bound. Safe here and only here — `config
      // validate` writes nothing. The doctor bound above keeps SIGTERM for the
      // opposite reason: a SIGKILL mid-import is what leaves an
      // `exec-approvals.json.doctor-importing` claim behind, which then blocks
      // every later doctor exactly as the original file does.
      killSignal: "SIGKILL",
      env: openclawChildEnv(),
    }), { timeoutMs: 60_000, label: "openclaw config validate" });
    text = stdout ?? "";
  } catch (err) {
    if (err instanceof OpenclawStateMaintenanceError) return null;
    // The core prints the verdict as JSON on stdout and exits 1 when it
    // refuses. Any other non-zero exit carries no verdict at all.
    accepted = false;
    // A KILLED child answered nothing, whatever is in its buffer. It did not
    // reach the exit code that carries the core's verdict, so anything parsed
    // out of what it had written is this file guessing — and the guess is not
    // free: `coreReportedMissingPlugins` reads `warnings[]` from the payload
    // whatever the exit was, and would switch plugin entries off on it. The
    // same rule this function already states for a validator it could not run,
    // now applied to one it could not let finish (and the `killSignal` above
    // makes that kill harder, so the two belong together).
    //
    // A MAXBUFFER OVERFLOW IS THE SAME EVENT WITH NEITHER FLAG SET. Node kills
    // the child when its stdout passes `maxBuffer`, and the error it rejects
    // with carries `code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"` while `killed`
    // and `signal` are both `undefined` (measured) — so the two-flag test above
    // let a TRUNCATED buffer through to the parser. Low, because 2 MB against
    // this payload's tens of bytes means it takes a core gone haywire to reach,
    // and truncated JSON usually fails to parse anyway; but "usually" is the
    // whole of the risk — `{"valid":true,"warnings":[…` cut mid-array can still
    // slice cleanly between the first `{` and the last `}` this reader looks
    // for, and `coreReportedMissingPlugins` would then switch the owner's
    // plugin entries off on half a verdict.
    const failure = err as { killed?: boolean; signal?: unknown; code?: unknown } | null;
    if (failure?.killed || failure?.signal || failure?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return { accepted, payload: null };
    }
    text = commandOutput(err);
    // The core's maintenance refusal is about who holds the state, not about
    // the config: no verdict, whatever its payload says.
    if (isOpenclawMaintenanceRefusal(text)) return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    return { accepted, payload: null };
  }
  const payload = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : null;
  return { accepted, payload };
}

/**
 * Ask the CORE whether it will accept this device's configuration.
 *
 * HARNESS FIRST. `openclaw config validate --json` is the core's own answer to
 * "would the gateway start?" — `{valid, path, issues[]}` — and until TASK-737
 * nothing in ClawBox ever asked it: not the updater, not install.sh, not the
 * boot script. That gap is the whole of the incident: OpenClaw 2026.8 REFUSES
 * a 2026.7-layout config instead of migrating it on load (`Unrecognized
 * keys`, gateway exit 78), so a box whose migration did not run has a gateway
 * that provably cannot start — and ClawBox reported "not listening on port
 * 18789", which is true, unactionable, and indistinguishable from a dozen
 * other causes.
 *
 * `--json`, not the human output: that goes to stderr and marks each issue
 * with a themed `×` glyph any `FORCE_COLOR` in the environment repaints, so
 * scraping it would be reading presentation as a contract.
 *
 * Returns the core's own reasons when it refuses, and null when it accepts,
 * when there is no core to ask (Hermes), or when the validator could not be
 * run at all. Null is deliberately the "say nothing" answer: this is a
 * DIAGNOSIS of an update that has already failed, so a validator we could not
 * reach must never invent a cause of its own — a half-installed core whose
 * node engine is wrong exits non-zero here too, and calling that a bad config
 * would be a false failure over a config that is fine.
 */
async function getOpenclawConfigRefusal(): Promise<string | null> {
  const verdict = await askCoreToValidateConfig();
  // EXIT 0 IS ACCEPTANCE, and it is answered without reading the payload — the
  // behaviour this function has had since TASK-737 and the one the boot script
  // is being aligned to, not away from.
  if (!verdict || verdict.accepted || !verdict.payload) return null;
  const { valid, issues } = verdict.payload as { valid?: unknown; issues?: unknown };
  if (valid !== false) return null;
  const reasons = (Array.isArray(issues) ? issues : [])
    .map((issue) => {
      const { path: at, message } = (issue ?? {}) as { path?: unknown; message?: unknown };
      return [at, message].filter((part) => typeof part === "string" && part).join(": ");
    })
    .filter(Boolean);
  return reasons.length > 0 ? reasons.join("; ") : "the core gave no reason";
}

async function setGatewayMaintenanceMask(masked: boolean): Promise<void> {
  const options = { timeout: 30_000, maxBuffer: 1024 * 1024 };
  if (masked) {
    await execFile(
      "/usr/bin/sudo",
      ["-n", "/usr/local/libexec/clawbox/clawbox-gateway-maintenance.sh", "enter"],
      options,
    );
    return;
  }
  await execFile(
    "/usr/bin/sudo",
    ["-n", "/usr/local/libexec/clawbox/clawbox-gateway-maintenance.sh", "leave"],
    options,
  );
}

const GATEWAY_STOP_CLIENT_MS = 30_000;
const GATEWAY_STOP_UNCLEAN = "gateway-stop-unclean";
// How many times the stop is asked for while other jobs keep replacing it. Each
// ask first waits out the job that replaced the last one (up to the settle
// budget, UNIT_JOB_SETTLE_BUDGET_MS — a job still queued past it is a start
// the guard is there to refuse, and the next stop takes its place), so this
// counts whole rounds of a competing restarter, not tries in a second.
const GATEWAY_STOP_ATTEMPTS = 3;

async function stopGatewayForMaintenance(): Promise<void> {
  // Read before the stop so an earlier crash's result is not blamed on it.
  const before = await readUnitState("clawbox-gateway.service").catch(() => null);
  const stop = await stopGatewayUnit();
  if (stop.kind === "in-flight") {
    throw new Error(`clawbox-gateway was still stopping ${Math.round(stop.waitedMs / 1000)}s after it was asked to — not starting maintenance beside it`);
  }
  if (stop.kind === "settled" && stop.state.activeState === "active") {
    throw new Error(`clawbox-gateway did not stop: it is ${describeUnitState(stop.state)}`);
  }
  // Judged only over a unit that was up: one crash-looping in auto-restart
  // already carries a failed result the stop did not cause.
  if (before?.activeState === "active") await warnIfGatewayStopUnclean(stop);
}

/**
 * The stop itself, asked again when another job REPLACED it (TASK-2200).
 *
 * The client's 30 s is not the unit's stop deadline: TimeoutStopSec=330
 * (config/clawbox-gateway.service), and OpenClaw sizes its graceful drain from
 * it, so a clean stop can outlive the client by minutes. That stop is waited
 * for on the unit, never reported as a failure, and never raced: a gateway
 * still draining is a second writer of the state the maintenance step is about
 * to touch.
 *
 * Nor is a stop that LOST to another job a failed one. systemd keeps one job
 * per unit, and a `start` or `restart` queued while the stop runs — the web
 * server's restart after a settings save, a root step's own start, anyone's
 * `systemctl restart` — takes its place: the client prints "Job for
 * clawbox-gateway.service canceled." and exits 1. Thrown as it was, that
 * sentence ended "Applying system fixups" before it ran a single fixup, on a
 * box whose gateway was down a moment later all the same: the maintenance
 * guard is in place before this runs, so the start that won is skipped by its
 * condition once the unit has drained.
 *
 * So the unit decides, never the client. Once the job that replaced the stop
 * has finished, a unit that is down is what the stop was for. One that is up —
 * a start queued before the stop began finds the unit still active and has
 * nothing to skip — is asked to stop again, up to GATEWAY_STOP_ATTEMPTS times,
 * and still up after that is the failure it always was. Any other failure of
 * the stop (a refused sudo, an unknown unit) is thrown untouched, at once.
 */
async function stopGatewayUnit(): Promise<UnitJobOutcome> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runUnitJob("/usr/bin/sudo", ["-n", "/usr/bin/systemctl", "stop", "clawbox-gateway.service"], {
        unit: "clawbox-gateway.service",
        timeoutMs: GATEWAY_STOP_CLIENT_MS,
      });
    } catch (err) {
      if (!unitJobWasCanceled(err, "clawbox-gateway.service")) throw err;
      const after = await waitForUnitJob({
        unit: "clawbox-gateway.service",
        timeoutMs: GATEWAY_STOP_CLIENT_MS,
        pollMs: GATEWAY_WAIT_INTERVAL_MS,
      });
      const state = after.kind === "returned" ? null : after.state;
      const now = state ? describeUnitState(state) : "unreadable";
      if (after.kind === "settled" && unitIsStopped(after.state)) {
        console.log(
          `[Updater] another job for clawbox-gateway replaced the update's stop; the unit ended ${now}, which is what the stop was for`,
        );
        // Read afresh by the caller's checks, which is the state just judged.
        return { kind: "returned" };
      }
      if (attempt >= GATEWAY_STOP_ATTEMPTS) {
        throw new Error(
          `clawbox-gateway did not stop: another start or restart of the unit canceled the update's stop ${attempt} times, and it is ${now}`,
        );
      }
      console.warn(
        `[Updater] another job for clawbox-gateway canceled the update's stop and the unit is ${now}; asking again (${attempt + 1}/${GATEWAY_STOP_ATTEMPTS})`,
      );
    }
  }
}

/**
 * Say so on the update's own result when the update stopped a running gateway
 * and it did not go quietly: the unit ended failed or with a result other than
 * success — `Gateway shutdown did not complete cleanly`, exit 1, is how a box
 * with a dead chat after an update began (TASK-2153), and `timeout` is
 * systemd's SIGKILL at the unit's 330 s. A clean drain that merely outlived the
 * 30 s client is not that, however long it took. The update carries on — the
 * gateway is down either way — but this was only in the journal, and it is the
 * first line anyone diagnosing what came next needs. Never throws.
 */
async function warnIfGatewayStopUnclean(stop: Exclude<UnitJobOutcome, { kind: "in-flight" }>): Promise<void> {
  try {
    const state = stop.kind === "settled" ? stop.state : await readUnitState("clawbox-gateway.service");
    if (state === null) return;
    const failed = state.activeState === "failed" || (state.result !== "" && state.result !== "success");
    if (!failed) return;
    const took = stop.kind === "settled"
      ? ` after about ${Math.round((GATEWAY_STOP_CLIENT_MS + stop.waitedMs) / 1000)}s`
      : "";
    warnUpdate(
      GATEWAY_STOP_UNCLEAN,
      `The OpenClaw gateway running before the update did not shut down cleanly when the update stopped it${took} `
        + `(clawbox-gateway.service ended ${describeUnitState(state)}). `
        + "The update carried on; if the chat does not answer after it, restart the device.",
    );
    await persistWarnings();
  } catch (err) {
    console.warn("[Updater] could not record how the gateway stopped:", err instanceof Error ? err.message : err);
  }
}

async function removeGatewayMaintenanceMask(): Promise<void> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await setGatewayMaintenanceMask(false);
      return;
    } catch (err) {
      lastError = err;
      if (attempt < 3) await delay(250);
    }
  }
  throw lastError;
}

/**
 * Let a gateway that is still in its ExecStartPre finish it before it is
 * stopped. Called with the runtime mask already in place: a masked unit
 * cannot be started again, so nothing can enter `start-pre` behind this
 * wait — checked, then masked, would leave that gap open.
 *
 * WHY. clawbox-gateway.service and clawbox-setup.service start together at
 * boot, and gateway-pre-start.sh can spend minutes in a plugin install on a
 * cold box. The second half of an update is resumed from boot now, and its
 * first act is to quiesce the gateway: `systemctl stop` on a unit in
 * `start-pre` kills the pre-start halfway through the same migration that
 * ensureGatewayHealthy budgets 600 s for precisely so it is never killed.
 * `start-pre` is the only sub-state that matters — `auto-restart` is also
 * `activating` but nothing runs in it, and Type=simple leaves `start` at once.
 *
 * A query that fails says nothing about the pre-start, so it is asked again:
 * stopping on an unanswered query would kill the very migration this wait
 * protects. A unit that cannot be seen out of `start-pre` by the ceiling is
 * left running and the step fails instead.
 */
async function waitForGatewayPreStart(): Promise<void> {
  // Monotonic, as systemd counts the TimeoutStartSec this mirrors: this wait
  // runs at boot, when timesyncd steps the clock of a box with no RTC (half a
  // day after a night off), and on `Date.now()` that step ended it at once and
  // failed a healthy update.
  // The unit's own TimeoutStartSec, not the shipped 600 s: a pending memory-index
  // rebuild keeps a pre-start that began before this update claimed the box
  // running for up to 25 min under the 30 min the unit allows it, and a 600 s
  // wait failed the update in the middle of it.
  const deadline = monotonicNow() + await gatewayStartBudgetMs();
  let announced = false;
  while (monotonicNow() < deadline) {
    let subState: string | null = null;
    try {
      const { stdout } = await execFile(
        "/usr/bin/systemctl",
        ["show", "clawbox-gateway.service", "-p", "SubState", "--value"],
        { timeout: 10_000 },
      );
      subState = stdout.trim();
    } catch {
      // Unanswered is not "finished": a query that times out under a cold
      // box's load says nothing about the pre-start. Ask again.
    }
    if (subState !== null && subState !== "start-pre") return;
    if (!announced) {
      announced = true;
      console.log("[Updater] waiting for clawbox-gateway to finish its pre-start before stopping it");
    }
    // Never sleep past the ceiling: the gateway is masked while this waits.
    await delay(Math.min(GATEWAY_WAIT_INTERVAL_MS, Math.max(0, deadline - monotonicNow())));
  }
  // systemd's own TimeoutStartSec has killed any pre-start by now, so this is
  // a unit whose state could not be confirmed for its whole start budget. Leave it alone:
  // the step fails and the mask is lifted, the gateway is not stopped.
  throw new Error("clawbox-gateway did not leave its pre-start within the unit's ceiling — not stopping it");
}

/**
 * And a gateway out of its pre-start can still be starting: Type=simple goes
 * straight to `running`, and the core runs its startup sidecars and channels
 * for half a minute after. A stop in that window waits out the unit's whole
 * TimeoutStopSec (see `waitForGatewayStartBeforeStop`), and both callers that
 * matter land in it by construction: post_update quiesces a gateway the build
 * or the boot has just started, and the after-update plugin repair one that
 * has just come back. Masked first for the reason waitForGatewayPreStart
 * gives. Never a failure: a start that does not finish in time is stopped
 * anyway, as it always was.
 */
async function letGatewayFinishStarting(): Promise<void> {
  const began = monotonicNow();
  const outcome = await waitForGatewayStartBeforeStop({
    onHold: (_waitedMs, first) => {
      if (first) console.log("[Updater] clawbox-gateway is still starting; letting it finish before stopping it");
    },
  });
  if (outcome === "not-starting") return;
  const waited = formatWaited(monotonicNow() - began);
  const said = {
    settled: `clawbox-gateway finished starting; stopping it after ${waited}`,
    gone: `clawbox-gateway stopped running during the ${waited} wait for its start`,
    "timed-out": `clawbox-gateway had not finished starting after ${waited}; stopping it anyway`,
  } as const;
  console.log(`[Updater] ${said[outcome]}`);
}

/**
 * Keep systemd from starting the gateway while an OpenClaw writer is active.
 * A root-owned runtime drop-in condition works even for /etc units, unlike
 * a /run unit mask (TASK-789). The guard comes before stop so a root update step cannot race the stop with its
 * own restart, and before the pre-start wait so no new activation can slip
 * into `start-pre` behind it. The runtime guard is always removed, including
 * failure paths.
 */
async function withGatewayQuiesced<T>(operation: () => Promise<T>): Promise<T> {
  if (gatewayIsAbsent()) return operation();

  let masked = false;
  let outcome!: { ok: true; value: T } | { ok: false; error: unknown };
  try {
    masked = true;
    await setGatewayMaintenanceMask(true);
    await waitForGatewayPreStart();
    await letGatewayFinishStarting();
    await stopGatewayForMaintenance();
    outcome = { ok: true, value: await operation() };
  } catch (err) {
    outcome = { ok: false, error: err };
  }

  let cleanupFailed = false;
  let cleanupError: unknown;
  if (masked) {
    try {
      await removeGatewayMaintenanceMask();
    } catch (unmaskErr) {
      cleanupFailed = true;
      cleanupError = unmaskErr;
      console.error(
        "[Updater] Failed to remove the gateway maintenance mask:",
        unmaskErr instanceof Error ? unmaskErr.message : unmaskErr,
      );
    }
  }

  // Preserve the operation's real error when both failed. If cleanup is the
  // only failure, surface it: success would leave the gateway masked to reboot.
  if (!outcome.ok) throw outcome.error;
  if (cleanupFailed) throw cleanupError;
  return outcome.value;
}

/**
 * Every plugin id the pre-start says it put back, normalised.
 *
 * The script prints `  <id> plugin payload reinstalled (<spec>)` for each one.
 * Reading its own report is what stops this file re-issuing the identical npm
 * install a moment later for a package that is already back on disk.
 */
function pluginPayloadsRepairedByPreStart(preStartOutput: string): Set<string> {
  const repaired = new Set<string>();
  const re = /^\s*(\S+) plugin payload reinstalled \(/gim;
  for (const match of preStartOutput.matchAll(re)) {
    repaired.add(normalizeManagedPluginId(match[1]));
  }
  return repaired;
}

/**
 * How long the pre-start may run outside the unit: the unit's 600 s
 * TimeoutStartSec with a little process overhead. Also what the owner is told
 * when the updater stopped it.
 */
const PRE_START_OUTSIDE_UNIT_TIMEOUT_MS = 650_000;

/** Run the newly checked-out pre-start repair while the gateway is stopped. */
async function runCurrentGatewayPreStart(): Promise<string> {
  if (!existsSync(CURRENT_GATEWAY_PRE_START)) return "";
  const { home, openclawHome } = openclawTreePaths();
  // Never `OPENCLAW_HOME` in a child's environment. ClawBox reads that name as
  // the .openclaw directory; the OpenClaw CLI reads it as the ACCOUNT home and
  // puts its tree at `$OPENCLAW_HOME/.openclaw`. Exported here it made every
  // `openclaw` the pre-start (and the embeddings script it detaches) ran write
  // a second config under ~/.openclaw/.openclaw/ and report success, while the
  // real file stayed half-switched (2026-09-04). The pre-start reads
  // CLAWBOX_OPENCLAW_HOME instead, and the two canonical CLI overrides pin
  // every child to the real tree even if some ancestor set the misread name.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    CLAWBOX_HOME_DIR: home,
    CLAWBOX_ROOT: PROJECT_DIR,
    CLAWBOX_OPENCLAW_HOME: openclawHome,
    OPENCLAW_STATE_DIR: openclawHome,
    OPENCLAW_CONFIG_PATH: path.join(openclawHome, "openclaw.json"),
    // This run starts no gateway (the unit's next start runs the pre-start
    // again), so its start-guard record must not become the "previous start"
    // that start proves itself against: it would re-run every full check
    // behind a false "did not reach gateway ready". An explicit marker, since
    // INVOCATION_ID here is the web server's own unit's.
    CLAWBOX_PRESTART_OUTSIDE_UNIT: "1",
  };
  delete env.OPENCLAW_HOME;
  let result: { stdout: string; stderr: string };
  try {
    result = await execFile("/bin/bash", [CURRENT_GATEWAY_PRE_START], {
      // Killing this halfway through a plugin migration recreates the lock race
      // this maintenance path exists to avoid.
      timeout: PRE_START_OUTSIDE_UNIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env,
    });
  } catch (err) {
    // The owner reads ONE bounded, redacted line: node's message is
    // `Command failed: …` and every byte of stderr (up to maxBuffer), unredacted.
    // Everything the script printed goes to this process's journal, tagged and
    // bounded; node's error rides as the cause, unchanged.
    logPreStartOutput("failed", err);
    throw new Error(describePreStartFailure(err), { cause: err });
  }
  logPreStartOutput("succeeded", result);
  // Read whole and unredacted: only the logged copy is cut and redacted.
  return result.stdout ?? "";
}

/**
 * The log is a record of the run, never part of its outcome: a fault here must
 * not fail a pre-start that succeeded, nor stand in for the error of one that
 * failed (the step error the owner reads is built from that error).
 */
function logPreStartOutput(outcome: "succeeded" | "failed", output: unknown): void {
  try {
    const detail = (output ?? {}) as { stdout?: unknown; stderr?: unknown; code?: unknown; killed?: unknown; signal?: unknown };
    if (outcome === "succeeded") {
      console.log(describePreStartOutput("succeeded", detail));
      return;
    }
    console.error(describePreStartOutput(`failed (${describePreStartExit(detail)})`, detail));
  } catch (logErr) {
    try {
      console.warn("[Updater] pre-start (outside the unit): its output could not be logged:",
        logErr instanceof Error ? logErr.message : String(logErr));
    } catch {
      // Nothing left to tell it to; the run's own outcome stands.
    }
  }
}

type PreStartRejection = {
  stdout?: unknown; stderr?: unknown; code?: unknown; killed?: unknown; signal?: unknown; syscall?: unknown;
};

/** node's string code when it could not spawn the script at all (`syscall` "spawn …"). */
function preStartSpawnFailure(detail: PreStartRejection): string | null {
  return typeof detail.code === "string" && typeof detail.syscall === "string" && detail.syscall.startsWith("spawn")
    ? detail.code
    : null;
}

/**
 * How the pre-start outside the unit ended, for its log header and its step
 * error. The updater's own limit is told apart by `killed` (node sets it only
 * for a kill it sent), never by the signal: node closes the pipes before that
 * kill, so a script whose EXIT trap prints dies of SIGPIPE instead. Not
 * `clientTimedOut`, which also requires a signal: a child that handles the
 * SIGTERM and exits with its own code was stopped by this limit all the same.
 */
export function describePreStartExit(detail: PreStartRejection): string {
  // node's string code: a spawn that failed, where the script never ran, or a
  // maxBuffer overflow, worded as the log always had it.
  const notStarted = preStartSpawnFailure(detail);
  if (notStarted) return `could not be started: ${notStarted}`;
  if (typeof detail.code === "string") return detail.code;
  const signal = typeof detail.signal === "string" ? detail.signal : null;
  if (detail.killed === true) {
    const limit = `stopped at the updater's ${Math.round(PRE_START_OUTSIDE_UNIT_TIMEOUT_MS / 1000)} s limit`;
    return signal ? `${limit}, signal ${signal}` : limit;
  }
  if (signal) return `killed by ${signal} from outside the updater`;
  if (typeof detail.code === "number") return `exit ${detail.code}`;
  return "no exit code";
}

/** The EXIT trap's closing line, printed last on every exit that runs it. */
const PRE_START_TOTAL_LINE = /^Timing: pre-start total \d+ ms/;
/** The line each step closes with (clawbox_step_mark). */
const PRE_START_STEP_LINE = /^Timing: (.+) \d+ ms$/;
const PRE_START_STEP_NAME_MAX_CHARS = 80;
const PRE_START_FAILURE_MAX_CHARS = 500;

function cutWithEllipsis(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Non-empty trimmed lines, redacted as a whole first so a cut cannot part a key from its value. */
function redactedLines(text: unknown): string[] {
  if (typeof text !== "string") return [];
  return redactCredentialShapes(text).split("\n").map((line) => line.trim()).filter(Boolean);
}

/**
 * The step error for a pre-start that failed outside the unit: one line, never
 * node's `Command failed: …` with all of stderr. It names how the script ended
 * and where, read from its Timing lines: the step line just before the trap's
 * total line is the step that was open when it stopped; with no total line (a
 * kill the trap did not survive) the newest step line is the last one that
 * finished. Only an exit the script made itself gets its last error output
 * quoted, and never as the cause: this script's `ERROR:` lines are not all
 * fatal, and a killed script never reached its own error branch.
 */
export function describePreStartFailure(err: unknown): string {
  try {
    const detail = (err ?? {}) as PreStartRejection;
    const notStarted = preStartSpawnFailure(detail);
    let sentence = notStarted
      ? `The gateway pre-start could not be started (${notStarted})`
      : `The gateway pre-start failed (${describePreStartExit(detail)})`;
    const stdout = redactedLines(detail.stdout);
    const total = stdout.findLastIndex((line) => PRE_START_TOTAL_LINE.test(line));
    const stepLine = total >= 0 ? stdout[total - 1] : stdout.findLast((line) => PRE_START_STEP_LINE.test(line));
    const step = PRE_START_STEP_LINE.exec(stepLine ?? "");
    if (step) {
      sentence += ` ${total >= 0 ? "in" : "after"} "${cutWithEllipsis(step[1], PRE_START_STEP_NAME_MAX_CHARS)}"`;
    }
    const exitedOnItsOwn = typeof detail.code === "number" && detail.killed !== true
      && typeof detail.signal !== "string";
    const lastError = exitedOnItsOwn
      ? redactedLines(detail.stderr).findLast((line) => !line.startsWith("Command failed:"))
      : undefined;
    sentence = lastError
      ? `${sentence}; last error output: ${cutWithEllipsis(lastError, STEP_WARNING_MAX_CHARS)}`
      : `${sentence}.`;
    return cutWithEllipsis(sentence, PRE_START_FAILURE_MAX_CHARS - 1);
  } catch {
    return "The gateway pre-start failed.";
  }
}

/** Per stream: a reuse run's 5-20 lines whole, a full run's tail. */
const PRE_START_LOG_MAX_LINES = 200;
const PRE_START_LOG_MAX_CHARS = 16 * 1024;

/**
 * What the pre-start printed OUTSIDE the gateway unit, for this process's
 * journal (clawbox-setup's) — the only record of that run, which the in-unit
 * starts get from clawbox-gateway.service. Every line is tagged, never under
 * the gateway's unit or identifier: the readers that diagnose a dead gateway
 * from its journal must not take these lines for a start's.
 *
 * Redacted by shape BEFORE the cut, so a cut cannot part a `token=` from its
 * value. Whole lines from the end: on stdout the last is the script's
 * "Timing: pre-start total" reuse summary, which survives any bound.
 */
function describePreStartOutput(outcome: string, output: { stdout?: unknown; stderr?: unknown }): string {
  const tag = "[Updater] pre-start (outside the unit)";
  const lines = [`${tag} ${outcome}`];
  for (const stream of ["stdout", "stderr"] as const) {
    const text = output[stream];
    if (typeof text !== "string" || text.trim() === "") continue;
    const label = stream === "stdout" ? `${tag}:` : `${tag} stderr:`;
    const all = redactCredentialShapes(text).trimEnd().split("\n");
    let start = all.length - 1;
    let chars = all[start].length;
    while (
      start > 0
      && all.length - start < PRE_START_LOG_MAX_LINES
      && chars + all[start - 1].length + 1 <= PRE_START_LOG_MAX_CHARS
    ) {
      start -= 1;
      chars += all[start].length + 1;
    }
    if (start > 0) lines.push(`${label} … ${start} earlier line${start === 1 ? "" : "s"} dropped`);
    for (const line of all.slice(start)) {
      // Only the last line can be over the bound on its own; already redacted, so safe to cut.
      const kept = line.length > PRE_START_LOG_MAX_CHARS ? `…${line.slice(-PRE_START_LOG_MAX_CHARS)}` : line;
      lines.push(`${label} ${kept}`);
    }
  }
  return lines.join("\n");
}

/**
 * The plugins ClawBox installs, and may therefore consent for.
 *
 * The whitelist is the point. Consenting on the owner's behalf is only
 * defensible for a package ClawBox chose, pinned and installed — codex and the
 * DeepSeek provider from `scripts/gateway-pre-start.sh`, discord and whatsapp
 * from `openclaw-channels.ts` when the owner asked for that channel in
 * Settings, and `clawbox-email-directives`, which is ClawBox's own plugin
 * copied out of the checkout. A plugin the owner installed from the Terminal
 * has an owner who can answer for it, and the updater must not answer in his
 * place — which is also why this is not `openclaw update repair
 * --accept-capabilities`, the harness's own command for this recovery: that one
 * consents for everything blocked, including his.
 */
const CLAWBOX_MANAGED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  // The ones `scripts/gateway-pre-start.sh` installs and owns the repair for.
  "codex",
  "deepseek",
  "clawbox-email-directives",
  // …and every channel the Settings panel can install, read from the map it
  // installs from rather than copied: a channel added there and forgotten here
  // would be classified as the OWNER's plugin and logged as one ClawBox may
  // not answer for, over a package ClawBox itself put on the box.
  ...Object.keys(OFFICIAL_CHANNEL_PLUGINS),
]);

/**
 * The npm package behind each managed plugin whose payload this file may
 * reinstall, keyed by the normalised plugin id.
 *
 * Only the plugins that are an npm `<package>@<version>` spec, because that is
 * what the repair is: the core generation is what orphaned the payload, so the
 * replacement has to be built for the core now on the box.
 * `OFFICIAL_CHANNEL_PLUGINS` is the same map the Settings panel installs from,
 * imported rather than copied — a second list here would be one more place to
 * forget when a channel is added.
 *
 * The two managed plugins deliberately absent are absent for their SHAPE, not
 * for who repairs them: `deepseek` is a ClawHub spec (`clawhub:@openclaw/…`)
 * and `clawbox-email-directives` is copied out of the checkout, so an
 * `@openclaw/<id>@<version>` guess would fetch a package that is not the
 * plugin. `scripts/gateway-pre-start.sh` owns both, and
 * `runCurrentGatewayPreStart()` has just run it.
 */
const MANAGED_PLUGIN_NPM_PACKAGES: ReadonlyMap<string, string> = new Map([
  ["codex", "@openclaw/codex"],
  ...Object.entries(OFFICIAL_CHANNEL_PLUGINS),
]);

/**
 * `@openclaw/discord` and `openclaw-discord` are the same plugin as `discord`.
 *
 * The core names its own normalised plugin id in the refusal, which on a
 * measured box is the bare one — but `ensureChannelPlugin` already handles a
 * registry that calls the Discord plugin `openclaw-discord`
 * (`openclaw-channels.ts`, and a test pins it), so the membership test must not
 * be the thing that decides a box gets no repair.
 */
function normalizeManagedPluginId(id: string): string {
  return id.replace(/^@openclaw\//, "").replace(/^openclaw-/, "");
}

/** Every plugin a refusal of one shape in this journal names, split by who owns it. */
function pluginsNamedInRefusals(
  journal: string,
  pattern: RegExp,
): { managed: string[]; unmanaged: string[] } {
  // A GLOBAL copy of the shared pattern, built here so the shared one keeps a
  // stable `lastIndex` for its `.test()` callers. Reading only the FIRST match
  // was a live dead end: the journal tail spans the whole boot (`-b`) and the
  // gateway restarts several times during an update, so a stale `codex` line
  // ahead of a live `discord` one had the repair fix codex while
  // `getGatewayFailureDetail` — which scans in REVERSE — handed the owner the
  // discord sentence.
  const namesRe = new RegExp(pattern.source, "gi");
  // KEYED by the normalised id, VALUED by the first raw id seen for it. One
  // boot's journal can name the same plugin twice under different spellings —
  // `codex` from one start, `@openclaw/codex` from another — and a set of raw
  // ids would then repair it twice, giving the pinned force-install two
  // separate six-minute budgets back to back on a Jetson. The repair runs
  // under the raw name because that is what the registry answers to.
  const managed = new Map<string, string>();
  const unmanaged = new Map<string, string>();
  for (const match of journal.matchAll(namesRe)) {
    const id = match[1];
    const key = normalizeManagedPluginId(id);
    const bucket = CLAWBOX_MANAGED_PLUGIN_IDS.has(key) ? managed : unmanaged;
    if (!bucket.has(key)) bucket.set(key, id);
  }
  return { managed: [...managed.values()], unmanaged: [...unmanaged.values()] };
}

/**
 * Respect an owner-disabled plugin even if the journal still mentions it.
 *
 * The sibling of `codexCapabilityRepairIsAllowed`, and needed for the same
 * reason. `plugins enable` is not a consent-only verb — it writes
 * `plugins.entries.<id>.enabled = true` — and the journal tail is the whole
 * boot, captured BEFORE the pre-start runs. So an owner who opened the Terminal
 * and ran `openclaw plugins disable discord` to get his box back would have had
 * the channel switched on again, with consent granted in his name, by the very
 * next update. Explicitly `false` is the only answer that stops the repair;
 * absent or unreadable is not an opt-out.
 */
async function pluginConsentRepairIsAllowed(pluginId: string): Promise<boolean> {
  const cfg = await readOpenclawConfigForRepair();
  if (!cfg) return true;
  const plugins = cfg.plugins && typeof cfg.plugins === "object"
    ? cfg.plugins as Record<string, unknown>
    : {};
  const entries = plugins.entries && typeof plugins.entries === "object"
    ? plugins.entries as Record<string, unknown>
    : {};
  // Matched on the NORMALISED id, not the literal one. The journal names the
  // core's own plugin id while `plugins.entries` can be keyed under the alias
  // `ensureChannelPlugin` writes (`openclaw-discord`), and a lookup that missed
  // the alias would read an owner's explicit `enabled: false` as "no opinion"
  // and switch his channel back on.
  const wanted = normalizeManagedPluginId(pluginId);
  const switchedOff = Object.entries(entries).some(([key, entry]) =>
    normalizeManagedPluginId(key) === wanted
    && !!entry
    && typeof entry === "object"
    && (entry as Record<string, unknown>).enabled === false,
  );
  if (!switchedOff) return true;
  // …UNLESS CLAWBOX SWITCHED IT OFF ITSELF (TASK-606). The boot script now
  // writes the same `enabled: false` when it cannot consent a plugin, so the
  // gateway can start — and from here that is indistinguishable from a person
  // running `openclaw plugins disable discord`. Without this the repair TASK-603
  // built for exactly the 2026-09-01 Discord outage would skip the plugin for
  // ever, on the grounds that the box had disabled it a boot earlier.
  //
  // `plugin-repair.json` is the only thing on the device that knows the
  // difference: a row with `disabled: true` for this plugin is ClawBox's own
  // switch-off, and the repair must still run.
  return await clawboxSwitchedPluginOff(wanted);
}

/**
 * True when `data/plugin-repair.json` says ClawBox switched this plugin off.
 *
 * `canonicalPluginId` on BOTH sides, which is the same rule `clawboxDisabledEntryId`
 * and `clearPluginRepair` use. `normalizeManagedPluginId` strips only the two
 * prefixes, so a row filed as `@openclaw/deepseek-provider` was found by one
 * marker reader and not the other. Not reachable with ClawBox's own writers —
 * the deepseek block marks the literal `deepseek` — but two ids for one file is
 * how the alias bug this card already fixed got in.
 */
async function clawboxSwitchedPluginOff(pluginId: string): Promise<boolean> {
  try {
    const wanted = canonicalPluginId(pluginId);
    const repairs = await readPluginRepairs();
    return Object.values(repairs).some(
      (row) => canonicalPluginId(row.id) === wanted && row.disabled,
    );
  } catch {
    // An unreadable marker is not consent: fall back to respecting the config,
    // which is the pre-TASK-606 behaviour.
    return false;
  }
}

/**
 * `plugin not installed: <id>` — the core's own warning, and the only thing on
 * the box that can tell "this plugin's package is not here" from "this
 * plugin's reviewed capability surface is stale".
 *
 * Both states refuse gateway readiness, and the GATEWAY names them the same
 * way: `Plugin "<id>" requires capability consent`. They need opposite repairs.
 * `plugins enable` answers a stale surface; against a package that was never
 * installed it answers "Plugin not found", which is how the incident box stayed
 * dark through a repair that had already run.
 */
const CORE_PLUGIN_NOT_INSTALLED_RE = /plugin not installed\b/i;
/** The package the core itself names in that warning, for the owner's Retry. */
const CORE_PLUGIN_INSTALL_SPEC_RE = /openclaw\s+plugins\s+install\s+(\S+)/i;
/**
 * …and what a package spec may look like before it is written down.
 *
 * The capture above is `\S+` against a sentence, so a reworded core — one that
 * ends the line with a backtick, a full stop or a closing quote — would hand
 * the Retry an argv the registry cannot resolve, and the owner would meet a
 * 502 on a button that can never work. A spec this does not recognise is
 * dropped rather than guessed at: the row still goes up with the core's own
 * sentence on it, and the Retry answers `no_spec` instead of running something
 * shaped like a command.
 */
const NPM_PACKAGE_SPEC_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9][A-Za-z0-9._+-]*)?$/;
/** `plugins.entries.<id>` — the warning's `path`, which is the CONFIG's key. */
const CORE_PLUGIN_WARNING_PATH_RE = /^plugins\.entries\.(.+)$/;

interface CoreMissingPlugin {
  /** The key as `plugins.entries` carries it — what `config set` addresses. */
  configuredId: string;
  /** The core's own sentence, shown to the owner unchanged. */
  reason: string;
  /** `@openclaw/<pkg>` when the core named one, else "". */
  spec: string;
}

/**
 * Which of these plugin ids the core says have no package on the box.
 *
 * HARNESS FIRST. `openclaw config validate --json` is the core's own detector
 * and it already existed; nothing here re-derives it, and no list of "plugins
 * OpenClaw 2 stopped bundling" is kept in this repo, which would be a second
 * and staler copy of the core's bundle manifest. Measured on 2026.8.1
 * (2026-09-06, throwaway OPENCLAW_HOME):
 *
 *     {"valid":true,"path":"…","warnings":[
 *       {"path":"plugins.entries.byteplus",
 *        "message":"plugin not installed: byteplus — install the official
 *                   external plugin with: openclaw plugins install
 *                   @openclaw/byteplus-provider"}]}
 *
 * Keyed by the NORMALISED id so the caller can match it against the id the
 * gateway's refusal named, which need not be the config's spelling.
 *
 * Asked once, and only for a box whose gateway has already refused readiness
 * over a plugin ClawBox does not manage — a healthy update never pays for it.
 */
async function coreReportedMissingPlugins(): Promise<Map<string, CoreMissingPlugin> | null> {
  const payload = (await askCoreToValidateConfig())?.payload;
  // NULL, not an empty map. "The core could not be asked" and "the core
  // answered and named none of them" are different facts and the caller says
  // different things about them — an empty map here would put the sentence
  // "the core knows this plugin's package" in the update log of a box whose
  // validator never ran.
  if (!payload) return null;
  const found = new Map<string, CoreMissingPlugin>();
  // Read on BOTH exits. The measured shape is `valid: true` with exit 0 — an
  // entry with no package behind it is a warning, not a refusal — but a config
  // that is refused for some other reason carries the same warnings, and a box
  // in that state is exactly one that must not stay dark over a second cause.
  const warnings = Array.isArray(payload.warnings) ? payload.warnings : [];
  for (const warning of warnings) {
    const { path: at, message } = (warning ?? {}) as { path?: unknown; message?: unknown };
    if (typeof message !== "string" || !CORE_PLUGIN_NOT_INSTALLED_RE.test(message)) continue;
    const configuredId = typeof at === "string"
      ? (CORE_PLUGIN_WARNING_PATH_RE.exec(at)?.[1] ?? "")
      : "";
    if (!configuredId) continue;
    // `canonicalPluginId`, the rule every other reader of this marker uses —
    // it strips the `-provider` suffix as well as the two prefixes. Matching
    // on `normalizeManagedPluginId` here and `canonicalPluginId` everywhere
    // else meant a config key of `@openclaw/foo-provider` and a refusal naming
    // `foo` did not meet, and the box stayed dark. `deepseek` is filed exactly
    // that way, which is why the canonical rule exists at all.
    const spec = CORE_PLUGIN_INSTALL_SPEC_RE.exec(message)?.[1] ?? "";
    found.set(canonicalPluginId(configuredId), {
      configuredId,
      reason: message,
      spec: NPM_PACKAGE_SPEC_RE.test(spec) ? spec : "",
    });
  }
  return found;
}

/**
 * Is this entry SWITCHED OFF, by the core's own rule?
 *
 * `enabled === false` and nothing else. An entry with no `enabled` key at all
 * is ACTIVE on 2026.8.1 — `resolvePluginActivationDecisionShared` short-circuits
 * only on an explicit `false` and otherwise falls through to its default
 * decision — so reading "off" from a missing key would skip exactly the entries
 * a provider-config flow writes (`{ "config": { … } }`, no `enabled`), leave
 * the gateway refusing readiness over them and say nothing. The same rule
 * `pluginConsentRepairIsAllowed` already applies one function away: absent or
 * unreadable is not an opt-out.
 *
 * Deliberately NOT `pluginEntryEnabled`, whose strict `=== true` belongs to its
 * own caller — the post-`plugins enable` read-back, where "we could not read
 * the config" must answer "not proved" and keep the badge.
 *
 * A config that cannot be read answers FALSE here, and that is right for both
 * uses: as the guard it means "try the switch-off" (the core has just told us
 * the entry is there), and as the read-back it means "this is not proved", so
 * the row says the write did not land rather than claiming it did.
 */
async function pluginEntryExplicitlyDisabled(configuredId: string): Promise<boolean> {
  const cfg = await readOpenclawConfigForRepair();
  if (!cfg) return false;
  const plugins = cfg.plugins && typeof cfg.plugins === "object"
    ? cfg.plugins as Record<string, unknown>
    : {};
  const entries = plugins.entries && typeof plugins.entries === "object"
    ? plugins.entries as Record<string, unknown>
    : {};
  const entry = entries[configuredId];
  return !!entry && typeof entry === "object"
    && (entry as Record<string, unknown>).enabled === false;
}

/**
 * Switch the stranded entries off through the REPO's own config writer.
 *
 * `runOpenclawConfigSetBatch` rather than a bare spawn, and not for tidiness:
 * it is the writer this repo already owns for this exact key (the Retry route
 * writes `plugins.entries["<id>"].enabled` with it). It retries
 * `ConfigMutationConflictError` — whose own doc names back-to-back `config set`
 * calls as the trigger, which is precisely what eleven stranded entries would
 * otherwise be — it settles a write killed at its deadline against the config
 * on disk, and the batch form spends ONE CLI cold start instead of eleven.
 * That last part is downtime: this runs inside `withGatewayQuiesced`, with the
 * gateway stopped, so ~12 s and ~2 minutes are the same difference to the owner.
 *
 * The batch is ATOMIC, which is the one thing that could make it worse than
 * the loop: one entry the CLI refuses would take the other ten down with it and
 * leave the box dark. So a failed batch falls back to one write per entry, and
 * a single entry that cannot be written costs only itself.
 *
 * `openclawChildEnv()` is passed through, and its `delete OPENCLAW_HOME` does
 * NOT survive `spawnOpenclaw`'s own `{ HOME, ...process.env, ...options.env }`
 * merge — an inherited `OPENCLAW_HOME` is re-admitted. That is harmless here
 * for the reason `runCurrentGatewayPreStart` gives: `OPENCLAW_STATE_DIR` and
 * `OPENCLAW_CONFIG_PATH` are the two canonical CLI overrides and they pin the
 * child to the real tree whatever else is set.
 */
async function switchOffStrandedEntries(entries: readonly CoreMissingPlugin[]): Promise<void> {
  const writes = entries.map((entry) =>
    [`plugins.entries["${entry.configuredId}"].enabled`, "false", "--strict-json"]);
  const options = { timeoutMs: 60_000, env: openclawChildEnv() };
  try {
    await runOpenclawConfigSetBatch(writes, options);
    return;
  } catch (err) {
    if (writes.length === 1) {
      console.warn(
        `[Updater] \`config set\` did not complete for "${entries[0].configuredId}"; `
        + "reading the config back anyway:",
        err instanceof Error ? err.message : err,
      );
      return;
    }
    console.warn(
      "[Updater] the batched switch-off of the stranded plugin entries did not complete; "
      + "writing them one at a time so a single refusal cannot keep the rest enabled:",
      err instanceof Error ? err.message : err,
    );
  }
  for (const write of writes) {
    await runOpenclawConfigSet(write, options).catch((err) => {
      console.warn(
        `[Updater] \`config set\` did not complete for ${write[0]}; reading the config back anyway:`,
        err instanceof Error ? err.message : err,
      );
    });
  }
}

/**
 * The entries a core bump stranded: enabled, blocking readiness, and with no
 * package behind them (TASK-738).
 *
 * WHAT THE RULE ACTUALLY IS. Not "an older core bundled it" and not "the owner
 * never asked for it" — neither is knowable here. It is: the gateway's refusal
 * named this plugin, ClawBox does not manage it, and the installed core says it
 * has no package for the entry. Whoever put the entry there, the box cannot
 * load it and cannot report ready while it is on. The blast radius is bounded
 * by the core's own wording: `plugin not installed: <id> — install the official
 * external plugin with …` is emitted only for the OFFICIAL EXTERNAL CATALOG; a
 * genuinely third-party entry gets `plugin not found: <id> (stale config entry
 * ignored…)`, which `CORE_PLUGIN_NOT_INSTALLED_RE` does not match. So what this
 * can switch off is an official plugin — one an older core bundled, or one the
 * owner installed himself and this core bump stranded — and his route back is
 * the row it files, whose Retry runs the core's own install.
 *
 * WHY DISABLE RATHER THAN INSTALL. `plugins install` WITHOUT
 * `--accept-capabilities` leaves the gateway refusing readiness for exactly the
 * same entry, so the install only helps if ClawBox also consents on the owner's
 * behalf for a plugin it neither chose nor pinned — precisely what
 * `CLAWBOX_MANAGED_PLUGIN_IDS` exists to prevent — and eleven npm fetches on a
 * Jetson mid-update is the wrong cost for a provider nobody may use. So the
 * entry is switched off, the box comes back, and the install the core named is
 * offered on a Settings row where the owner's press supplies the consent:
 * `/setup-api/plugins/repair` runs `openclaw plugins install <spec> --force
 * --accept-capabilities`, bounded, with the package the CORE named rather than
 * one guessed from the id.
 *
 * Nothing of the owner's is deleted or overwritten: only `enabled` moves, and
 * an entry that is already explicitly `enabled: false` is not touched at all —
 * the core warns about those too (measured), and writing over one would be
 * answering a question he has already answered.
 */
async function disableStrandedPluginEntries(blockingIds: Iterable<string>): Promise<void> {
  const wanted = new Set<string>();
  for (const id of blockingIds) wanted.add(canonicalPluginId(id));
  if (wanted.size === 0) return;
  const missing = await coreReportedMissingPlugins();
  const stranded: CoreMissingPlugin[] = [];
  for (const key of wanted) {
    // Said out loud in every arm rather than skipped in silence: the update log
    // is where a support session looks for why nothing happened, and each of
    // these means something different.
    if (!missing) {
      console.info(
        `[Updater] "${key}" is blocking gateway readiness and is not a ClawBox-managed plugin; `
        + "the core could not be asked whether its package is even installed — leaving it to its owner",
      );
      continue;
    }
    const entry = missing.get(key);
    if (!entry) {
      console.info(
        `[Updater] "${key}" is blocking gateway readiness and is not a ClawBox-managed plugin — leaving it to its owner`,
      );
      continue;
    }
    if (await pluginEntryExplicitlyDisabled(entry.configuredId)) {
      // ALREADY OFF, and no row is filed for it here. From the config alone
      // this state is indistinguishable from "the owner switched it off
      // himself", and badging his own decision as "needs repair" is the false
      // failure this whole surface exists to avoid. The gap it leaves — a row
      // ClawBox owed and could not write — is closed at the other end instead,
      // by filing the row BEFORE the switch-off.
      console.info(
        `[Updater] "${entry.configuredId}" has no package on this core and is already switched off; leaving it alone`,
      );
      continue;
    }
    stranded.push(entry);
  }
  if (stranded.length === 0) return;
  // THE ROW FIRST, saying nothing has been changed yet. The switch-off is what
  // the owner sees the consequence of, so the record of it must not depend on a
  // write that happens afterwards: a marker write that failed once would
  // otherwise leave the entry off with nothing on screen, and the next pass
  // cannot tell that state from an entry the owner disabled himself. Written
  // again below with what the read-back proved, which is the only field that
  // can still change.
  for (const entry of stranded) await recordMissingPluginRow(entry, false);
  await switchOffStrandedEntries(stranded);
  for (const entry of stranded) {
    // PROVED AGAINST THE FILE, never against an exit code — the same read-back
    // the boot script's own `clawbox_plugin_disable` does, and the reason this
    // is a separate pass: `runOpenclawConfigSetBatch` verifies its own writes,
    // but the per-entry fallback above can leave some landed and some not.
    const disabled = await pluginEntryExplicitlyDisabled(entry.configuredId);
    if (disabled) {
      console.info(
        `[Updater] "${entry.configuredId}" has no package on this core and was blocking gateway readiness; `
        + "switched it off so the gateway can start — Settings shows it as needing repair",
      );
    } else {
      console.warn(
        `[Updater] "${entry.configuredId}" has no package on this core and could not be switched off; `
        + "the gateway may go on refusing readiness until it is repaired",
      );
    }
    // …and updated only when the switch-off landed: the row written above
    // already says `disabled: false`, which is exactly right for an entry this
    // pass could not switch off.
    if (disabled) await recordMissingPluginRow(entry, true);
  }
}

/**
 * File the Settings row for one stranded entry.
 *
 * Never fatal — the gateway coming back outranks the bookkeeping — but never
 * silent either: a row that was not written is a plugin switched off with
 * nothing on screen to say so, and the update log is the only place left to
 * say it.
 *
 * Called twice per entry — once before the switch-off and once after a proved
 * one — so the row exists whatever the second write does. `disabled` is the
 * only field that changes between the two, and it is what tells the Retry
 * whether it has an entry of ClawBox's to switch back on.
 */
async function recordMissingPluginRow(
  entry: CoreMissingPlugin,
  disabled: boolean,
): Promise<void> {
  try {
    await recordPluginRepair({
      id: entry.configuredId,
      stage: "not-installed",
      reason: entry.reason,
      disabled,
      spec: entry.spec,
    });
  } catch (err) {
    console.warn(
      `[Updater] the "${entry.configuredId}" repair record could not be written; `
      + "Settings will show the row as simply not connected:",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Repair every ClawBox-managed plugin a concrete gateway refusal names.
 *
 * WHY THIS IS NOT CODEX-ONLY ANY MORE (TASK-603). The gateway refuses readiness
 * for ANY enabled plugin whose declared capability surface has not been
 * consented to, and it names the plugin in the refusal. Until now this repair
 * matched the literal word `codex`, so a box blocked on `discord` or `whatsapp`
 * — the channel plugins the Settings panel installs — went through the whole
 * recovery untouched and ended at `getGatewayFailureDetail`, which handed the
 * owner the core's own sentence: "rerun with --accept-capabilities". That is
 * advice about a CLI he never ran, over a box that will not come back until
 * somebody runs it for him. This is the tool doing the thing itself.
 *
 * WHY THERE ARE TWO REFUSALS (TASK-602). Consent is the refusal a plugin gets
 * when its package is on disk and its reviewed surface is stale. A CORE UPGRADE
 * produces the other one: plugin payloads live in npm project directories keyed
 * to the core generation, so a bump strands the packages installed under the
 * old one and the core's startup verification refuses over a payload that is
 * not there. `plugins enable` cannot answer that, which is why the outage of
 * 2026-09-01 survived a repair that only knew the consent sentence — the
 * gateway then failed 21 times, systemd gave up, and the owner was left on
 * "Connecting to gateway…" with no route back short of a hand-run CLI.
 *
 * WHY NOT `openclaw update repair --accept-capabilities`, which IS the harness's
 * own post-core convergence and DOES take that flag on the pinned 2026.8.1: it
 * consents for everything blocked, the owner's own plugins included. The
 * whitelist is the point, so ClawBox drives the same underlying verbs per
 * plugin instead. The core runs that convergence itself at startup
 * (`runStartupUpgradeConvergence`), and it is exactly the capability-consent
 * callback it has no way to answer there; the installed bundle exposes no
 * config key and no environment variable for it, only the CLI flag.
 */
interface PluginRepairOptions {
  /**
   * Consent only — no npm install.
   *
   * For the path where the pre-start FAILED: a payload reinstall is up to six
   * minutes per plugin (`gateway_verify` is a `customRun` step, so its
   * `timeoutMs` is unenforced and nothing bounds the total), spent after a
   * pre-start that just died — possibly mid plugin migration, with OpenClaw's
   * five-minute state leases held — and ending in that pre-start's failure
   * anyway. `plugins enable` is local, ~12 s and safe there.
   */
  consentOnly?: boolean;
  /** Normalised ids whose payload the gateway pre-start has already put back. */
  alreadyRepaired?: Iterable<string>;
}

async function repairPluginsBlockingReadiness(
  journal: string,
  options: PluginRepairOptions = {},
): Promise<void> {
  const payload = options.consentOnly
    ? { managed: [], unmanaged: [] }
    : pluginsNamedInRefusals(journal, PLUGIN_PAYLOAD_VERIFICATION_RE);
  const consent = pluginsNamedInRefusals(journal, PLUGIN_CAPABILITY_CONSENT_RE);
  // A plugin ClawBox does not manage is still not something a box may be left
  // dark over. The core is asked which of them have no package at all, and
  // those entries — and only those — are switched off; the rest are the
  // owner's, and are logged and left (TASK-738).
  //
  // RUN ON THE `consentOnly` PATH TOO, deliberately, although that option
  // exists to keep minutes of CLI work off a failed pre-start. This is one
  // `config validate` and one batched `config set` — seconds, not the six
  // minutes per plugin an npm reinstall costs — and unlike a consent record it
  // is the write that lets the NEXT boot come up, on a path that is about to
  // report the pre-start's failure either way.
  await disableStrandedPluginEntries([...payload.unmanaged, ...consent.unmanaged]);
  // Payloads FIRST, and the plugins they repaired are then skipped by the
  // consent pass below: `plugins install --accept-capabilities` puts the
  // package back AND records the reviewed surface, so a following `enable`
  // would be a second ~12 s CLI cold start for a question already answered.
  // Only a reinstall that SUCCEEDED counts: `plugins enable` is the one repair
  // here that touches no registry, and skipping it because a network install
  // was attempted would drop the repair that could still have worked on a box
  // whose network is why the update is being repaired.
  const repaired = new Set<string>(options.alreadyRepaired ?? []);
  for (const pluginId of payload.managed) {
    const key = normalizeManagedPluginId(pluginId);
    // The pre-start reinstalls the channel payloads too, and it ran a moment
    // ago against this same box. Re-issuing the byte-identical install would
    // pay a second npm fetch per plugin for a package already back on disk.
    if (repaired.has(key)) {
      console.info(`[Updater] "${pluginId}" payload was already reinstalled by the gateway pre-start`);
      continue;
    }
    if (await repairManagedPluginPayload(pluginId)) repaired.add(key);
  }
  for (const pluginId of consent.managed) {
    if (repaired.has(normalizeManagedPluginId(pluginId))) continue;
    // Codex answers a consent refusal with the same pinned force-install it
    // answers a missing payload with: a v1 migration can leave that ONE plugin
    // as a project declaration with no `node_modules`, where `enable` says
    // "Plugin not found".
    if (normalizeManagedPluginId(pluginId) === "codex") {
      // Codex has its own opt-out test, which also asks whether Codex is in
      // use at all.
      if (!(await codexCapabilityRepairIsAllowed())) continue;
      if (options.consentOnly) {
        // After a FAILED pre-start, the local verb — like every other managed
        // plugin here. Codex's pinned reinstall exists because a migrated v1
        // project can leave the declaration without `node_modules`, where
        // `enable` answers "Plugin not found"; that is worth minutes of npm on
        // the path that can restart the gateway afterwards, and not on the one
        // that is about to report the pre-start's failure either way.
        await recordPluginCapabilityConsent(pluginId);
        continue;
      }
      // One spec, not two: the unpinned fallback exists for a payload that is
      // GONE and may not be published under the pin's build suffix. Here the
      // package is on disk and only its consent record is stale.
      //
      // AND CLEAR THE MARKER, the same statement `recordPluginCapabilityConsent`
      // makes after its own `enable`: the boot script's row is the only thing
      // telling Settings this plugin needs repair, and one that only the boot
      // script ever cleared is a permanent badge on a plugin this update has
      // just put back (TASK-606).
      if (await reinstallManagedPluginPayload("@openclaw/codex", false)) {
        await clearRepairMarkerAfterPayloadRepair(pluginId);
      }
      continue;
    }
    if (!(await pluginConsentRepairIsAllowed(pluginId))) continue;
    await recordPluginCapabilityConsent(pluginId);
  }
}

/**
 * Put the entry back and THEN clear the marker, after a payload reinstall.
 *
 * `openclaw plugins install` deliberately leaves an entry whose
 * `plugins.entries.<id>.enabled` is explicitly `false` alone — and that is what
 * the boot script's own boot-without wrote when it could not install the plugin.
 * So a successful reinstall is not yet a plugin that loads: clearing the badge
 * on it alone takes the only visible sign off a plugin that is still switched
 * off. `plugins enable` is the harness's own verb for the pair, and it
 * re-records the consent surface at the same time.
 *
 * Only for a row that says CLAWBOX switched it off. `disabled: false` means a
 * failure was recorded and nothing was changed, and an entry the owner turned
 * off is his.
 *
 * If the re-enable fails the marker STAYS: the badge is then the only true
 * thing on the owner's screen, and the Retry it offers is his way to try again.
 */
async function clearRepairMarkerAfterPayloadRepair(pluginId: string): Promise<void> {
  // `clawboxDisabledEntryId` matches on the canonical id and answers the key the
  // row was written under, so an alias (`@openclaw/discord`) is enabled under
  // the spelling the registry knows.
  const switchedOff = await clawboxDisabledEntryId(pluginId).catch(() => null);
  if (switchedOff) {
    try {
      await withOpenclawMaintenanceRetry((timeout) => execFile(
        openclawBin(),
        ["plugins", "enable", switchedOff, "--accept-capabilities"],
        { timeout, maxBuffer: 4 * 1024 * 1024 },
      ), { timeoutMs: 60_000, label: "openclaw plugins enable" });
    } catch (err) {
      console.warn(
        `[Updater] "${switchedOff}" was reinstalled but could not be switched back on; `
        + "leaving its repair record in place:",
        err instanceof Error ? err.message : err,
      );
      return;
    }
    // PROVED AGAINST THE FILE, not against the exit code — the same read-back
    // the boot script's own re-enable does. This whole card exists because an
    // exit code was read as an outcome, and a `plugins enable` that returns 0
    // without writing would otherwise clear the badge over an entry still off.
    if (!(await pluginEntryEnabled(switchedOff))) {
      console.warn(
        `[Updater] "${switchedOff}" still reads as switched off after \`plugins enable\`; `
        + "leaving its repair record in place",
      );
      return;
    }
  }
  await clearRepairMarker(pluginId);
}

/**
 * Clear a TASK-606 repair marker after a repair that actually worked — and SAY
 * so when the clear itself fails.
 *
 * Never fatal: the repair happened, and failing an update over the bookkeeping
 * would be a false failure. But a marker left behind is a "Needs repair" badge
 * on a plugin that is now fine, which the owner cannot act on because the Retry
 * it offers will succeed and change nothing he can see — so it goes in the
 * update log, where that is looked for.
 */
async function clearRepairMarker(pluginId: string): Promise<void> {
  try {
    await clearPluginRepair(pluginId);
  } catch (err) {
    console.warn(
      `[Updater] the "${pluginId}" repair marker could not be cleared; Settings may still offer a Retry:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Put a managed plugin's payload back, pinned to the core now on the box.
 *
 * Returns whether the package is believed to be back. False covers both
 * "nothing was tried" — the owner switched the plugin off, Codex is not in
 * use, the payload is not this file's to replace — and "the install failed",
 * because both leave the consent repair below worth attempting.
 */
async function repairManagedPluginPayload(
  pluginId: string,
  options: { fallbackToUnpinned?: boolean } = {},
): Promise<boolean> {
  const key = normalizeManagedPluginId(pluginId);
  const npmPackage = MANAGED_PLUGIN_NPM_PACKAGES.get(key);
  if (!npmPackage) {
    // The pre-start owns this one, and `runCurrentGatewayPreStart()` has just
    // run it. Saying so beats a silent skip: if the refusal survived that, the
    // update log is where the reason will be looked for.
    console.info(
      `[Updater] "${pluginId}" failed payload verification; its install is the gateway pre-start's, which has already run`,
    );
    return false;
  }
  // Codex has its own opt-out test, which also asks whether Codex is in use at
  // all — an owner who moved to another provider must not have a stale journal
  // line buy him a six-minute npm install on every update.
  const allowed = key === "codex"
    ? await codexCapabilityRepairIsAllowed()
    : await pluginConsentRepairIsAllowed(pluginId);
  if (!allowed) return false;
  const installed = await reinstallManagedPluginPayload(npmPackage, options.fallbackToUnpinned !== false);
  // Same reason as the Codex arm above: a payload this update put back is not
  // a plugin Settings should go on offering a Retry for.
  if (installed) await clearRepairMarkerAfterPayloadRepair(pluginId);
  return installed;
}

/**
 * `plugins install <pkg>@<core target> --force --accept-capabilities`.
 *
 * Pinned to the core the box is on, because both states this repairs are about
 * the core: a migrated v1 install can leave only the managed-project
 * declaration without node_modules, and a core BUMP re-keys the npm project
 * directories so the payloads built for the old generation are unreachable
 * (TASK-602). `enable` answers neither — it says "Plugin not found" — while a
 * pinned force-install rebuilds the project and records consent in one
 * idempotent operation. OpenClaw state leases live for five minutes after a
 * killed startup, so this budget must outlast that bounded stale lease.
 */
async function reinstallManagedPluginPayload(
  npmPackage: string,
  fallbackToUnpinned: boolean,
): Promise<boolean> {
  let target = OPENCLAW_VERSION_FALLBACK;
  try {
    target = (await readFile(OPENCLAW_TARGET_FILE, "utf-8")).trim().split(/\s+/)[0] || target;
  } catch {
    // The compiled fallback is the same pin used by the installer.
  }
  target = await openclawNewerThan(target) ?? target;
  // Pinned first, then unpinned — the shape `deepseekPluginSpecs` already uses
  // in this repo, and for its reason: npm republishes a release under a build
  // suffix (2026.7.1 -> 2026.7.1-2), and a plugin published only under the base
  // version 404s on a pin carrying one. The unpinned spec is safe as a LAST
  // resort because the core checks the plugin's own `compat.pluginApi` against
  // the running host and refuses a mismatch.
  const specs = fallbackToUnpinned
    ? [`${npmPackage}@${target}`, npmPackage]
    : [`${npmPackage}@${target}`];
  let lastError: unknown;
  for (const spec of specs) {
    try {
      await withOpenclawMaintenanceRetry((timeout) => execFile(
        openclawBin(),
        ["plugins", "install", spec, "--force", "--accept-capabilities"],
        { timeout, maxBuffer: 4 * 1024 * 1024 },
      ), { timeoutMs: 360_000, label: "openclaw plugins install" });
      return true;
    } catch (err) {
      lastError = err;
    }
  }
  // Best effort: the clean restart and positive port probe below decide the
  // result. This must not replace a preceding pre-start failure either.
  console.warn(
    `[Updater] payload repair for "${npmPackage}" did not complete:`,
    lastError instanceof Error ? lastError.message : lastError,
  );
  return false;
}

/**
 * Record consent for an already-installed managed plugin.
 *
 * `plugins enable` rather than a reinstall, for the reason
 * `scripts/gateway-pre-start.sh` gives at its own codex consent branch: it is
 * the idempotent local operation that records the current reviewed surface and
 * leaves an already-consented plugin alone, and it touches no registry — which
 * matters here, because this runs mid-update on a box whose network may be
 * exactly why the update is being repaired. The Codex arm above reinstalls
 * instead only because a v1 migration can leave that ONE plugin as a project
 * declaration with no `node_modules`, a state its own pin repairs.
 *
 * LIMIT, deliberately not papered over: if a managed plugin is in that partial
 * state, `enable` answers "Plugin not found" and this warns rather than
 * fetching an unpinned package from npm mid-update. The gateway's own refusal
 * then still reaches the owner through `getGatewayFailureDetail`; what he does
 * not get is a silent claim that ClawBox repaired it.
 */
async function recordPluginCapabilityConsent(pluginId: string): Promise<void> {
  try {
    await withOpenclawMaintenanceRetry((timeout) => execFile(
      openclawBin(),
      ["plugins", "enable", pluginId, "--accept-capabilities"],
      { timeout, maxBuffer: 4 * 1024 * 1024 },
    ), { timeoutMs: 60_000, label: "openclaw plugins enable" });
    // The OTHER repair path for the same state (TASK-606). A marker the boot
    // script wrote and only the boot script cleared would leave a permanent
    // "Needs repair" badge on a plugin this update just consented — the false
    // failure that costs a support ticket over a box that is now fine.
    await clearRepairMarker(pluginId);
  } catch (err) {
    // Best effort, like the Codex branch above: the clean restart and the
    // positive port probe decide the result, and this must not replace a
    // preceding pre-start failure.
    console.warn(
      `[Updater] capability consent for "${pluginId}" did not complete:`,
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * openclaw.json as the consent repairs read it, or null when it cannot be read.
 *
 * Null is "no explicit opt-out on record", never "switched off": a missing or
 * malformed config must not be what stops a box from coming back.
 */
async function readOpenclawConfigForRepair(): Promise<Record<string, unknown> | null> {
  // `OPENCLAW_CONFIG` first, and the helper deliberately does not settle it:
  // this caller READS a file, `runCurrentGatewayPreStart` passes `process.env`
  // through to a script that prefers the same name, and `openclawChildEnv`
  // alone ignores it because the core CLI reads `OPENCLAW_CONFIG_PATH` instead.
  // Nothing on a box sets `OPENCLAW_CONFIG` — it is a test-only name — but
  // folding three different rules into one shared one is how they would come to
  // address different files.
  const configPath = process.env.OPENCLAW_CONFIG
    || path.join(openclawTreePaths().openclawHome, "openclaw.json");
  try {
    return JSON.parse(await readFile(configPath, "utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Does openclaw.json now say this plugin's entry is enabled?
 *
 * False for a config that cannot be read: an unverifiable write is not a
 * verified one, and the caller's answer to that is to keep the repair record —
 * a badge that is one boot stale beats a badge removed over a plugin still off.
 */
async function pluginEntryEnabled(pluginId: string): Promise<boolean> {
  const cfg = await readOpenclawConfigForRepair();
  if (!cfg) return false;
  const plugins = cfg.plugins && typeof cfg.plugins === "object"
    ? cfg.plugins as Record<string, unknown>
    : {};
  const entries = plugins.entries && typeof plugins.entries === "object"
    ? plugins.entries as Record<string, unknown>
    : {};
  const entry = entries[pluginId];
  return !!entry && typeof entry === "object"
    && (entry as Record<string, unknown>).enabled === true;
}

/** Respect an owner-disabled unused Codex plugin even if old logs mention it. */
async function codexCapabilityRepairIsAllowed(): Promise<boolean> {
  try {
    const cfg = await readOpenclawConfigForRepair();
    if (!cfg) return true;
    const plugins = cfg.plugins && typeof cfg.plugins === "object"
      ? cfg.plugins as Record<string, unknown>
      : {};
    const entries = plugins.entries && typeof plugins.entries === "object"
      ? plugins.entries as Record<string, unknown>
      : {};
    const codex = entries.codex && typeof entries.codex === "object"
      ? entries.codex as Record<string, unknown>
      : null;
    if (codex?.enabled !== false) return true;
    // The same TASK-606 caveat as `pluginConsentRepairIsAllowed`: a `false`
    // ClawBox wrote at boot so the gateway could start is not the owner's veto,
    // and reading it as one would leave Codex permanently unrepairable.
    if (await clawboxSwitchedPluginOff("codex")) return true;

    const agents = cfg.agents && typeof cfg.agents === "object"
      ? cfg.agents as Record<string, unknown>
      : {};
    const defaults = agents.defaults && typeof agents.defaults === "object"
      ? agents.defaults as Record<string, unknown>
      : {};
    const model = defaults.model && typeof defaults.model === "object"
      ? defaults.model as Record<string, unknown>
      : {};
    const modelRefs = [model.primary, ...(Array.isArray(model.fallbacks) ? model.fallbacks : [])];
    // The retired namespaces, asked once from the module that owns them. On
    // the pinned core the canonical reference is `openai/<id>` and the signal
    // is the runtime arm below — these still hold for a box mid-migration.
    if (modelRefs.some((ref) => typeof ref === "string" && isLegacyCodexRef(ref))) return true;

    const models = defaults.models && typeof defaults.models === "object"
      ? defaults.models as Record<string, unknown>
      : {};
    if (Object.values(models).some((settings) => {
      if (!settings || typeof settings !== "object") return false;
      const runtime = (settings as Record<string, unknown>).agentRuntime;
      return !!runtime && typeof runtime === "object"
        && String((runtime as Record<string, unknown>).id || "").toLowerCase() === CHATGPT_AGENT_RUNTIME_ID;
    })) return true;

    const auth = cfg.auth && typeof cfg.auth === "object"
      ? cfg.auth as Record<string, unknown>
      : {};
    const profiles = auth.profiles && typeof auth.profiles === "object"
      ? auth.profiles as Record<string, unknown>
      : {};
    // The OpenClaw 2 sign-in counts too, and on its own: a box with
    // `openai:chatgpt` but no runtime arm — the isLocalScope save path, a
    // hand-edited config, or the dual-credential box the boot seed
    // deliberately skips — used to answer "codex not in use" here and have the
    // capability repair skipped on every update.
    if (hasChatgptOauthProfile(profiles as AuthProfileEntries)) return true;
    return Object.entries(profiles).some(([id, profile]) =>
      isLegacyChatgptProvider(id.split(":")[0])
        || isLegacyChatgptProvider(
          profileProviderId(id, profile as { provider?: string } | undefined),
        ),
    );
  } catch {
    // Missing/malformed config has no explicit opt-out. The concrete current-
    // boot gateway refusal remains the authority in that recovery case.
    return true;
  }
}

/**
 * This boot's last 160 lines of the gateway's journal, or "" when journalctl
 * fails. `quiet` drops journalctl's own `-- … --` lines (`-q`): without it a
 * unit with no entries reads `-- No entries --` (some versions print a
 * `-- Journal begins at … --` header above it), which is journalctl talking,
 * not the gateway. The readers that quote the last line keep the plain form.
 */
async function readGatewayJournalTail(options: { quiet?: boolean } = {}): Promise<string> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/journalctl",
      [...(options.quiet ? ["-q"] : []), "-u", "clawbox-gateway.service", "-b", "-n", "160", "--no-pager"],
      { timeout: 10_000, maxBuffer: 2 * 1024 * 1024 },
    );
    return stdout;
  } catch {
    return "";
  }
}

/**
 * What the full repair in `ensureGatewayHealthy` exists for, as the gateway's
 * journal names it — the two plugin refusals its plugin repair answers, the
 * legacy state its quarantine moves aside, and the SQLite lock wait — in words
 * for the log line that says why the repair runs, or null for none of them.
 */
function repairNamedIn(journal: string): string | null {
  const named: Array<[RegExp, string]> = [
    [PLUGIN_PAYLOAD_VERIFICATION_RE, "a plugin payload refusal"],
    [PLUGIN_CAPABILITY_CONSENT_RE, "a capability consent refusal"],
    [LEGACY_GATEWAY_BLOCKER_RE, "legacy state"],
    [/SQLite transaction lock wait failed/i, "a SQLite lock failure"],
  ];
  return named.find(([pattern]) => pattern.test(journal))?.[1] ?? null;
}

/**
 * The one line every way into the verify's full repair logs, naming the gate
 * that sent it there in neutral words: a field log must tell them apart.
 */
function logFullRepair(why: string): void {
  console.log(`[Updater] gateway_verify: running the full repair: ${why}`);
}

/**
 * systemd's id for the gateway unit's current run (InvocationID: new at every
 * start, never reused), or null when systemctl cannot name one. The unit is
 * installed and loaded, so a running one always has its id — unlike an ad-hoc
 * root step instance (see `@/lib/root-step-journal`).
 */
async function gatewayRunId(): Promise<string | null> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/systemctl",
      ["show", "clawbox-gateway.service", "-p", "InvocationID"],
      { timeout: 10_000 },
    );
    return /^InvocationID=([0-9a-f]{32})\s*$/im.exec(stdout)?.[1] ?? null;
  } catch {
    return null;
  }
}

/**
 * Everything one run of the gateway logged — its pre-start's lines and its
 * own, none of the boot's other runs — or null when journalctl cannot answer
 * or has nothing for it: a run that started has logged, so silence is no
 * evidence. Read by the journal's own `_SYSTEMD_INVOCATION_ID`, as
 * `latestSwapPhase` and `readLoadedHermesPlugins` read one run; no `-n`,
 * because the refusals sit at the head of a run, where a last-N read would cut
 * them off a chatty start.
 */
async function readGatewayRunJournal(runId: string): Promise<string | null> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/journalctl",
      ["-q", "--no-pager", "-b", `_SYSTEMD_INVOCATION_ID=${runId}`],
      { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 },
    );
    return stdout.trim() ? stdout : null;
  } catch {
    return null;
  }
}

/**
 * Where install.sh's gateway setup step notes which run of the gateway it left
 * serving (`record_gateway_left_running`): root's, on /run, so the note
 * outlives a web-server restart inside the update and is gone after a boot.
 */
function gatewayLeftRunningNote(): string {
  return process.env.CLAWBOX_GATEWAY_LEFT_RUNNING || "/run/clawbox/gateway-left-running";
}

/**
 * Why the gateway serving now must be started again rather than accepted, in
 * neutral words for the log line, or null to accept it: it is the very run the
 * update's gateway setup step left running, so nothing stopped it after that
 * step and accepting it would keep the process from before the update. Read
 * at each decision.
 *
 * No note: the step restarted the gateway itself, or the box has booted since,
 * and the answer is null without asking systemd. A note that cannot be read,
 * or a run systemctl cannot name, is a reason: the restart the step itself
 * used to do. Compared by systemd's id for the run, never by clocks: these
 * boards have no battery-backed clock, and the time can step during an update.
 */
async function gatewaySetupRunStillServing(): Promise<string | null> {
  let left: string;
  try {
    left = readFileSync(/* turbopackIgnore: true */ gatewayLeftRunningNote(), "utf-8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    return "the gateway setup step's note cannot be read";
  }
  if (!/^[0-9a-f]{32}$/.test(left)) return "the gateway setup step's note cannot be read";
  const now = await gatewayRunId();
  if (now === null) return "systemctl could not name the gateway's run";
  return now === left ? "it is still the run the update's gateway setup step left running" : null;
}

function getGatewayFailureDetail(logText: string): string | null {
  const lines = logText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  // Order is priority, not chronology: the FIRST pattern with a match wins.
  // A payload that is not on disk outranks a consent question about it, and
  // both outrank systemd's own "Start request repeated too quickly", which is
  // what `lines.at(-1)` hands back once the unit has hit its start limit —
  // true, and nothing the owner can act on (TASK-602).
  for (const pattern of [
    PLUGIN_PAYLOAD_VERIFICATION_RE,
    PLUGIN_CAPABILITY_CONSENT_RE,
    /SQLite transaction lock wait failed/i,
  ]) {
    const match = [...lines].reverse().find((line) => pattern.test(line));
    if (match) return match;
  }
  return lines.length > 0 ? lines[lines.length - 1] : null;
}

async function quarantineLegacyOpenclawState(): Promise<void> {
  const script = `
set -u
CLAWBOX_HOME="/home/clawbox"
TS="$(date +%Y%m%d-%H%M%S)"
QDIR="$CLAWBOX_HOME/openclaw-legacy-quarantine-$TS"
mkdir -p "$QDIR"
/usr/bin/sudo /usr/bin/systemctl stop clawbox-gateway.service || true
mv -v "$CLAWBOX_HOME/.openclaw/plugins/installs.json"* "$QDIR/" 2>/dev/null || true
mv -v "$CLAWBOX_HOME/.openclaw/memory/carl_pir.sqlite"* "$QDIR/" 2>/dev/null || true
mv -v "$CLAWBOX_HOME/.openclaw/agents/carl_pir/agent/openclaw-agent.sqlite"* "$QDIR/" 2>/dev/null || true
`;
  await execFile("/bin/bash", ["-lc", script], {
    timeout: 30_000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

/**
 * Whether the verify after a quiesced root step can just START the gateway that
 * step stopped, on the unit's own ExecStartPre (the same new pre-start), and
 * keep the full repair below for a start that does not come up. Each reason
 * for that repair, answered:
 *
 * - One writer for the SQLite store: nothing here writes. The unit's pre-start
 *   runs before the gateway process exists, as at every boot.
 * - A pre-start killed midway is unsafe: nothing is killed. Only a unit stopped
 *   cleanly (`inactive`, no job queued — what the quiesce leaves) is started;
 *   one in `start-pre`, up, failed, or that systemctl cannot describe goes to
 *   the full repair, which lets a running pre-start finish before it stops it.
 *   Read last, right before the start, so the gap after it is the shortest.
 * - The pre-start's output feeds the plugin repair: taken only when the journal
 *   names nothing that repair, or the legacy quarantine, exists for. A journal
 *   that says nothing at all — journalctl failed, or the gateway logged nothing
 *   this boot (read with `-q`, so journalctl's own `-- No entries --` is not
 *   taken for the gateway's) — is no such evidence, and gets the full repair.
 *   This start's own lines are read once the chat has answered
 *   (`repairWhatOwnStartNamed`): a refusal at plugin load can come after the
 *   port opens.
 * - doctor --fix: still run whenever doctor's own record does not prove it
 *   completed for the installed core in the last 30 days (install.sh records it
 *   at the core install, and the repair below at each run that completes), and
 *   whenever this start fails; the pre-start's own `config validate` -> doctor
 *   arm covers a config the core refuses at this start.
 * - No pre-start runs outside the unit, so none leaves a start record behind.
 */
async function gatewayStartsWithoutRepair(): Promise<boolean> {
  // Each refusal says which gate it was: a field log must tell them apart.
  const refuse = (why: string) => {
    logFullRepair(why);
    return false;
  };
  const record = await doctorRecordRefusal();
  if (record) return refuse(record);
  const journal = await readGatewayJournalTail({ quiet: true });
  if (!journal.trim()) return refuse("the gateway journal says nothing this boot, or could not be read");
  const named = repairNamedIn(journal);
  if (named) return refuse(`the gateway journal names ${named}`);
  // For the log line only, and read before the unit: nothing may sit between
  // that read and the start.
  const core = await installedOpenclawCoreVersion();
  const unit = await readGatewayStartState("clawbox-gateway.service");
  if (!unit) return refuse("systemctl could not describe clawbox-gateway.service");
  if (unit.activeState !== "inactive" || unit.job) {
    return refuse(`clawbox-gateway.service is ${describeUnitState(unit)}${unit.job ? " with a job queued" : ""}`);
  }
  console.log("[Updater] gateway_verify: nothing to repair (no blocker in the gateway journal; doctor recorded "
    + `complete for OpenClaw ${core ?? "(version unreadable)"}); starting the gateway on its own pre-start`);
  return true;
}

/**
 * A start `ensureGatewayHealthy` made WITHOUT the full repair — the routine
 * start after the update's own quiesce, or the start of a gateway the update's
 * gateway setup step left running — and its run's id, null when systemctl
 * could not name it. The verify reads that run's journal once the chat has
 * answered (`repairWhatOwnStartNamed`).
 */
interface OwnGatewayStart {
  runId: string | null;
}

/**
 * Start the gateway on its own pre-start (the unit's ExecStartPre) and wait
 * for it as every recovery restart is waited for. Its run when it came up;
 * null when it did not, or systemd refused the start, which is a start that
 * did not come up, not the step's verdict: the caller's full repair is for it.
 */
async function startGatewayWithoutRepair(): Promise<OwnGatewayStart | null> {
  try {
    await restartGatewayForRecovery();
    if ((await waitForGatewayToStart(GATEWAY_RECOVERY_WAIT_MS, true)).kind === "listening") {
      return { runId: await gatewayRunId() };
    }
  } catch (err) {
    console.warn(`[Updater] gateway_verify: the gateway's own start failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  // From the top: the journal is read again inside the quiesce, now with this
  // start's own lines in it.
  logFullRepair("the gateway did not come up on its own pre-start");
  return null;
}

/**
 * Recover gateway readiness using the installed desktop or appliance contract.
 * Answers the start it made without the full repair, if it made one (only on
 * the appliance); null otherwise. `journal`: lines a start of ours named a
 * repair with, handed to the full repair beside the boot's tail. `why`: what
 * the caller says for the full repair's log line, when it knows better than
 * the default (a `restartFirst` caller, or one whose own step stopped the
 * gateway).
 */
async function ensureGatewayHealthy(
  options: { restartFirst?: boolean; journal?: string; why?: string } = {},
): Promise<OwnGatewayStart | null> {
  if (hasX64DesktopIntegration(PROJECT_DIR)) {
    // The desktop package restores its existing user gateway before its core
    // step returns, including failures. It must not inherit the appliance's
    // doctor/pre-start migrations or rewrite the owner's providers/sessions.
    // Its boot is far slower than the appliance's, so it gets its own window
    // (X64_DESKTOP_GATEWAY_READY_WAIT_MS says why): restarting a gateway that
    // is still booting only starts the slow boot over.
    gatewayNeedsRecovery = false;
    if (await waitForGateway(X64_DESKTOP_GATEWAY_READY_WAIT_MS)) return null;
    await restartGateway({ awaitReady: false, restartSettleMs: UNIT_JOB_SETTLE_BUDGET_MS });
    if (await waitForGateway(X64_DESKTOP_GATEWAY_READY_WAIT_MS)) return null;
    throw new Error("The existing OpenClaw user gateway did not become ready. Check its service logs before retrying the update.");
  }
  if (hasX64Install(PROJECT_DIR)) {
    // install-x64.sh's clawbox-gateway.service runs the same pre-start as the
    // appliance's, so a plain restart already performs every migration that
    // unit owes. What that PC lacks is the root-owned maintenance helper the
    // quiesced repair below starts through sudo — and the legacy quarantine's
    // hard-coded /home/clawbox — so it gets the restart and the diagnosis, not
    // the appliance's repairs. Its sudoers grant carries this restart.
    // Same unit, same slow start on large databases: followed the same way.
    gatewayNeedsRecovery = false;
    if (!options.restartFirst && (await waitForGatewayToStart(GATEWAY_HEALTH_WAIT_MS, false)).kind === "listening") return null;
    await restartGatewayForRecovery();
    const verdict = await waitForGatewayToStart(GATEWAY_RECOVERY_WAIT_MS, true);
    if (verdict.kind === "listening") return null;
    throw new Error(await describeDeadGateway(await readGatewayJournalTail(), gatewayNotListeningPrefix(verdict)));
  }
  if (options.restartFirst) logFullRepair(options.why ?? "a restart was asked for first");
  const recoverImmediately = options.restartFirst || gatewayNeedsRecovery;
  // Read before the reset below: the gateway is down because an update root
  // step of ours quiesced it, and no caller asked for a restart first.
  const routine = !options.restartFirst && gatewayNeedsRecovery;
  gatewayNeedsRecovery = false;
  // Followed, not raced: a gateway systemd says is still starting is waited
  // for here rather than stopped for the repair below and started over, which
  // on a large database only begins the same slow start again. Anything else
  // past the old 30 s — failed, stopped, crash-looping, or a unit systemctl
  // cannot describe — goes on to the repair exactly as before.
  if (!recoverImmediately && (await waitForGatewayToStart(GATEWAY_HEALTH_WAIT_MS, false)).kind === "listening") {
    // The one place a listening gateway is accepted without a start of ours:
    // never the run the update's gateway setup step left serving (nothing of
    // this update stopped it, so it is the process from before the update).
    const why = await gatewaySetupRunStillServing();
    if (!why) return null;
    console.log(`[Updater] gateway_verify: starting the gateway on the updated tree: ${why}`);
    const started = await startGatewayWithoutRepair();
    if (started) return started;
  } else if (routine && (await gatewayStartsWithoutRepair())) {
    const started = await startGatewayWithoutRepair();
    if (started) return started;
  } else if (!recoverImmediately) {
    logFullRepair(options.why ?? "the gateway is not listening, and this update's own quiesce did not stop it");
  }

  // post_update and the standalone OpenClaw updater both run several config,
  // doctor and plugin commands. Do all remaining repair against a stopped,
  // masked gateway so the v2 SQLite store has one writer. A pre-start timeout
  // is fatal here: restarting after killing a migration midway is unsafe.
  await withGatewayQuiesced(async () => {
    // A start of ours that named a repair hands its own lines over too: by now
    // the boot's 160-line tail may have scrolled past them.
    const tail = await readGatewayJournalTail();
    const journal = options.journal ? `${tail}\n${options.journal}` : tail;
    let preStartOutput: string;
    try {
      preStartOutput = await runCurrentGatewayPreStart();
    } catch (err) {
      // If an earlier pre-start migration fails, still record the narrowly
      // scoped consent named by the existing journal. Do not restart after a
      // partial pre-start; propagate its failure once the repair is recorded.
      // Consent only here — see PluginRepairOptions.
      await repairPluginsBlockingReadiness(journal, { consentOnly: true });
      throw err;
    }
    await repairPluginsBlockingReadiness(journal, {
      alreadyRepaired: pluginPayloadsRepairedByPreStart(preStartOutput),
    });
    await runOpenclawDoctorFix();
  });
  // `awaitReady: false` on both restarts in this function, and only here: the
  // recovery below IS the readiness wait, with a longer budget and a journal
  // read that turns "not listening" into a diagnosis. A throw from inside
  // restartGateway would abort the function before the legacy-state quarantine
  // it exists to perform ever ran.
  await restartGatewayForRecovery();
  const verdict = await waitForGatewayToStart(GATEWAY_RECOVERY_WAIT_MS, true);
  if (verdict.kind === "listening") return null;

  const beforeRecoveryLog = await readGatewayJournalTail();
  if (!LEGACY_GATEWAY_BLOCKER_RE.test(beforeRecoveryLog)) {
    throw new Error(await describeDeadGateway(beforeRecoveryLog, gatewayNotListeningPrefix(verdict)));
  }

  await withGatewayQuiesced(async () => {
    await quarantineLegacyOpenclawState();
    await runOpenclawDoctorFix();
  });
  await restartGatewayForRecovery();
  const afterRecovery = await waitForGatewayToStart(GATEWAY_RECOVERY_WAIT_MS, true);
  if (afterRecovery.kind === "listening") return null;

  const afterRecoveryLog = await readGatewayJournalTail();
  throw new Error(
    await describeDeadGateway(afterRecoveryLog, "OpenClaw gateway still offline after legacy state recovery"),
  );
}

/**
 * One plain restart of the gateway, the way this install restarts it, and the
 * same wait `ensureGatewayHealthy` gives a restart — no doctor, no pre-start
 * of the update's own: the session failure below is the running process's,
 * and the restart that cleared it in the field was nothing more.
 */
async function restartGatewayAndWait(): Promise<void> {
  // The store failure is answered on the first ask, which lands moments after
  // the gateway began answering — just after it started, before its channel
  // providers have (see letGatewayFinishStarting).
  await letGatewayFinishStarting();
  await restartGatewayForRecovery();
  if (hasX64DesktopIntegration(PROJECT_DIR)) {
    if (await waitForGateway(X64_DESKTOP_GATEWAY_READY_WAIT_MS)) return;
    throw new Error("The existing OpenClaw user gateway did not become ready after a restart. Check its service logs before retrying the update.");
  }
  const verdict = await waitForGatewayToStart(GATEWAY_RECOVERY_WAIT_MS, true);
  if (verdict.kind === "listening") return;
  throw new Error(await describeDeadGateway(await readGatewayJournalTail(), gatewayNotListeningPrefix(verdict)));
}

/**
 * After the gateway listens: does it serve the chat (TASK-2153)?
 *
 * A gateway that answers `/healthz` and listens can still refuse every session
 * call — a box updated to a new core did, for 22 minutes, after this step had
 * passed. `@/lib/gateway-session-check` asks it one `chat.history`, restarts it
 * once when it answers that it cannot, and fails the step with the owner's
 * words when the restart did not help. A check that cannot ask (no token this
 * server can read, a gateway still starting) leaves the step as it was.
 *
 * `CLAWBOX_TEST_SESSION_FAULT` is a hardware-test seam (see
 * `withSimulatedSessionFault`), read per run; nothing on a box sets it.
 *
 * Answers null when the gateway served the chat's request — an authenticated
 * request, which the core admits only once its startup sidecars have settled
 * (OpenClaw 2026.10.9, docs/gateway/embedding.md, "Wait for protocol
 * readiness") — and otherwise what the chat did, in neutral words.
 */
async function ensureGatewayServesSessions(): Promise<string | null> {
  // No OpenClaw gateway on the Hermes edition: nothing to ask.
  if (gatewayIsAbsent()) return null;
  const outcome = await verifyGatewaySessions({
    probe: withSimulatedSessionFault(
      () => probeMainChatSession(GATEWAY_SESSION_CALL_TIMEOUT_MS),
      process.env.CLAWBOX_TEST_SESSION_FAULT,
    ),
    restart: restartGatewayAndWait,
    windowMs: GATEWAY_SESSION_WINDOW_MS,
    recoveryWindowMs: GATEWAY_SESSION_RECOVERY_WINDOW_MS,
    intervalMs: GATEWAY_SESSION_POLL_MS,
    log: (line) => console.log(`[Updater] gateway sessions: ${line}`),
    onDetail: showRunningStepDetail,
  });
  if (outcome.verdict === "serving") {
    console.log(`[Updater] gateway sessions: serving${outcome.restarted ? " after one restart" : ""}`);
    return null;
  }
  // Not a failure — nothing said the store failed — but not a silent green
  // either: a gateway that listens and never answers the chat's own request,
  // or is still getting its sessions ready after a restart, is the one thing
  // here the owner may meet next. Not for another refusal (it answered), nor
  // for a token this server cannot read before any restart (nothing was
  // asked); after a restart the gateway was asked before, so it counts.
  if (outcome.answer.kind === "unreachable" && (outcome.restarted || !outcome.answer.final)) {
    warnUpdate(
      "gateway-sessions-unconfirmed",
      `The update could not confirm the chat answers: the OpenClaw gateway did not answer a chat request `
        + `within ${Math.round((outcome.restarted ? GATEWAY_SESSION_RECOVERY_WINDOW_MS : GATEWAY_SESSION_WINDOW_MS) / 1000)}s `
        + `(${outcome.detail}). If the chat stays silent, restart the device.`,
    );
  } else if (outcome.answer.kind === "unavailable") {
    warnUpdate(
      "gateway-sessions-unconfirmed",
      "The update could not confirm the chat answers: the OpenClaw gateway was still getting its chat sessions "
        + `ready after a restart (${outcome.detail}). This usually finishes on its own; `
        + "if the chat does not answer in a few minutes, restart the device.",
    );
  }
  if (outcome.answer.kind === "refused") return "the chat refused its request";
  if (outcome.answer.kind === "unreachable" && outcome.answer.final && !outcome.restarted) return "the chat could not be asked";
  return "the chat did not answer";
}

/**
 * Retry the plugin repairs an OLDER CORE left behind, once the gateway is known
 * to be healthy (TASK-1088).
 *
 * The journal-driven repair above cannot see them: a plugin the boot script
 * switched off is never refused by the gateway, so a box whose Codex and
 * DeepSeek installs failed against OpenClaw 2026.9.3 came through the 2026.9.4
 * update healthy, with both still switched off and both still "Needs repair".
 * `plugin-repair-after-update.ts` owns the rule — what is retried, once per
 * core, proved by a gateway that comes back ready — and this supplies the
 * update's own quiesce and readiness check to it.
 *
 * Not on the x64 desktop package, for the reason `ensureGatewayHealthy` gives:
 * that gateway is the owner's user service, and the appliance's repairs are not
 * its to inherit. Nor on a PC installed with install-x64.sh: the retry runs
 * under `withGatewayQuiesced`, whose root-owned maintenance helper that PC does
 * not have.
 *
 * Answers whether it started the gateway again through the full repair.
 */
async function retryPluginRepairsLeftByOlderCore(): Promise<boolean> {
  if (hasX64DesktopIntegration(PROJECT_DIR) || hasX64Install(PROJECT_DIR)) return false;
  let repairedGateway = false;
  try {
    await retryPluginRepairsAfterCoreUpdate({
      release: currentCoreRelease,
      // It stops a gateway that is serving again, so it waits for its runs
      // too — before the rows are claimed, never inside the quiesce.
      holdStop: (run) => withGatewayStopHeldForAgentWork("plugin_repair", { drain: true }, run),
      quiesce: withGatewayQuiesced,
      restartAndVerify: async () => {
        repairedGateway = true;
        await ensureGatewayHealthy({ restartFirst: true, why: "the after-update plugin repair restarts the gateway" });
      },
    });
  } catch (err) {
    // A repair the update OFFERS, never one it depends on: the gateway was
    // healthy without these plugins a moment ago, and a retry that went wrong
    // must not turn that into a failed update. Bring the gateway back to that
    // state — the retry has already switched anything it enabled back off —
    // and fail the step only if it will not come back even then, which is a
    // dead gateway and the update's to report.
    console.warn(
      "[Updater] the after-update plugin repair did not complete:",
      err instanceof Error ? err.message : err,
    );
    // Its own quiesce may be what left the gateway down.
    await ensureGatewayHealthy({ why: "the gateway is not listening after the after-update plugin repair did not complete" });
  }
  return repairedGateway;
}

/**
 * After the session check, the start `ensureGatewayHealthy` made without the
 * full repair (`ownStart`) answers for itself, once.
 *
 * On a box that neither reboots nor pauses the gateway for the build, that
 * start is the updated tree's first, and the journal the gate read before it
 * was the old process's. A refusal raised at plugin load can come after the
 * port opens, so its lines are read here, after the wait the step already
 * has: the session check asked the chat, which the core admits only once its
 * startup sidecars have settled. The read waits for nothing itself — one
 * `systemctl show` when the run came up, one `journalctl` here.
 *
 * Runs the full repair, with the start's own lines as its evidence, then the
 * degraded-databases warning and the chat again, when those lines name a
 * repair, cannot be read, or the chat was not served (`chat`, what it did: the
 * start's lines may then be incomplete): the sequence the check ran before it
 * had a routine start. The first check's warning about the chat is taken back
 * first: it was about the gateway the repair replaces. The caller skips all
 * this when the after-update plugin retry has already run that repair on a
 * later start.
 */
async function repairWhatOwnStartNamed(ownStart: OwnGatewayStart, chat: string | null): Promise<void> {
  let journal: string | null = null;
  let why: string;
  if (chat) {
    why = `${chat} after its own start`;
  } else {
    journal = ownStart.runId ? await readGatewayRunJournal(ownStart.runId) : null;
    const named = journal === null ? null : repairNamedIn(journal);
    if (journal === null) {
      why = "its own start's journal could not be read";
    } else if (named) {
      why = `its own start's journal names ${named}`;
    } else {
      console.log(`[Updater] gateway_verify: its own start's journal names nothing to repair (${journal.trim().split("\n").length} lines)`);
      return;
    }
  }
  await ensureGatewayHealthy({ restartFirst: true, journal: journal ?? undefined, why });
  await warnIfOpenclawDatabasesDegraded();
  await dropUpdateWarning("gateway-sessions-unconfirmed");
  await ensureGatewayServesSessions();
}

/**
 * Say WHY the gateway is not there, in the order of what the owner can act on.
 *
 * A configuration the core refuses outranks anything in the journal, because
 * it is a cause rather than a symptom and it is the one the journal states
 * worst. On a 2026.7 → 2026.8 core upgrade whose migration did not run, the
 * gateway's own last line is `Run "openclaw doctor --fix" to repair the
 * config, then retry.` — advice for a command ClawBox has just run and that
 * has just failed — and `getGatewayFailureDetail` hands exactly that line back
 * as the cause (measured against 2026.8.1 on 2026-09-06). The keys the core
 * actually named are three lines further up and were never reported at all.
 *
 * Asked only here, on a path where the update has already failed: a healthy
 * update never pays for the extra CLI call.
 */
async function describeDeadGateway(
  journal: string,
  prefix = `OpenClaw gateway is not listening on port ${GATEWAY_PORT}`,
): Promise<string> {
  // Asked again rather than reusing the plugin repair's answer: that one was
  // taken BEFORE the repair rewrote the config, and this is a diagnosis of the
  // state the gateway just failed from.
  const refusal = await getOpenclawConfigRefusal();
  if (refusal) {
    return `${prefix}: OpenClaw refuses this device's configuration — ${refusal}`;
  }
  const lastLog = getGatewayFailureDetail(journal);
  return lastLog ? `${prefix}: ${lastLog}` : prefix;
}

const UPDATE_STEPS: UpdateStepDef[] = [
  {
    id: "bootstrap_updater",
    label: "Refreshing updater scripts",
    // 180 s, raised from 120: this step's fetch now retries (install.sh
    // `git_with_retry`, up to 3 attempts with 3 s + 6 s of backoff). A retry
    // that gets the fetch through on attempt 3 only to be killed by the budget
    // it needed would turn an intermittent refusal into a hard failure, which
    // is the retry paying for itself and then being billed for it. TASK-655.
    timeoutMs: 180_000,
    requiresRoot: true,
    failFast: true,
  },
  {
    id: "apt_update",
    label: "Updating system packages",
    // 120 s was right while this step only refreshed apt and installed packages
    // that were already there. With the 2026.9.3 pin it also performs a Node
    // MAJOR upgrade on every unit's first update (TASK-788): a NodeSource repo
    // rewrite with its own inner `apt update`, then a full nodejs download and
    // unpack on a Jetson. The budget is advisory — `execAsRoot` stops waiting,
    // the root unit runs on — so the cost of leaving it at 120 s is not a broken
    // update but "was still running after 150 s — gave up waiting" on the screen
    // of the one update that matters most, followed by the next steps burning
    // their own budgets inside `wait_for_apt`.
    timeoutMs: 600_000,
    requiresRoot: true,
  },
  // `nvidia_jetpack` is deliberately NOT here. CUDA and the JetPack meta-package
  // are laid down ONCE — by the factory image, or by the first `install.sh` run
  // on a bare board — and re-running `apt-get install nvidia-jetpack` on every
  // "Update everything" bought nothing: the packages are already at the version
  // the pinned apt repo serves, so the step spent minutes of a Jetson's apt on a
  // no-op, and on a box whose mirror had moved it could pull a JetPack change
  // nobody asked for into an update the owner started for ClawBox itself.
  // (Owner's decision, 2026-09-14.) The step itself stays — `install.sh --step
  // nvidia_jetpack` and the root-step allow-list keep it available as an
  // explicit repair — it is only off the automatic update path.
  {
    id: "chromium_install",
    label: "Installing Chromium",
    timeoutMs: 300_000,
    requiresRoot: true,
  },
  {
    id: "vnc_install",
    label: "Installing VNC (Remote Desktop)",
    timeoutMs: 300_000,
    requiresRoot: true,
  },
  {
    id: "openclaw_install",
    failFast: true,
    label: "Updating OpenClaw",
    timeoutMs: OPENCLAW_INSTALL_TIMEOUT_MS,
    requiresRoot: true,
    // Keyed on the binary, not the edition: there is nothing to install where
    // no `openclaw` ships. (Hermes today; the two predicates can diverge.)
    applies: () => !openclawIsAbsent(),
    // An update that does not move the pin usually has nothing for this step
    // to do; install.sh says so before the gateway is touched.
    fastPathStep: "openclaw_install_fast",
    // On an x64 PC there is no such gate, and the step stopped the gateway
    // and ran `doctor --fix` even with the core already at the pin.
    skipWhenCoreAtPin: true,
  },
  {
    id: "openclaw_patch",
    label: "Patching OpenClaw gateway",
    timeoutMs: 30_000,
    requiresRoot: true,
    applies: () => !openclawIsAbsent(),
  },
  {
    id: "gateway_setup",
    failFast: true,
    label: "Configuring gateway service",
    timeoutMs: 30_000,
    requiresRoot: true,
    // Keyed on the unit, not the binary: clawbox-gateway.service is removed
    // and masked by step_edition_gateway_state, so there is none to configure.
    applies: () => !gatewayIsAbsent(),
  },
  {
    id: RESTART_STEP_ID,
    label: "Updating ClawBox and restarting",
    // timeoutMs is unenforced for customRun steps; the real budget lives in
    // REBUILD_TAKEOVER_TIMEOUT_MS inside waitForRebuildToTakeOver — same
    // constant, so it can't drift.
    timeoutMs: REBUILD_TAKEOVER_TIMEOUT_MS,
    customRun: updateClawBoxAndReboot,
    // If the rebuild failed, the new install.sh never deployed — running
    // post_update fixups from a half-applied state helps nobody. Stop here
    // and surface the error.
    failFast: true,
  },
  {
    // Runs after the restart or reboot via checkContinuation — picks up dispatcher scripts,
    // sysctls, and other root fixups that landed in the new install.sh.
    // 5 min, not 60s: on a freshly-installed device the fixups run on cold
    // caches (clawkeep pip force-reinstall, vnc apt work) and routinely
    // outlive a 1-minute budget — which painted a false-red step on an
    // otherwise successful update. The fixups can legitimately wait even
    // longer (wait_for_apt alone allows 900s), so an overrun past these 5
    // minutes is advisory once the root unit has settled; everything inside
    // it is non-fatal by design.
    // 15 min, raised from 5. post_update now also REPAIRS a device that a
    // pre-fix factory reset left without its Hermes agent install or its
    // offline Gemma GGUF (step_hermes_install + step_llamacpp_model at the end
    // of step_post_update). On a healthy box both are sub-second no-ops and
    // nothing about the timing changes; on a broken one they are a git clone +
    // venv build (~90s measured) and a 3.2 GB model download, on top of the
    // fixups that already routinely outlive a minute.
    //
    // The runner now keeps the gateway quiesced and waits for an overrun unit
    // to settle before moving on. This budget still covers the healthy repair
    // path so the UI does not sit beyond its advertised estimate.
    //
    // Still well inside the unit's own ceiling (TimeoutStartSec=7200 in
    // config/clawbox-root-update@.service), and advisoryOnOverrun stays as the
    // backstop for the genuinely pathological case.
    id: "post_update",
    label: "Applying system fixups",
    timeoutMs: 900_000,
    requiresRoot: true,
    advisoryOnOverrun: true,
  },
  {
    // Re-provision the Hermes side: dashboard + proxy units, dashboard auth,
    // shared identity, MCP registration, gateway removal.
    //
    // Ordering is load-bearing: AFTER post_update, so step_systemd_services has
    // already refreshed the unit files this reinstalls and restarts, and after
    // the rebuild, so it is the NEW install.sh being dispatched.
    id: "hermes_edition",
    label: "Provisioning Hermes edition",
    timeoutMs: 300_000,
    requiresRoot: true,
    applies: () => hasHermesHarness(),
  },
  {
    id: "gateway_verify",
    label: "Verifying gateway health",
    timeoutMs: 90_000,
    // Health first: the after-update plugin retry (TASK-1088) restarts the
    // gateway only when it has something to load, and only a healthy gateway
    // is one it can prove a repair against. The session check (TASK-2153) asks
    // the gateway the owner is left with, after the degraded-agents warning
    // that its throw must not swallow. A start made without the full repair
    // then answers for itself from its own journal (repairWhatOwnStartNamed).
    customRun: async () => {
      const ownStart = await ensureGatewayHealthy();
      const retryRepairedGateway = await retryPluginRepairsLeftByOlderCore();
      await warnIfOpenclawDatabasesDegraded();
      const chat = await ensureGatewayServesSessions();
      if (ownStart && !retryRepairedGateway) await repairWhatOwnStartNamed(ownStart, chat);
    },
    failFast: true,
    // The gateway is absent by design on this SKU — port 18789 is closed and
    // the unit is masked — so this step could only ever throw. It also
    // directly contradicted the step before it: post_update's smoke test
    // fails the install if anything IS listening on 18789.
    applies: () => !gatewayIsAbsent(),
  },
  {
    // llama-server onto the llama.cpp commit this release pins
    // (install.sh's step_llamacpp_runtime). install.sh only ever asked whether
    // a llama-server was THERE, and no update asked at all, so a box kept the
    // build it was born with through every pin move — one was still on a May
    // build that rejects `--embd-normalize`, and its memory embedder could not
    // start (TASK-2166).
    //
    // A box already on the pin answers in one `--version` probe. One that is
    // not compiles llama.cpp with CUDA once — 25 min measured on an 8 GB Orin
    // Nano with the assistant up beside it (four compile jobs; a fresh
    // install's 19 min runs six) — in a tree beside the build it runs on,
    // which keeps working until the new one is swapped in and has started. Last, after the gateway is verified, so
    // a slow compile never stands between the owner and a working assistant.
    // Not failFast, and advisory on an overrun: a box that could not rebuild
    // keeps its old (working) llama-server and says so on a CLAWBOX-WARN
    // line, a warning on the update rather than a failed one.
    //
    // Not on a PC: install-x64.sh builds llama.cpp its own way, and neither
    // x64 root dispatcher has this step.
    id: "llamacpp_runtime",
    label: "Updating the local AI runtime",
    timeoutMs: 90 * 60_000,
    requiresRoot: true,
    advisoryOnOverrun: true,
    applies: () => !onX64Host(),
  },
  // Two steps are deliberately NOT on this list any more (owner's rulings,
  // 2026-09-17).
  //
  // `performance_mode` ("Setting the power profile") ran second, ahead of
  // apt_update. Until that morning it APPLIED the pinned profile there — one
  // step before the npm install three field boxes died in on 2026-09-16 — and
  // for a few hours after it unpinned for the update's length instead. Now the
  // update does not touch the power profile at all: the box keeps the profile
  // it booted with, and clawbox-performance.service applies the persisted or
  // default one when the update ends (rebuild_reboot restarts it, or reboots). install.sh's
  // step_performance_mode still runs on a full install and by hand, and its
  // update_owns_the_box guard stays for a hand-run step while an update is in
  // flight.
  //
  // `verify_build_identity` ("Verifying the new build matches the code") was
  // the last step. It ran verify-build-identity.sh against HEAD after
  // post_update, and post_update is a self-updating step: install.sh's
  // bootstrap block does `git fetch` + `reset --hard origin/<branch>` before
  // it runs, so a commit pushed to the branch DURING the update moved the
  // checkout past the build and the whole run ended red over a box that was
  // fine. The build is still verified where it cannot drift — install.sh's
  // do_rebuild runs the same script right after `bun run build`, in the same
  // process, against the commit it just built — and CI runs it on every PR.
];

/**
 * Evaluated per run, never memoized: the edition is read from a root-owned
 * file that post_update itself can re-bake (step_edition_lock migrates a
 * pre-3.x box onto /etc/clawbox/edition.env), so a list frozen at module load
 * could describe the wrong SKU.
 *
 * Callers must resolve this ONCE and feed the same array to both `state.steps`
 * and the runner — `runUpdate` addresses `state.steps[i]` by position, so two
 * independently-filtered lists would silently label every step after the first
 * omission with its neighbour's name.
 */
function applicableSteps(): UpdateStepDef[] {
  return UPDATE_STEPS.filter((step) => !step.applies || step.applies());
}

/**
 * Either kind of PC: the desktop integration package or install-x64.sh. A
 * host file that cannot be judged answers "no" — the appliance's reading,
 * the same one `rebuiltByOwner` takes.
 */
function onX64Host(): boolean {
  try {
    return hasX64DesktopIntegration(PROJECT_DIR) || hasX64Install(PROJECT_DIR);
  } catch {
    return false;
  }
}

/**
 * Runs a root-privileged step via the clawbox-root-update@ systemd template
 * service. The main service runs as clawbox with NoNewPrivileges=true, so the
 * escalation is systemd's: the template service runs as root.
 *
 * Through the root-owned launcher, not `systemctl start` directly. This used to
 * be an unprivileged systemctl call authorised by the unscoped polkit
 * `manage-units` grant -- the same action that authorises `systemd-run`, i.e.
 * arbitrary root with no password. TASK-539.
 */
async function execAsRoot(stepId: string, timeoutMs: number): Promise<void> {
  const startedAt = monotonicNow();
  // The unit's own output, into the update's raw log as it is written. Read
  // from the journal, beside the dispatch: nothing about how the step is
  // started, timed or torn down changes.
  const follow = followUpdateUnit(stepId);
  try {
    await startRootStep(stepId, { timeoutMs: timeoutMs + 30_000 });
    await follow.finish();
  } catch (err) {
    const killed = (err as { killed?: boolean }).killed === true;
    // An overrun unit runs on, and so does the read of its journal.
    if (killed) follow.settleThenFinish();
    else await follow.finish();
    // When OUR timeout kills the blocking `systemctl start`, the unit itself
    // usually keeps running (it has its own much larger TimeoutStartSec) and
    // often finishes fine in the background. Report that as a budget overrun
    // — otherwise the caller dresses up the unit's most recent (often
    // successful) log line as the failure, which is how a healthy update
    // once showed "failed: Linkdown routing sysctl installed".
    if (killed) {
      const waitedS = Math.round((monotonicNow() - startedAt) / 1000);
      throw new BudgetOverrunError(
        `${stepId} was still running after ${waitedS}s — gave up waiting (it may finish on its own in the background)`,
      );
    }
    throw err;
  }
}

async function waitForRootStepToSettle(stepId: string): Promise<void> {
  const serviceName = rootStepUnit(stepId);
  const deadline = monotonicNow() + ROOT_STEP_SETTLE_TIMEOUT_MS;
  while (monotonicNow() < deadline) {
    try {
      const { stdout } = await execFile(
        "/usr/bin/systemctl",
        ["show", serviceName, "-p", "ActiveState", "--value"],
        { timeout: 10_000 },
      );
      if (/^(?:inactive|failed)$/.test(stdout.trim())) {
        await finishUpdateUnitFollows(stepId);
        return;
      }
    } catch {
      // A transient systemd query failure must not unmask a still-running
      // writer. Keep the gateway quiesced and retry within the unit ceiling.
    }
    await delay(2_000);
  }
  throw new Error(`${stepId} did not settle before its root service timeout`);
}

/** Said once a gateway stop went ahead over agent work it had waited for: a card, and the journal. */
async function warnStoppedOverAgentWork(stepId: string, active: number, waitedMs: number): Promise<void> {
  const message = `The update waited ${formatWaited(waitedMs)} for ${describeAgentRuns(active)} to finish, `
    + `then stopped the assistant anyway, which may have cut ${active === 1 ? "it" : "them"} short.`;
  console.warn(`[Updater] ${stepId}: ${message}`);
  if (!runtime.state.warnings) runtime.state.warnings = [];
  const card = runtime.state.warnings.find((w) => w.code === UPDATE_BUSY_WAIT_EXPIRED);
  if (card) card.message = message;
  else runtime.state.warnings.push({ code: UPDATE_BUSY_WAIT_EXPIRED, message });
  // A card the store would not keep must not stop the update, nor strand a drain lease.
  await persistWarnings().catch((err) => {
    console.warn(`[Updater] ${stepId}: could not save the card: ${err instanceof Error ? err.message : String(err)}`);
  });
}

/**
 * The gateway's own drain for a stop (`drainGatewayForStop`): admission
 * closes, admitted work settles, bounded like `gateway restart --safe`.
 * Returns the lease to resume once the stop is done, or null when none is held.
 */
async function drainGatewayBeforeStop(stepId: string): Promise<string | null> {
  const startedAt = Date.now();
  let lastActive = -1;
  const outcome = await drainGatewayForStop({
    call: gatewayCall,
    requestId: `clawbox-update-${stepId}-${startedAt}`,
    maxMs: GATEWAY_DRAIN_MAX_MS,
    released: () => runtime.ignoreBusy === true,
    onDraining: (active, waitedMs) => {
      runtime.state.busyWait = {
        phase: "draining", active, startedAt, until: startedAt + GATEWAY_DRAIN_MAX_MS, leftMs: Math.max(0, GATEWAY_DRAIN_MAX_MS - waitedMs),
      };
      showRunningStepDetail(`Waiting for ${describeAgentRuns(active)}…`);
      if (active !== lastActive) {
        lastActive = active;
        console.log(`[Updater] ${stepId}: gateway admission closed, draining ${describeAgentRuns(active)} before the stop`);
      }
    },
  });
  switch (outcome.kind) {
    case "unavailable":
      console.log(`[Updater] ${stepId}: no gateway drain (${outcome.reason}) — stopping it the plain way`);
      // A lease the drain took before it broke off is handed back after the stop.
      return outcome.suspensionId ?? null;
    case "ready":
      console.log(`[Updater] ${stepId}: gateway drained${outcome.waitedMs >= 1_000 ? ` after ${formatWaited(outcome.waitedMs)}` : ""} — stopping it`);
      return outcome.suspensionId;
    case "expired":
      await warnStoppedOverAgentWork(stepId, outcome.active, outcome.waitedMs);
      return outcome.suspensionId;
    case "released":
      return outcome.suspensionId;
  }
}

/**
 * Hold a gateway stop back for the agent work it would cut short (GitHub
 * #1269), then run `stop`.
 *
 * First the busy wait: up to `CLAWBOX_UPDATE_BUSY_WAIT_MS` (15 min) for the
 * runs `activeAgentWork` counts, with admission open and the step saying
 * "Waiting for N agent runs…". Then, with `drain`, the gateway's own drain
 * (`drainGatewayBeforeStop`). A wait that runs out goes ahead and says so on a
 * card; "Update anyway" (`runtime.ignoreBusy`, at start or mid-wait) skips
 * whatever is left of both, and the stop is the plain one it always was.
 *
 * `drain: false` for a stop that comes long after this returns (the rebuild's
 * build pause and its restart or reboot): a lease is two minutes, and closing
 * admission for a whole build would take the owner's chat away for nothing.
 *
 * The drain lease is released when `stop` returns or throws. Its gateway has
 * usually exited by then and taken the lease with it; one that was never
 * stopped (the step failed first) gets its admission back at once instead of
 * when the lease runs out.
 */
async function withGatewayStopHeldForAgentWork<T>(
  stepId: string,
  options: { drain: boolean },
  stop: () => Promise<T>,
): Promise<T> {
  let lease: string | null = null;
  if (runtime.ignoreBusy) {
    console.log(`[Updater] ${stepId}: "Update anyway" — stopping the gateway without waiting for agent work`);
  } else {
    const maxMs = updateBusyWaitMs();
    // What the owner is told is the latest stop: a drain may follow the wait.
    const latestStopMs = maxMs + (options.drain ? GATEWAY_DRAIN_MAX_MS : 0);
    const startedAt = Date.now();
    let lastLogged = "";
    try {
      const waited = await waitForAgentWork({
        maxMs,
        read: () => activeAgentWork(),
        released: () => runtime.ignoreBusy === true,
        onWaiting: (work, waitedMs) => {
          runtime.state.busyWait = {
            phase: "waiting", active: work.total, startedAt, until: startedAt + latestStopMs, leftMs: Math.max(0, latestStopMs - waitedMs),
          };
          showRunningStepDetail(`Waiting for ${describeAgentRuns(work.total)}…`);
          const described = describeAgentWork(work);
          if (described !== lastLogged) {
            lastLogged = described;
            console.log(`[Updater] ${stepId}: waiting for ${described} to finish before the gateway stops (at most ${formatWaited(maxMs)})`);
          }
        },
      });
      if (waited.kind === "expired") await warnStoppedOverAgentWork(stepId, waited.work.total, waited.waitedMs);
      if (waited.kind === "idle" && lastLogged) console.log(`[Updater] ${stepId}: agent work finished after ${formatWaited(waited.waitedMs)}`);
      if (options.drain && waited.kind === "idle" && !runtime.ignoreBusy) lease = await drainGatewayBeforeStop(stepId);
    } finally {
      // Only a hold that said something takes its line back down.
      if (runtime.state.busyWait) {
        runtime.state.busyWait = undefined;
        showRunningStepDetail(undefined);
      }
    }
  }
  try {
    return await stop();
  } finally {
    if (lease) await resumeGatewayAdmission(lease);
  }
}

/** Run root steps that mutate OpenClaw without a live gateway/SQLite writer. */
async function execAsRootWithGatewayQuiesced(stepId: string, timeoutMs: number): Promise<void> {
  await withGatewayStopHeldForAgentWork(stepId, { drain: true }, () => execAsRootQuiesced(stepId, timeoutMs));
}

async function execAsRootQuiesced(stepId: string, timeoutMs: number): Promise<void> {
  const startedAt = Date.now();
  await withGatewayQuiesced(async () => {
    gatewayNeedsRecovery = true;
    const olderCore = stepId === "openclaw_install" ? await prepareOlderCoreInstall() : null;
    try {
      await execAsRoot(stepId, timeoutMs);
    } catch (err) {
      if (!(err instanceof BudgetOverrunError)) throw err;

      // The blocking systemctl client timed out, not the root unit. Keep the
      // runtime mask in place until the unit truly exits, otherwise the
      // advisory-overrun path would launch gateway_verify against it.
      await waitForRootStepToSettle(stepId);
      if (rootStepResultFailed(await getRootStepResult(stepId))) {
        throw new Error(
          (await readRootStepFailure(stepId, startedAt)) ?? `${stepId} failed after exceeding its wait budget`,
        );
      }
      throw err;
    } finally {
      if (olderCore) await finishOlderCoreInstall(olderCore);
    }
  });
}

/**
 * The owner's "Back up and update anyway" to an older OpenClaw, around the
 * install the TARGET branch's scripts run (harness-downgrade-backup.ts says
 * why this side does it): with the gateway stopped, the client credentials go
 * aside when the state database is on a schema the older core cannot open (the
 * installer sets that one aside next); afterwards they come back if it did not,
 * and the config's version stamp is lowered to the core now installed. Only
 * under an authorisation that names exactly the core this step installs.
 */
async function prepareOlderCoreInstall(): Promise<{ target: string; backupDir: string; stateDir: string } | null> {
  let older: { target: string; backupDir: string; stateDir: string };
  let move: boolean;
  try {
    const target = await readPinnedOpenclawVersion();
    const backupDir = await downgradeBackupDirFor(target);
    if (!backupDir) return null;
    older = { target, backupDir, stateDir: openclawStateDir() };
    const onDisk = statePath() ? readStateSchemaVersion() : null;
    const supported = openclawStateSchemaFor(target);
    move = onDisk !== null && supported !== null && onDisk > supported;
  } catch (err) {
    console.warn("[Updater] could not set the client credentials aside for the older core:", err instanceof Error ? err.message : err);
    return null;
  }
  // A move that fails stops the step here, before the installer moves the state
  // database without them (moveSqlite has put back whatever it had moved).
  if (move && await setAsideClientCredentials(older.stateDir, older.backupDir)) {
    console.log(`[Updater] set aside ${path.join(older.stateDir, "client", "credentials.sqlite")} with the state database OpenClaw ${older.target} cannot open`);
  }
  return older;
}

async function finishOlderCoreInstall(older: { target: string; backupDir: string; stateDir: string }): Promise<void> {
  try {
    if (await putBackClientCredentials(older.stateDir, older.backupDir)) {
      console.log("[Updater] the state database stayed in place, so its client credentials were put back beside it");
    }
    if (await readPkgVersion(OPENCLAW_PKG) === older.target && await lowerConfigStamp(CONFIG_PATH, older.target, older.backupDir)) {
      console.log(`[Updater] ${CONFIG_PATH}'s version stamp now names OpenClaw ${older.target}; the file as it was is in ${older.backupDir}`);
    }
  } catch (err) {
    console.warn("[Updater] could not finish the older core's switch:", err instanceof Error ? err.message : err);
  }
}

/**
 * install.sh's own line for a fast path that ran, as the journal carries it.
 * ANCHORED to the start of the line: the fast-only step prints no doctor or npm
 * transcript, but a line that merely quotes this one is not this box taking it.
 */
const OPENCLAW_FAST_PATH_LINE = /^OpenClaw refresh: fast path\b/;

/**
 * Ask a root step's fast variant first, with the gateway left running, and say
 * whether it took the fast path.
 *
 * The update's `openclaw_install` runs with the gateway quiesced — masked,
 * stopped, restarted afterwards — which costs minutes and the owner's chat even
 * when the core is already at the pin. A quiesced gateway also fails one of the
 * facts install.sh's fast path rests on, so that path can only be asked for
 * BEFORE the quiesce, by `openclaw_install_fast`: it takes the fast path when
 * every fact holds and otherwise changes nothing. Anything but its own
 * "fast path" line — a full-path answer, a runner that does not know the step,
 * a failure, a journal that cannot be read — answers false, and the caller
 * runs the full step exactly as before.
 */
async function rootStepTookFastPath(stepId: string, timeoutMs: number): Promise<boolean> {
  const startedAt = Date.now();
  showRunningStepDetail("Checking whether OpenClaw is already up to date");
  try {
    await execAsRoot(stepId, timeoutMs);
  } catch (err) {
    // Never start the quiesced full step beside a check that is still running.
    if (err instanceof BudgetOverrunError) await waitForRootStepToSettle(stepId);
    console.warn(
      `[Updater] ${stepId} did not answer (${err instanceof Error ? err.message : String(err)}) — running the full step`,
    );
    return false;
  } finally {
    showRunningStepDetail(undefined);
  }
  await collectRootStepWarnings(stepId, startedAt);
  const journal = await readRootStepJournal(stepId, startedAt);
  const fast = journal.split(/\r?\n/).some((line) => OPENCLAW_FAST_PATH_LINE.test(line.trim()));
  console.log(fast
    ? `[Updater] ${stepId}: OpenClaw is already current — fast path taken, gateway left running`
    : `[Updater] ${stepId}: the full step is needed — running it with the gateway quiesced`);
  return fast;
}

/**
 * The steps a PC installed with install-x64.sh runs as the desktop owner, never
 * through a root unit: the two that move and rebuild the checkout (see
 * syncCheckoutAsOwner and updateClawBoxAsOwner).
 */
const X64_INSTALL_OWNER_STEPS: ReadonlySet<string> = new Set(["bootstrap_updater", RESTART_STEP_ID]);

/**
 * Whether this box's restart step rebuilds as the owner (install-x64.sh, no
 * integration package). For the continuation, which runs on every status poll
 * and at boot: a host file that cannot be judged answers "no" here — the
 * appliance's stricter reading — and the next update reports it properly.
 */
function rebuiltByOwner(): boolean {
  try {
    return !hasX64DesktopIntegration(PROJECT_DIR) && hasX64Install(PROJECT_DIR);
  } catch {
    return false;
  }
}

/** What one half of a run on such a PC skipped, and the card that says so. */
interface X64SkippedSteps {
  code: string;
  labels: string[];
}

/**
 * Everything THIS dispatch of a root step wrote, or "" if it cannot be read.
 * The whole run, not a slice of it: its readers look for a line that can sit
 * anywhere in it (the fast-path line comes early, doctor's output after it).
 */
async function readRootStepJournal(stepId: string, sinceMs: number): Promise<string> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/journalctl",
      rootStepJournalArgs(stepId, { sinceMs }),
      { timeout: 10_000, maxBuffer: ROOT_STEP_JOURNAL_MAX_BUFFER },
    );
    return String(stdout ?? "");
  } catch {
    return "";
  }
}

/** `systemctl show <unit> -p ExecMainStatus --value` — kept while a failed unit stays loaded. */
async function getRootStepExitStatus(stepId: string): Promise<string | null> {
  try {
    const { stdout } = await execFile(
      "/usr/bin/systemctl",
      ["show", rootStepUnit(stepId), "-p", "ExecMainStatus", "--value"],
      { timeout: 10_000 },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * A root step on a PC installed with install-x64.sh: run it, and when the root
 * helper installed there cannot run it at all, skip it with one warning instead
 * of failing the update.
 *
 * "Cannot run it at all" is read off what the dispatcher and the installer copy
 * SAID in this run (classifyX64RootStepGap) — a step it ran and that failed
 * stays a failure, with the appliance's own failure reading. The launcher
 * being unreachable is the same answer one level up. Either way nothing on the
 * root side changed, so going on is safe: these are system-package and
 * OpenClaw steps, and the part of the update that is ClawBox itself runs as the
 * owner. A helper that learns a step later (the owner re-runs the installer's
 * root_step_contract, which the card names) simply starts running it.
 *
 * No outer gateway quiesce: the appliance's needs a root-owned maintenance
 * helper this PC does not have, and install-x64.sh's own OpenClaw step stops
 * and restarts the gateway around its migration.
 */
async function execX64InstallRootStep(step: UpdateStepDef, startedAt: number, skipped: X64SkippedSteps): Promise<void> {
  try {
    await execAsRoot(step.id, step.timeoutMs);
    return;
  } catch (err) {
    if (err instanceof BudgetOverrunError) throw err;
    const launcherUnavailable = (err as { rootStepUnavailable?: boolean } | null)?.rootStepUnavailable === true;
    const journal = launcherUnavailable ? "" : await readRootStepJournal(step.id, startedAt);
    const gap = launcherUnavailable
      ? "launcher"
      : journal.trim()
        ? classifyX64RootStepGap(journal)
        : classifyX64RootStepExit(await getRootStepExitStatus(step.id));
    if (!gap) throw err;
    console.warn(`[Updater] ${step.label}: this PC's root helper cannot run ${step.id} (${gap}) — skipped`);
    if (!skipped.labels.includes(step.label)) skipped.labels.push(step.label);
    const message = x64SkippedStepsWarning(skipped.labels, PROJECT_DIR);
    if (!runtime.state.warnings) runtime.state.warnings = [];
    const card = runtime.state.warnings.find((w) => w.code === skipped.code);
    if (card) card.message = message;
    else runtime.state.warnings.push({ code: skipped.code, message });
    await persistWarnings();
  }
}

let cachedTargetVersion: string | null = null;
let targetVersionCacheTime = 0;
const TARGET_VERSION_CACHE_TTL = 60_000; // Cache failures for 60s to avoid repeated git ls-remote
// A version check that SAW origin is good for half an hour: the desktop asks
// every 30 min and every open Settings tab asks too, and each uncached answer
// is three git round-trips to origin (1.6–2.3 s measured on the laptop, more on
// a Jetson's WiFi), so the 60 s TTL meant nearly every poll paid them. A refusal
// keeps the short TTL, so a box that could not reach the releases asks again
// soon; `?force=1` (Settings → Check for updates) and a finished update still
// drop the cache at once (invalidateVersionCache).
const VERSION_INFO_GOOD_TTL = 30 * 60_000;

// ASKED PER CALL, never frozen at import. `findOpenclawBin()` remembers only the
// MANAGED core's path; a fallback answer ("openclaw", or a second core under
// /usr) describes a box whose managed core is not there YET, and a constant
// captured while that was true outlives it for the life of the web server —
// this module is loaded at boot by instrumentation. install.sh now REMOVES a
// second core under /usr during `openclaw_install`, so a frozen copy of that
// path would be an ENOENT for the doctor and the validate that follow it in
// the OpenClaw-only flow, which restarts no web server (2026-09-18).
const openclawBin = (): string => findOpenclawBin();
const OPENCLAW_PKG = "/home/clawbox/.npm-global/lib/node_modules/openclaw/package.json";
const CLAWBOX_PKG = path.join(PROJECT_DIR, "package.json");

/** `openclaw --version`'s output, or null when the core cannot be run. */
async function readOpenclawBanner(): Promise<string | null> {
  try {
    const { stdout } = await execFile(openclawBin(), ["--version"], { timeout: 10_000 });
    return String(stdout ?? "");
  } catch {
    return null;
  }
}

/**
 * The pin as written: OPENCLAW_PIN_VERSION, else the pin file's text. Null when
 * neither can be read. Unlike readPinnedOpenclawVersion there is no compiled
 * fallback here, so a pin that was never read can never make the step skip.
 */
async function readOpenclawPinText(): Promise<string | null> {
  const envPin = process.env.OPENCLAW_PIN_VERSION?.trim();
  if (envPin) return envPin;
  try {
    const raw: unknown = await readFile(OPENCLAW_TARGET_FILE, "utf-8");
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

/** The desktop integration's host file (build-package.py): its owner's home and the core's npm prefix. */
const X64_INTEGRATION_ENV = "/etc/clawbox/x64-integration.env";

/**
 * Whether the desktop integration's core step still has an earlier run's core
 * replacement to settle. That covers a pending marker, a staged core and links
 * set aside, the same facts clawbox-x64-step.sh::openclaw_core_settled reads.
 * The step settles them even when the core is already at the pin: a power loss
 * after the new tree went live and before its state migration finished leaves
 * exactly that box. Anything that cannot be read answers true, and the step runs.
 */
async function desktopCoreReplacementPending(): Promise<boolean> {
  try {
    const env: unknown = await readFile(X64_INTEGRATION_ENV, "utf8");
    if (typeof env !== "string") return true;
    const value = (key: string) => new RegExp(`^${key}=(/[A-Za-z0-9_./-]+)$`, "m").exec(env)?.[1] ?? null;
    const prefix = value("NPM_PREFIX");
    const home = value("INSTALL_HOME");
    if (!prefix || !home) return true;
    const present = (p: string) => existsSync(p) || lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() === true;
    if (present(path.join(prefix, ".openclaw-migration-pending")) || present(path.join(prefix, ".openclaw-stage"))) {
      return true;
    }
    const points = path.join(home, "backups", "openclaw-core-update");
    if (!existsSync(points)) return false;
    return readdirSync(points).some((point) => present(path.join(points, point, "set-aside-links.txt")));
  } catch {
    return true;
  }
}

/**
 * The OpenClaw on this box when it is provably newer than `pin`, else null: an
 * update keeps that core (install.sh's openclaw_newer_core_kept). Read from its
 * package.json; an x64 PC has the core elsewhere, so there it is asked itself.
 */
async function openclawNewerThan(pin: string | null): Promise<string | null> {
  const installed = await installedOpenclaw();
  return (compareHarnessVersions(pin, installed) ?? 0) < 0 ? installed : null;
}

async function installedOpenclaw(): Promise<string | null> {
  const installed = await readPkgVersion(OPENCLAW_PKG);
  if (installed || !onX64Host()) return installed;
  return installedOpenclawVersion(await readOpenclawBanner());
}

/**
 * May the full update skip `openclaw_install` on this x64 PC? Only when the
 * installed core's `--version` equals the pin exactly (openclawUpdateSkip),
 * and, on the desktop integration, when no earlier core replacement is left
 * to settle.
 */
async function openclawStepSkip(desktopIntegration: boolean): Promise<OpenclawUpdateSkip> {
  const [banner, pin] = await Promise.all([readOpenclawBanner(), readOpenclawPinText()]);
  const decision = openclawUpdateSkip(banner, pin);
  if (decision.skip && desktopIntegration && await desktopCoreReplacementPending()) {
    console.log("[Updater] OpenClaw is at the pin, but an earlier core replacement is still to be settled; running the step");
    return { skip: false, version: null };
  }
  return decision;
}

interface ComponentVersionInfo {
  current: string | null;
  target: string | null;
  /**
   * `null` where the check could not look — see `remote` below.
   *
   * INVARIANT: null only ever travels with `target: null`, which is what makes
   * it safe at every reader. They resolve the field as
   * `updateAvailable ?? <compare current against target>`, and `??` does NOT
   * treat null like false — false short-circuits, null falls through to the
   * comparison — so the two agree only because a comparison against a null
   * target is false as well. A null beside a real target would put the Update
   * button on a box nobody compared, and `/update/status` and `device_status`
   * would then disagree about it.
   */
  updateAvailable?: boolean | null;
}

interface VersionInfo {
  clawbox: ComponentVersionInfo & { current: string };
  openclaw: ComponentVersionInfo;
  /**
   * Only on a box whose OpenClaw is provably newer than the pin — of the update
   * waiting for it, else of the build it runs: what is installed, and that pin,
   * the version ClawBox tested. Updates keep the newer core.
   */
  openclawKept?: { installed: string; tested: string };
  /**
   * The Hermes agent, reported ONLY on the SKUs that ship it (`hermes` and
   * `dual`). Absent — not null — on `openclaw`, so the field's presence is
   * itself the "this device has a Hermes to talk about" signal and the UI
   * never has to guess.
   */
  hermes?: ComponentVersionInfo;
  /**
   * Which harnesses this device actually has. The About screen needs it to
   * decide which version rows are meaningful: a Hermes box has no OpenClaw
   * at all, so an "OpenClaw: not installed" row there is noise, not news.
   *
   * Additive: an older client that ignores this field renders exactly as
   * before.
   */
  edition: EditionName;
  /**
   * Whether this check could actually reach the update remote.
   *
   * Without it "no update available" is unfalsifiable: a device GitHub is
   * refusing produces exactly the same payload as a device that is genuinely
   * current, and the one screen whose job is "should I update?" answers
   * "You're up to date" (TASK-655, fleet-wide, measured 2026-09-02).
   */
  remote: RemoteReachability;
}

/**
 * How the last real tag lookup went. Kept beside `cachedTargetVersion` and
 * invalidated with it, so a cached version and the reachability that produced
 * it can never disagree.
 */
let lastTagRemote: RemoteReachability = REMOTE_REACHABLE;

let cachedVersionInfo: VersionInfo | null = null;
let versionInfoCacheTime = 0;

export function invalidateVersionCache(): void {
  cachedVersionInfo = null;
  versionInfoCacheTime = 0;
  // Also drop the git ls-remote / npm view cache so a "force" refresh
  // actually re-fetches origin tags and the npm registry, not just the
  // memoized result of the last lookup.
  cachedTargetVersion = null;
  targetVersionCacheTime = 0;
  lastTagRemote = REMOTE_REACHABLE;
}

/**
 * Compare two semver tags ("v2.2.3" vs "v2.2.2"). Returns negative if a<b,
 * positive if a>b, 0 if equal. Non-semver inputs sort as 0.
 *
 * Splits on both "." and "-" so a re-release suffix like "2026.5.3-1" sorts
 * *after* "2026.5.3" — without this, "3-1" parses as NaN→0 and the newer
 * release reads as older.
 */
function compareSemverTags(a: string, b: string): number {
  const parse = (t: string) => t.replace(/^v/, "").split(/[.-]/).map((n) => Number(n) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Read the `version` field from a package.json, or null if unreadable. */
async function readPkgVersion(pkgPath: string): Promise<string | null> {
  try {
    const raw = await readFile(pkgPath, "utf-8");
    return (JSON.parse(raw) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}

/**
 * The installed ClawBox version, read from package.json at runtime.
 *
 * Deliberately NOT `NEXT_PUBLIC_APP_VERSION`: that's baked at build time (from
 * package.json, by next.config.ts), so when a device syncs new code + package.json
 * without a clean Next rebuild, the baked value goes stale — the device then mis-reports
 * its own version and keeps offering an update it already installed. package.json
 * is rewritten by the git sync, so it always reflects the running release.
 * Falls back to the build-time value, then "unknown", if the file is unreadable.
 *
 * Exported so release-identity.test.ts can hold this `clawbox.current` to the
 * same release as About's fallback and the What's new card, against the
 * shipped package.json rather than a mocked read.
 */
export async function readClawboxVersion(): Promise<string> {
  const v = await readPkgVersion(CLAWBOX_PKG);
  if (v) return v.startsWith("v") ? v : `v${v}`;
  return process.env.NEXT_PUBLIC_APP_VERSION || "unknown";
}

/**
 * The installed Hermes agent version, or null if it cannot be determined.
 *
 * The caller MUST gate this on the edition: `openclaw` boxes have no Hermes
 * binary, and spawning one there would be a guaranteed ENOENT on every
 * version read. It is only ever reached from getVersionInfo(), whose whole
 * result is cached for TARGET_VERSION_CACHE_TTL, so the About screen polling
 * for versions cannot turn into a subprocess storm.
 *
 * Never throws: a device mid-upgrade (the Hermes installer briefly replaces
 * the venv the shim execs) should report an unknown version for a few
 * seconds, not fail the whole version endpoint that ClawBox's own update
 * tile also depends on.
 *
 * TASK-613: remove once hermes-agent#104275 lands (HERMES_DISABLE_UPDATE_CHECK
 * / updates.check). `hermes --version` is the one hermes call that runs the
 * agent's passive update check, and every six hours the first probe pays for a
 * `git fetch` plus a GitHub compare inside the 10 s allowed for the whole call
 * — after which this reads a timeout and answers null over an agent that is
 * running perfectly. `silenceUpdateCheck` asks for the same banner without it,
 * and falls back to the plain call if it cannot.
 */
async function readHermesVersion(): Promise<string | null> {
  try {
    const { code, stdout } = await runHermesCli(["--version"], {
      timeoutMs: 10_000,
      silenceUpdateCheck: true,
    });
    if (code !== 0) return null;
    return parseHermesVersion(stdout);
  } catch {
    return null;
  }
}

export interface PinnedBranchCheck {
  target: { branch: string; currentSha: string; targetSha: string } | null;
  remote: RemoteReachability;
  /**
   * The channel the comparison was made on (src/lib/update-channel.ts):
   * `branch` — the branch rules every Jetson follows — or `workstation`; null
   * when the channel itself could not be decided, which `remote` says.
   */
  channel: UpdateChannel["kind"] | null;
}

/**
 * Compare the device against the branch it follows on origin: the
 * Workstation channel's branch on a ClawBox Workstation, else its pinned
 * branch.
 *
 * The fetch outcome is RETURNED, not swallowed. It used to be
 * `.catch(() => {})`, after which HEAD was compared against whatever
 * `origin/<branch>` the last successful fetch had left: on a box GitHub was
 * refusing, that is HEAD itself, so the answer was "no update" and the About
 * screen said "You're up to date" about a check that never happened
 * (TASK-655).
 */
export async function getPinnedBranchTarget(projectDir: string): Promise<PinnedBranchCheck> {
  let channel: UpdateChannel;
  try {
    channel = currentUpdateChannel(projectDir);
  } catch (err) {
    if (!(err instanceof UpdateChannelError)) throw err;
    // No channel, no comparison — and never the pin's branch in its place.
    return { target: null, remote: { reachable: false, cause: "device", reason: err.message }, channel: null };
  }
  // The Workstation channel's branch, whatever the pin says (resolveUpdateBranch's rule 0).
  if (channel.kind === "workstation") return compareWithOrigin(projectDir, channel.ref, "workstation");

  let branch: string;
  try {
    branch = (await readFile(path.join(projectDir, ".update-branch"), "utf-8")).trim();
  } catch (err) {
    // Only "there is no file" means "no branch is recorded". Any other read
    // error is a pin that IS there and could not be read.
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
      return { target: null, remote: noUpdateBranchReason(), channel: "branch" };
    }
    branch = "";
  }
  // No branch recorded — missing file or an empty one. Follow the branch the
  // updater would resolve, `main` by default, instead of declining to look:
  // a box in that state could not see a release waiting for it (TASK-1213).
  if (!branch) branch = (await resolveEffectiveUpdateBranch(projectDir)).branch;
  else if (!isSafeBranch(branch)) return { target: null, remote: noUpdateBranchReason(), channel: "branch" };

  return compareWithOrigin(projectDir, branch, "branch");
}

/**
 * origin answered that the channel's branch does not exist: forget the local
 * copy of it, as `git fetch --prune` would. A copy left from before the branch
 * was deleted is otherwise a version every local reader still sees — the
 * What's new panel reads its package.json, the drift report its tip — while
 * the check says nothing has been released. Best effort: a ref that cannot be
 * removed changes no verdict here.
 */
async function dropStaleChannelRef(projectDir: string, branch: string): Promise<void> {
  try {
    await execGit(projectDir, ["update-ref", "-d", `refs/remotes/origin/${branch}`], { timeout: 10_000 });
  } catch {
    // No such ref, or a locked one: nothing to do.
  }
}

/** Fetch `origin <branch>` and compare HEAD with it. */
async function compareWithOrigin(
  projectDir: string,
  branch: string,
  channel: UpdateChannel["kind"],
): Promise<PinnedBranchCheck> {
  // The Workstation channel names the ref it compares against, as step 1's
  // fetch does: a checkout whose `remote.origin.fetch` was narrowed (say, to
  // beta) would otherwise never write `origin/workstation`, and the comparison
  // below would read a missing or stale ref. The branch rules keep the fetch
  // they always made.
  const fetchArgs = channel === "workstation"
    ? ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]
    : ["fetch", "--quiet", "origin", branch];
  const fetched = await readFromOrigin(projectDir, fetchArgs, {
    timeout: 20_000,
    attempts: REMOTE_CHECK_ATTEMPTS,
    retryDelayMs: REMOTE_CHECK_RETRY_DELAY_MS,
  });
  const remote = fetched.remote;
  // origin has no workstation branch: nothing has been released to
  // Workstations. Said as such, and decided here — a stale local
  // `origin/workstation` left by a deleted branch is no target either.
  if (channel === "workstation" && fetched.missingRef) {
    await dropStaleChannelRef(projectDir, branch);
    return {
      target: null,
      remote: { reachable: false, cause: "device", reason: workstationRefMissingReason(branch) },
      channel,
    };
  }
  // The fetch landed but the comparison did not, so this check has NO verdict —
  // a different answer from "no update", and the only one the device is
  // entitled to give. A fetch that failed already carries the better reason.
  const unresolved = (): PinnedBranchCheck => ({
    target: null,
    remote: remote.reachable ? unresolvedTargetReason(branch) : remote,
    channel,
  });
  try {
    const [{ stdout: currentOut }, { stdout: targetOut }] = await Promise.all([
      execGit(projectDir, ["rev-parse", "HEAD"], { timeout: 10_000 }),
      execGit(projectDir, ["rev-parse", `origin/${branch}`], { timeout: 10_000 }),
    ]);
    const currentSha = currentOut.trim();
    const targetSha = targetOut.trim();
    // A missing sha is not parity: `rev-parse` exiting 0 with nothing to say
    // compared empty against empty and read as "equal", so a box with no refs
    // reported itself converged.
    if (!currentSha || !targetSha) return unresolved();
    if (currentSha === targetSha) return { target: null, remote, channel };
    return { target: { branch, currentSha, targetSha }, remote, channel };
  } catch {
    return unresolved();
  }
}

export async function getVersionInfo(): Promise<VersionInfo> {
  // ONE read of the lock for the whole answer (harness.ts says why: install.sh
  // rewrites the file on every update, and each read is a fresh chance to get
  // the "openclaw" default back), and the cache is only an answer for the
  // edition it was made on. Which harnesses are reported, and which of them
  // are offered an update, follow the edition — and a Settings → Harness swap
  // changes it under a web server that keeps running, which then served the
  // pre-swap payload, OpenClaw offer included, for up to 30 minutes.
  const edition = readEdition();
  if (cachedVersionInfo && cachedVersionInfo.edition === edition) {
    const ttl = cachedVersionInfo.remote.reachable ? VERSION_INFO_GOOD_TTL : TARGET_VERSION_CACHE_TTL;
    if (Date.now() - versionInfoCacheTime < ttl) return cachedVersionInfo;
  }

  // hasHermesHarness(), applied to that one read.
  const hasHermes = edition === "hermes" || edition === "dual";
  // openclawIsAbsent() — THE STEP LIST'S OWN PREDICATE — applied to that one
  // read: `openclaw_install` applies exactly where this is false, so the
  // OpenClaw half of this payload offers an update only where the update
  // performs one. On `dual` that is true whichever harness is answering — the
  // full update keeps both harnesses at their pins. On the Hermes edition it is
  // not, and a core still on its disk is no reason to say otherwise: the
  // Settings → Harness swap from OpenClaw leaves the old core there, unused,
  // and this payload used to read its package.json and offer "OpenClaw
  // 2026.10.7 → 2026.10.9" on every desktop start of a box whose update would
  // never touch it. The swap back installs and doctors the pinned core before
  // the lock flips (install.sh harness_swap_to_openclaw), so nothing stale is
  // ever what such a box runs.
  const openclawAbsent = edition === "hermes";
  // One round of concurrent reads. The release remote's check used to wait
  // for the tag ls-remote to finish first for no reason (neither reads the
  // other's answer). The pinned branch's fetch still runs AFTER the tag
  // ls-remote: they are this check's two anonymous requests to GitHub, and the
  // refusal both are retried for is caused by an address sending too many, so
  // they go one after the other rather than as a burst.
  const [[targetVersion, { target: pinnedBranchTarget, remote: pinnedRemote, channel: updateChannel }], openclawCurrent, openclawTarget, rawVersion, hermesCurrent, releaseRemote] = await Promise.all([
    getTargetVersion().then(async (targetVersion) => [targetVersion, await getPinnedBranchTarget(PROJECT_DIR)] as const),
    // Nothing to read on the Hermes edition: there is no OpenClaw to report
    // there (see `openclawAbsent` above).
    openclawAbsent
      ? Promise.resolve(null)
      : execFile(openclawBin(), ["--version"], { timeout: 10_000 })
          .then(({ stdout }) => stdout.trim() || null)
          // Fallback: read version from the installed package.json
          .catch(() => readPkgVersion(OPENCLAW_PKG)),
    // Read the ClawBox-pinned target — NOT npm's latest. The pin file is
    // the canonical source for which OpenClaw the fleet should converge on.
    // Env override (`OPENCLAW_PIN_VERSION`) mirrors install.sh for QA flows.
    // No target on the Hermes edition, where the update installs none.
    openclawAbsent ? Promise.resolve(null) : readPinnedOpenclawVersion(),
    readClawboxVersion(),
    // Gated on the edition, not on a try/catch: the `openclaw` SKU has no
    // hermes binary, so this must never spawn there.
    hasHermes ? readHermesVersion() : Promise.resolve(null),
    checkReleaseRemote(PROJECT_DIR),
  ]);
  // THREE reads of the same question, none of which may be overruled by
  // another one's success. The tag list (getTargetVersion's `ls-remote`, a GET
  // to /info/refs) and the pinned branch's fetch (a POST to /git-upload-pack)
  // can both be refused; the POST far more often, which is what the card
  // measured. And both of them succeed against an `origin` that is a bundle on
  // this device, which is why the address is checked too. Any one of them
  // failing means this check did not see the releases, so the worst answer is
  // what the device reports.
  //
  // The tag list is one of them only on the branch rules, the one channel that
  // offers a tag (see taggedClawboxTarget below): a Workstation whose own
  // branch was fetched and compared has its verdict, whatever the tag lookup
  // met. A channel that could not be decided already says so in pinnedRemote.
  const tagRemote = updateChannel === "branch" ? lastTagRemote : REMOTE_REACHABLE;
  const remote = [releaseRemote, pinnedRemote, tagRemote].find((r) => !r.reachable) ?? REMOTE_REACHABLE;

  // rawVersion is the installed release (e.g. "v3.1.0"); extract the base tag
  // so it compares cleanly against the target tag.
  const baseTag = rawVersion.match(/^(v\d+\.\d+\.\d+)/)?.[1] ?? rawVersion;

  // Only report a target if it's strictly newer than the device's base tag.
  // (A dev box can sit on a local tag ahead of origin's latest release.)
  // Only on the branch rules: a release tag is cut on main, and a Workstation
  // (or a box whose channel could not be decided) installs the workstation
  // branch or nothing — never the tag. Offering it would name a version the
  // update does not install.
  const taggedClawboxTarget = updateChannel === "branch" && targetVersion && compareSemverTags(targetVersion, baseTag) > 0
    ? targetVersion
    : null;
  // `main` is the release channel and its releases are tagged, so a box behind
  // main is offered the release by its name — "v4.1.0", the number in the
  // release notes — rather than `main@<sha>`. Any other branch, or main moved on
  // with no newer tag, is named by its commit: that is what the update installs.
  const clawboxTarget = pinnedBranchTarget
    ? pinnedBranchTarget.branch === "main" && taggedClawboxTarget
      ? taggedClawboxTarget
      : `${pinnedBranchTarget.branch}@${pinnedBranchTarget.targetSha.slice(0, 7)}`
    : taggedClawboxTarget;

  // Offered only when the pin is NEWER than the core on the box: one that is
  // ahead of it (updated by hand) was offered the older pin as an update. What
  // cannot be put in order (no plain version in the banner) is compared as text.
  const installedCore = openclawCurrent?.match(/\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{1,2})?/)?.[0];
  const pinOrder = compareHarnessVersions(openclawTarget, installedCore);
  const openclawBehindPin = !!(openclawTarget && openclawCurrent)
    && (pinOrder === null ? !openclawCurrent.includes(openclawTarget) : pinOrder > 0);
  // The waiting update's own pin: one that has caught up replaces the core, so
  // there is nothing to warn about. OPENCLAW_PIN_VERSION goes before it, as in
  // readPinsAtBranch and install.sh; openclawTarget is that pin already.
  const waitingPin = pinnedBranchTarget && openclawCurrent && !process.env.OPENCLAW_PIN_VERSION?.trim()
    ? (await showAtRef(`origin/${pinnedBranchTarget.branch}`, "config/openclaw-target.txt"))?.trim().split(/\s+/)[0]
    : null;
  const testedCore = waitingPin || openclawTarget;
  // A whole banner, or the bare version of the package.json fallback.
  const coreNow = installedOpenclawVersion(openclawCurrent) ?? openclawCurrent;
  const keepsCore = (compareHarnessVersions(testedCore, coreNow) ?? 0) < 0;

  cachedVersionInfo = {
    clawbox: {
      current: rawVersion,
      target: clawboxTarget,
      // `null`, not `false`, when this check never saw the releases: "there is
      // no update" and "I could not look" are different answers, and `false`
      // was being read as the first. A target found LOCALLY — a drift, a newer
      // tag already on disk — still stands, because that evidence did not come
      // from the remote, which is also what keeps the null to the no-target
      // case the interface's invariant requires: one expression, so the two
      // cannot drift apart.
      updateAvailable: clawboxTarget ? true : remote.reachable ? false : null,
    },
    openclaw: {
      current: openclawCurrent,
      target: openclawCurrent && !openclawBehindPin ? null : openclawTarget,
      updateAvailable: openclawBehindPin,
    },
    ...(keepsCore && coreNow && testedCore ? { openclawKept: { installed: coreNow, tested: testedCore } } : {}),
    // Hermes IS pinned by ClawBox — `HERMES_PIN_COMMIT` in install.sh, which
    // `step_hermes_install` re-checks and repairs on every update, exactly as
    // `config/openclaw-target.txt` does for OpenClaw. What it has no target for
    // is this payload: the pin is a 40-char commit SHA and `hermes --version`
    // answers a release string, so there is nothing here the two can be
    // compared on. `target: null` therefore means "not comparable", not
    // "installed from somewhere ClawBox does not control".
    ...(hasHermes
      ? { hermes: { current: hermesCurrent, target: null, updateAvailable: false } }
      : {}),
    edition,
    remote,
  };
  versionInfoCacheTime = Date.now();
  return cachedVersionInfo;
}

export async function getTargetVersion(): Promise<string | null> {
  if (Date.now() - targetVersionCacheTime < TARGET_VERSION_CACHE_TTL) return cachedTargetVersion;
  try {
    // No `git fetch --tags origin` first. It fed the local tag refs that the
    // old ancestry guard (below) read; since that guard went, nothing reads them
    // — the answer comes from `ls-remote` — and the fetch had become the most
    // expensive request of the check for no answer at all: the remote's default
    // refspec plus `--tags` downloads every branch on origin and every tag's
    // history, anonymously. Its 20 s timeout sat in front of every version
    // check, so a slow link to GitHub spent all of it here before the calls that
    // decide anything had started. Measured 2026-11-03 on the e2e-install box:
    // the fetch hit its timeout, /setup-api/update/status answered after 28 s,
    // and the setup wizard showed "Checking for updates..." for all of it.
    //
    // The AUTHORITATIVE call, and so the one that is retried. It used to get a
    // single attempt: one refused ls-remote then made every surface say the
    // update server could not be reached, and TARGET_VERSION_CACHE_TTL held
    // that answer for 60 s over a refusal that clears in seconds.
    const lsRemote = await readFromOrigin(
      PROJECT_DIR,
      ["ls-remote", "--tags", "--refs", "origin"],
      { timeout: 10_000, attempts: REMOTE_CHECK_ATTEMPTS, retryDelayMs: REMOTE_CHECK_RETRY_DELAY_MS },
    );
    if (!lsRemote.remote.reachable) {
      lastTagRemote = lsRemote.remote;
      cachedTargetVersion = null;
      targetVersionCacheTime = Date.now();
      return null;
    }
    const stdout = lsRemote.stdout;
    // origin answered, on the call the tag answer depends on.
    lastTagRemote = REMOTE_REACHABLE;
    const tags = stdout
      .trim()
      .split("\n")
      .map((line) => line.match(/refs\/tags\/(v.+)$/)?.[1])
      .filter((t): t is string => !!t);
    const semverTags = tags.filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
    if (semverTags.length === 0) {
      cachedTargetVersion = null;
      targetVersionCacheTime = Date.now();
      return null;
    }
    semverTags.sort(compareSemverTags);
    // ClawBox is an appliance: the updater hard-syncs to the configured
    // upstream release branch before rebuilding. Do not require the current
    // device HEAD to be an ancestor of the latest tag; factory-reset or
    // branch-pinned boxes can legitimately sit on a sibling/ref-history path,
    // and the old ancestry guard made those devices show "Latest: -" and
    // "You're up to date" while a newer release was published.
    cachedTargetVersion = semverTags[semverTags.length - 1];
    targetVersionCacheTime = Date.now();
    return cachedTargetVersion;
  } catch (err) {
    const text = errorText(err);
    lastTagRemote = {
      reachable: false,
      refusedAnonymously: isAnonymousFetchRefusal(text),
      reason: refusalReason(err, text),
    };
    cachedTargetVersion = null;
    targetVersionCacheTime = Date.now();
    return null;
  }
}

function createStepStates(steps: UpdateStepDef[]): StepState[] {
  return steps.map((s) => ({ id: s.id, label: s.label, status: "pending" as const }));
}

function createInitialState(steps: UpdateStepDef[]): UpdateState {
  return {
    phase: "idle",
    steps: createStepStates(steps),
    currentStepIndex: -1,
    warnings: [],
  };
}

// Next builds instrumentation and route handlers into independent module graphs.
// A module-local flag therefore describes one bundle, not this server process:
// the boot hook can be running post_update while /update/status reports idle,
// clears its lock and permits a second update. Share the owner and its snapshot
// across all copies in this process; disk markers still bridge actual reboots.
interface UpdaterRuntime {
  state: UpdateState;
  running: boolean;
  continuationInFlight: Promise<boolean> | null;
  /** The continuation's own next ask while it waits on a root unit (askContinuationAgainLater). */
  continuationRecheck?: NodeJS.Timeout | null;
  /** When this process began waiting for the rebuild unit to end, on `monotonicNow()`. */
  rebuildWaitSince?: number | null;
  /** Asks of a wait that failed in a row, so a store that refuses every write is logged sparsely. */
  continuationAskFailures?: number;
  /** The handover wait last got no answer from systemd, and has said so once. */
  handoverUnanswered?: boolean;
  /**
   * The owner's "Update anyway" for THIS run: set when it starts with
   * `ignoreBusy`, or by `releaseBusyWait` while it is waiting. Set by every
   * launch: the continuation's from `UPDATE_IGNORE_BUSY_KEY`.
   */
  ignoreBusy?: boolean;
}
const runtimeKey: unique symbol = Symbol.for("clawbox.updater.runtime.v1");
const processRuntime = globalThis as typeof globalThis & { [runtimeKey]?: UpdaterRuntime };
const runtime = processRuntime[runtimeKey] ??= {
  state: createInitialState(applicableSteps()),
  running: false,
  continuationInFlight: null,
};

/**
 * An update owns the box: one is running, a continuation is being read, or a
 * continuation waits on a root unit with its next ask armed — between two asks
 * as much as during one, so nothing starts a run beside that unit. Truthy, not
 * `!== null`: a fresh process's runtime has no recheck field at all.
 */
export function updateOwned(): boolean {
  return runtime.running || runtime.continuationInFlight !== null || Boolean(runtime.continuationRecheck);
}

export function getUpdateState(): UpdateState {
  return {
    ...runtime.state,
    steps: runtime.state.steps.map((s) => ({ ...s })),
    warnings: (runtime.state.warnings ?? []).map((w) => ({ ...w })),
  };
}

export function resetUpdateState(): void {
  runtime.state = createInitialState(applicableSteps());
  runtime.running = false;
  runtime.continuationInFlight = null;
  cancelContinuationRecheck();
  runtime.rebuildWaitSince = null;
  runtime.continuationAskFailures = 0;
  runtime.handoverUnanswered = false;
}

export type DismissOutcome =
  | { dismissed: true }
  | { dismissed: false; reason: "in-progress" | "not-written"; error: string };

/**
 * Forget a run that has already settled, at the owner's request.
 *
 * The state lives in this process's memory, so a failed run sits in it until
 * the web server restarts — and on 2026-09-05 the step that FAILED was the
 * restart. The System Update page now adopts a failure it did not start
 * (otherwise the owner is shown "1 update available" over a dead update), so
 * without this its Dismiss button could only hide the panel until the window
 * was reopened.
 *
 * Refuses while an update owns the box: this clears no `running` flag on
 * purpose — `resetUpdateState` does, and doing that here would let a second
 * run start beside the one still going. Answers WHY it refused, so the route
 * can say 409 over a live run and 500 over a store that would not take the
 * write, rather than one answer for two different things.
 *
 * The write is AWAITED. It used to be `void set(...)` with an unconditional
 * `true` beside it: the route answered 200, the owner's Dismiss looked like it
 * took, and the record was still on disk for the next poll to raise the same
 * failure from — the false-success class, on the one button whose whole job is
 * to make something go away.
 */
export async function dismissSettledUpdate(): Promise<DismissOutcome> {
  if (updateOwned() || runtime.state.phase === "running") {
    return { dismissed: false, reason: "in-progress", error: "An update is in progress" };
  }
  // The interrupted-run record is part of the result being dismissed. Without
  // this the next idle poll re-reads it and raises the same failure again,
  // which would make it undismissable — so the record goes FIRST, and the
  // in-memory state is only cleared once the disk agrees.
  //
  // …but only when there IS one. Most settled failures carry no record at all —
  // the rebuild-evidence verdict, any failed step, "No internet connection" —
  // and for those the write is a no-op deletion whose failure says nothing
  // about the thing being dismissed. Letting it refuse would make a failed
  // update UNDISMISSABLE on a box whose disk is full: the panel is re-adopted
  // on every reload, and the owner cannot reach the button that retries the
  // update. `getKnown` because "the store could not be read" is not evidence
  // that the key is unset — that store may well hold a record.
  const record = await getKnown(UPDATE_INTERRUPTED_KEY);
  if (!record.known || record.value !== undefined) {
    try {
      await set(UPDATE_INTERRUPTED_KEY, undefined);
    } catch (err) {
      console.warn(
        "[Updater] Could not forget the settled run:",
        err instanceof Error ? err.message : err,
      );
      // The reason travels; the store's own words do NOT. A write that failed
      // on the READ half is a JSON.parse error, and its message quotes a window
      // of data/config.json — which holds both bot tokens and the mailbox
      // password. That belongs in the log, not in an HTTP response body.
      return {
        dismissed: false,
        reason: "not-written",
        error: "The device could not save that change — see the server log.",
      };
    }
    // The step record beside the stamp is inert without it — the verdict's
    // wording and the resume both need the stamp — so taking it too is
    // housekeeping, never a reason to refuse a dismissal the stamp's own
    // removal has just allowed.
    try {
      await set(UPDATE_INTERRUPTED_DETAIL_KEY, undefined);
    } catch { /* a detail with no stamp is ignored by every reader */ }
  }
  // Re-asked after the await: a run can claim the box while the write is in
  // flight, and resetting the state under it would show an empty step list
  // over an update that is going. Through `getUpdateState()` because the
  // compiler holds its narrowing of this module-level binding across the await
  // and would call the second read impossible — which is the whole race.
  if (updateOwned() || getUpdateState().phase === "running") {
    return { dismissed: false, reason: "in-progress", error: "An update is in progress" };
  }
  runtime.state = createInitialState(applicableSteps());
  return { dismissed: true };
}

/**
 * Is this state the remembered-interruption verdict, rather than a failure with
 * a cause of its own?
 *
 * Only that verdict may be taken back by a completion: a rebuild that failed is
 * a different finding, decided from evidence the markers say nothing about.
 */
export function isInterruptedVerdict(reported: UpdateState): boolean {
  return reported.phase === "failed" && (reported.error ?? "").startsWith(INTERRUPTED_MESSAGE_PREFIX);
}

/** The durable half of the verdict: how the run was cut short, and on which step. */
interface InterruptionRecord {
  cause: InterruptionCause;
  step?: string;
  /** Steps that had already failed and been walked past when the run died. */
  failed?: string[];
}

/**
 * What the lock holder's record says about the run that held it. A record from
 * another boot means the box restarted under the run; the same boot means the
 * web server was replaced under it; no record, or no boot id to compare, is
 * "unknown" — worded as it always was.
 */
function interruptionRecordFrom(holder: UpdateLockHolder | null): InterruptionRecord {
  if (!holder) return { cause: "unknown" };
  const rebooted = holderFromAnotherBoot(holder);
  const cause: InterruptionCause = rebooted === null ? "unknown" : rebooted ? "reboot" : "replaced";
  return {
    cause,
    ...(holder.step ? { step: holder.step } : {}),
    ...(holder.failed?.length ? { failed: [...holder.failed] } : {}),
  };
}

/** Strict: an unrecognised record is NO record, never a guess at either half. */
function parseInterruptionRecord(value: unknown): InterruptionRecord | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as { cause?: unknown; step?: unknown; failed?: unknown };
  if (raw.cause !== "reboot" && raw.cause !== "replaced" && raw.cause !== "unknown") return null;
  const failed = Array.isArray(raw.failed) ? raw.failed.filter((id): id is string => typeof id === "string" && id !== "") : [];
  return {
    cause: raw.cause,
    ...(typeof raw.step === "string" && raw.step ? { step: raw.step } : {}),
    ...(failed.length ? { failed } : {}),
  };
}

async function readInterruptionRecord(): Promise<InterruptionRecord | null> {
  try {
    const detail = await getKnown(UPDATE_INTERRUPTED_DETAIL_KEY);
    return detail.known ? parseInterruptionRecord(detail.value) : null;
  } catch {
    return null;
  }
}

/** The record resolved against a step list: the label for the sentence, the index for the step list. */
function describeInterruption(
  record: InterruptionRecord | null,
  steps: UpdateStepDef[],
): { detail: InterruptionDetail; index: number; failedBefore: number[] } {
  const index = record?.step ? steps.findIndex((s) => s.id === record.step) : -1;
  const detail: InterruptionDetail = { cause: record?.cause ?? "unknown" };
  if (index >= 0) {
    detail.step = steps[index].id;
    detail.stepLabel = steps[index].label;
    detail.assistantAtRisk = ASSISTANT_DOWN_STEP_IDS.has(steps[index].id);
  }
  // The non-failFast steps the run had walked past as FAILED: they were red
  // on the card the owner was watching, and they stay red here.
  const failedBefore = (record?.failed ?? [])
    .map((id) => steps.findIndex((s) => s.id === id))
    .filter((i) => i >= 0 && (index < 0 || i < index));
  return { detail, index, failedBefore };
}

/**
 * Publish the interrupted verdict: the sentence, and — when the step is known —
 * the step list as the run left it, every step before it completed and that
 * one failed, so the screen shows WHERE it stopped rather than thirteen grey
 * dots over "start the update again".
 */
function applyInterruptedVerdict(record: InterruptionRecord | null, warnings: UpdateWarning[]): void {
  const steps = applicableSteps();
  const { detail, index, failedBefore } = describeInterruption(record, steps);
  const message = interruptedMessage(detail);
  runtime.state = createInitialState(steps);
  runtime.state.warnings = warnings;
  runtime.state.phase = "failed";
  runtime.state.error = message;
  if (index >= 0) {
    for (let i = 0; i < index; i++) runtime.state.steps[i].status = "completed";
    runtime.state.steps[index].status = "failed";
    runtime.state.steps[index].error = interruptedStepError(detail);
  }
  for (const i of failedBefore) {
    runtime.state.steps[i].status = "failed";
    runtime.state.steps[i].error = "This step had failed before the update was cut short; a resume runs it again.";
  }
  console.error(`[Updater] ${message}`);
}

/**
 * Where a fresh run should START to continue the interrupted one: the recorded
 * step's index in THIS list, or 0 when there is no stamp, no step, or a step
 * this list does not have (a record from another build's list). Never the
 * first step, which is the same as starting over.
 */
async function interruptedStepIndex(steps: UpdateStepDef[]): Promise<number> {
  try {
    const [stamp, detail] = await Promise.all([
      getKnown(UPDATE_INTERRUPTED_KEY),
      getKnown(UPDATE_INTERRUPTED_DETAIL_KEY),
    ]);
    if (!stamp.known || typeof stamp.value !== "string") return 0;
    const record = detail.known ? parseInterruptionRecord(detail.value) : null;
    if (!record?.step) return 0;
    let index = steps.findIndex((s) => s.id === record.step);
    if (index <= 0) return 0;
    // …and no later than the first step the run had already walked past as
    // FAILED: painted green and skipped, a failure nobody was told about would
    // end in "Update finished".
    for (const id of record.failed ?? []) {
      const at = steps.findIndex((s) => s.id === id);
      if (at > 0 && at < index) index = at;
    }
    return index;
  } catch {
    return 0;
  }
}

/** The two durable records of how the last run ended. */
interface SettledMarkers {
  interruptedAt: string | null;
  completed: boolean;
  completedAt: string | null;
}

/**
 * …or `null` when the store could not be read.
 *
 * Through `getKnown`, not `get`: the forgiving reader answers `{}` to an
 * EACCES, a half-written file and a non-object JSON alike, and "we could not
 * read the file" is not evidence that a key is unset (config-store.ts says so
 * in as many words). Read the other way, an unreadable store would look like a
 * box with no interruption on it — and the caller would retract a verdict it
 * still has every reason to hold. `data/config.json` being briefly unreadable
 * is exactly what `post_update` can do to it.
 */
async function readSettledMarkers(): Promise<SettledMarkers | null> {
  const [interruptedAt, completed, completedAt] = await Promise.all([
    getKnown(UPDATE_INTERRUPTED_KEY),
    getKnown("update_completed"),
    getKnown("update_completed_at"),
  ]);
  if (!interruptedAt.known || !completed.known || !completedAt.known) return null;
  return {
    interruptedAt: typeof interruptedAt.value === "string" ? interruptedAt.value : null,
    completed: Boolean(completed.value),
    completedAt: typeof completedAt.value === "string" ? completedAt.value : null,
  };
}

/**
 * Drop the record, reporting a store that would not take the write.
 *
 * Never fatal to the reader: failing to FORGET a verdict that has already been
 * suppressed in memory must not turn a status poll into a 500, on a box whose
 * config.json is the thing that is broken.
 */
async function forgetInterruption(): Promise<void> {
  try {
    await set(UPDATE_INTERRUPTED_KEY, undefined);
    await set(UPDATE_INTERRUPTED_DETAIL_KEY, undefined);
  } catch (err) {
    console.warn(
      "[Updater] Could not clear the interruption a later update overtook:",
      err instanceof Error ? err.message : err,
    );
  }
}

/**
 * Did a completion come AFTER the interruption the box remembers?
 *
 * Both records carry a time, so the newer one is the true one. Strictly newer,
 * and only with a date on both sides: older boxes carried `update_completed =
 * true` for ever with no `update_completed_at` beside it, and "some completion
 * happened at some point" cannot prove it came after this interruption —
 * guessing that it did would be the silence TASK-731 exists to end.
 *
 * Every uncertain answer is `false`, which KEEPS the failure showing: an
 * unparseable date, an undated completion, equal times. The clock is the one
 * assumption left — a box whose time is stepped BACKWARDS between the two
 * writes reads its own completion as older — and that is the direction to fail
 * in, since the next run's prologue clears both markers anyway.
 */
function completionOutranksInterruption(markers: SettledMarkers): boolean {
  if (!markers.interruptedAt || !markers.completed || !markers.completedAt) return false;
  const completedAt = Date.parse(markers.completedAt);
  const interruptedAt = Date.parse(markers.interruptedAt);
  return Number.isFinite(completedAt) && Number.isFinite(interruptedAt) && completedAt > interruptedAt;
}

export async function isUpdateCompleted(): Promise<boolean> {
  return !!(await get("update_completed"));
}

interface RunOptions {
  /** Persist `update_completed` after a successful full run. */
  markCompleted: boolean;
  /**
   * Continue an INTERRUPTED run from the step it died on, when the disk holds
   * one (`interruptedStepIndex`). Only the owner's fresh full run asks for it:
   * the post-reboot continuation and the OpenClaw-only flow pass their own start.
   */
  resumeFromInterruption?: boolean;
  /**
   * The owner's explicit "Back up and update anyway": a run that would install
   * an older harness than the one that wrote the box's data backs that data up
   * and goes ahead instead of being refused (see harnessDowngradePreflight).
   */
  allowHarnessDowngrade?: boolean;
  /**
   * The owner's "Update anyway" over active agent work: no busy wait and no
   * drain before a gateway stop — the plain stop (see
   * withGatewayStopHeldForAgentWork).
   */
  ignoreBusy?: boolean;
}

/**
 * Launch runUpdate in the background with shared error handling.
 * Used by startUpdate (fresh run), checkContinuation (post-reboot), and
 * startOpenclawUpdate (scoped run with a different step list).
 */
function launchUpdate(steps: UpdateStepDef[], startFrom: number, options: RunOptions): void {
  runtime.ignoreBusy = options.ignoreBusy === true;
  runUpdate(steps, startFrom, options)
    .catch((err) => {
      console.error("[Updater] Unexpected error:", err);
      runtime.state.error = err instanceof Error ? err.message : String(err);
      runtime.state.phase = "failed";
    })
    .finally(() => {
      runtime.running = false;
      // The raw log is complete: a reader following it is told the run ended.
      // Only a run that SAID how it ended — a refusal before step 1 says so
      // too. Not reached when the rebuild replaces this process: the next one
      // goes on writing the same file.
      const { phase, error } = runtime.state;
      if (phase === "completed" || phase === "failed") void closeUpdateLog(phase, error);
      // The lock is released here and nowhere else on the success path. This
      // does NOT run when do_rebuild kills the server mid-run — the process
      // simply ends — which is exactly right: the flag stays on disk and the
      // desktop is still locked when the box comes back for post_update.
      void clearUpdateLock();
    });
}

/**
 * Whether an update owns the box right now: one is running, or one has
 * rebooted the box and is waiting for its second half to be resumed. Boot
 * hooks that touch what post_update repairs — the OpenClaw store above all —
 * ask this before they start.
 */
export async function updateInFlight(): Promise<boolean> {
  if (updateOwned()) return true;
  const needsContinuation = await get("update_needs_continuation");
  // An update may have claimed the box while the flag was being read.
  return updateOwned() || Boolean(needsContinuation);
}

/**
 * Would a new start overlap an update in flight? Asked by everything that
 * starts an update or asks the owner to — the start routes and the approval
 * path — because `startUpdate` is synchronous and refuses on this process's
 * ownership alone. That misses one window: a server restarted by the update
 * owns nothing until its first ask (the boot hook's, five seconds and the boot
 * config repair later), while the flag on disk says the rebuild unit may still
 * be running.
 *
 * …except the flag a run in THIS process left when it failed after writing it
 * (its rebuild step could not be dispatched; on a PC, the restart did not
 * come). This process shows that failure, and its Try again must start, as it
 * always could. A restarted process shows "idle" until its first ask.
 */
export async function startWouldOverlapUpdate(): Promise<boolean> {
  if (updateOwned()) return true;
  if (runtime.state.phase === "failed") return false;
  // A legacy updater's handover writes no flag, only its marker, and restarts
  // this server while its root bootstrap still runs.
  if (existsSync(updaterHandoverFile())) return true;
  return updateInFlight();
}

/** The marker a legacy updater's root bootstrap leaves for this updater to take over from. */
function updaterHandoverFile(): string {
  return path.join(PROJECT_DIR, "data", "updater-handover.json");
}

/** An update the disk says is waiting for this server: the rebuild's flag, or a handover marker. */
async function continuationOnDisk(): Promise<boolean> {
  return existsSync(updaterHandoverFile()) || Boolean(await get("update_needs_continuation"));
}

/**
 * Check if a post-restart continuation is needed and trigger it.
 * Called once from the server boot path (src/instrumentation.ts), from the
 * status route on every idle poll as the fallback, and by its own recheck
 * while it waits on a root unit (askContinuationAgainLater). The recheck is
 * the only caller during a rebuild wait: that wait shows "running", which the
 * status route answers as it is. Single-flight:
 * overlapping callers share one resume and get its one answer, so a status
 * poll that lands on the boot hook's read answers "running", not "idle".
 */
export function checkContinuation(): Promise<boolean> {
  if (runtime.running) return Promise.resolve(false);
  if (!runtime.continuationInFlight) {
    runtime.continuationInFlight = askContinuation().finally(() => {
      runtime.continuationInFlight = null;
    });
  }
  return runtime.continuationInFlight;
}

/** How often a continuation that waits on a root unit asks again by itself. */
const CONTINUATION_RECHECK_MS = 5_000;

/**
 * Ask again by itself, once, a little later: the continuation is waiting on a
 * root unit that has not ended. Nothing else is sure to ask — the boot hook asks
 * once, and on a box with no page open (an update approved from a chat) no
 * status poll ever comes, which left the update lock held and the box "updating"
 * for as long as nobody looked. Unref'd and never blocking; each ask that still
 * waits arms the next, so it stops with the unit, and a server that restarts
 * mid-wait starts again from its boot hook.
 */
function askContinuationAgainLater(): void {
  if (runtime.continuationRecheck) return;
  const timer = setTimeout(() => {
    // The ask takes this handle over (askContinuation), so the box stays
    // owned from here to its answer; an ask that fails says so and re-arms.
    checkContinuation().catch(() => undefined);
    // No ask took it — a run owns the box now — so nothing is left to wait for.
    if (runtime.continuationRecheck === timer) runtime.continuationRecheck = null;
  }, CONTINUATION_RECHECK_MS);
  timer.unref();
  runtime.continuationRecheck = timer;
}

function cancelContinuationRecheck(): void {
  if (runtime.continuationRecheck) clearTimeout(runtime.continuationRecheck);
  runtime.continuationRecheck = null;
}

/**
 * The rebuild unit outlived the restart: its step is shown still running, and
 * the continuation asks again later. "running", not "idle", on purpose: the
 * status route answers any other phase as it is, so it skips its idle reads —
 * `git status` among them, which takes the checkout's index lock while the
 * unit's exit guard runs `git reset --hard` (install.sh
 * restore_checkout_to_served_build). That reset then fails, and git's `fatal:`
 * line lands in the unit's journal.
 */
function waitForRebuildUnit(steps: UpdateStepDef[], restartIndex: number, warnings: UpdateWarning[]): void {
  if (runtime.rebuildWaitSince == null) {
    runtime.rebuildWaitSince = monotonicNow();
    console.log("[Updater] ClawBox came back before its rebuild step ended: the update is judged when that step ends");
  }
  runtime.state = createInitialState(steps);
  // The repin and drift warnings stay on the screen through the wait, as after it.
  runtime.state.warnings = warnings;
  runtime.state.phase = "running";
  for (let i = 0; i < restartIndex; i++) runtime.state.steps[i].status = "completed";
  runtime.state.steps[restartIndex].status = "running";
  runtime.state.currentStepIndex = restartIndex;
  askContinuationAgainLater();
}

/** The second of the wait's two log lines, with how it ended. */
function endRebuildWait(outcome: string, how = "The rebuild step ended"): void {
  if (runtime.rebuildWaitSince == null) return;
  const seconds = Math.round((monotonicNow() - runtime.rebuildWaitSince) / 1000);
  runtime.rebuildWaitSince = null;
  console.log(`[Updater] ${how} ${seconds} s after ClawBox came back: ${outcome}`);
}

/** A wait's failed asks in a row: the first is logged, then every this many (about ten minutes). */
const CONTINUATION_FAILURE_LOG_EVERY = 120;

async function askContinuation(): Promise<boolean> {
  // An armed recheck means this ask belongs to a wait, and this ask is the one
  // it was for. One that fails keeps the wait — and the box — by arming the
  // next ask BEFORE it lets go, so no run can start in between.
  const waiting = Boolean(runtime.continuationRecheck);
  cancelContinuationRecheck();
  try {
    const answer = await resumeContinuation();
    runtime.continuationAskFailures = 0;
    return answer;
  } catch (err) {
    // …and so does one that fails with an update still on disk, wait or no wait:
    // the boot hook's first ask can find the unit already ended and fail the
    // verdict's write, and on a box nobody watches nothing else asks again
    // while that flag holds every start off. With nothing on disk, a failed
    // ask is its caller's to report, and holds nothing.
    if (waiting || (await continuationOnDisk())) {
      // A store that refuses every write (a full disk) fails each ask until it
      // is fixed: said at once, then now and then, not every 5 s for hours.
      const failures = (runtime.continuationAskFailures ?? 0) + 1;
      runtime.continuationAskFailures = failures;
      if (failures === 1 || failures % CONTINUATION_FAILURE_LOG_EVERY === 0) {
        const count = failures === 1 ? "first failed ask" : `${failures} failed asks in a row`;
        console.warn(
          `[Updater] Could not judge the update yet (${count}; asking again every ${CONTINUATION_RECHECK_MS / 1000} s):`,
          err instanceof Error ? err.message : err,
        );
      }
      askContinuationAgainLater();
    }
    throw err;
  }
}

async function resumeContinuation(): Promise<boolean> {
  const handoverFile = updaterHandoverFile();
  let handover: unknown;
  try {
    if (existsSync(handoverFile)) handover = JSON.parse(await readFile(handoverFile, "utf8"));
  } catch (err) {
    if (err instanceof SyntaxError) handover = null;
    else if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (handover !== undefined) {
    let bootstrapState: string | null = null;
    let unanswered = "an empty answer";
    try {
      const { stdout } = await execFile("/usr/bin/systemctl", [
        "show", rootStepUnit("bootstrap_updater"), "-p", "ActiveState", "--value",
      ], { timeout: 10_000 });
      bootstrapState = stdout.trim() || null;
    } catch (err) {
      unanswered = err instanceof Error ? err.message : String(err);
    }
    // Unanswered is "wait", asked again every 5 s and owning the box: one line
    // when that begins, so a handover stuck on it is visible.
    if (!bootstrapState && !runtime.handoverUnanswered) {
      console.warn(`[Updater] systemd does not answer for the root bootstrap (${unanswered}): the updater handover waits until it does`);
    }
    runtime.handoverUnanswered = !bootstrapState;
    const verdict = classifyUpdaterHandover(handover, await readBuildId(), bootstrapState);
    if (verdict === "wait") {
      askContinuationAgainLater();
      return false;
    }
    if (verdict === "failed") {
      runtime.state = createInitialState(applicableSteps());
      runtime.state.phase = "failed";
      runtime.state.error = "The legacy updater handover did not finish. Retry the upgrade; it is not complete.";
      await rm(handoverFile, { force: true });
      await clearUpdateLock();
      return false;
    }
    // The new app is real and the root bridge has settled. Resume from the
    // beginning: marking the pre-reboot steps completed here would skip core
    // installation and the very migration the bridge exists to serialize.
    // The write first: one that fails keeps the marker, so the next ask finds
    // the same handover instead of a lock with nothing to resume.
    await setMany({
      update_needs_continuation: undefined,
      [UPDATE_REBUILD_DISPATCHED_KEY]: undefined,
      [UPDATE_IGNORE_BUSY_KEY]: undefined,
      [UPDATE_INTERRUPTED_KEY]: undefined,
      [UPDATE_INTERRUPTED_DETAIL_KEY]: undefined,
    });
    await rm(handoverFile, { force: true });
    const steps = applicableSteps();
    runtime.running = true;
    runtime.state = createInitialState(steps);
    runtime.state.phase = "running";
    launchUpdate(steps, 0, { markCompleted: true });
    return true;
  }

  const needsContinuation = await get("update_needs_continuation");
  if (!needsContinuation) {
    // The flag went while this process showed the rebuild wait (no update can
    // start then, so the store was wiped or edited under it). While the unit
    // may still run, the wait goes on: its tail can still reset the checkout,
    // and a lock released now would let a new update in beside it. Once it has
    // settled, nothing is left to judge, and the wait ends here rather than
    // show its step running — which refuses a Dismiss and the update notice —
    // until the server restarts.
    if (runtime.rebuildWaitSince != null) {
      if (await rootStepStillRunning(REBUILD_ROOT_STEP)) {
        askContinuationAgainLater();
        return false;
      }
      endRebuildWait("its continuation flag is gone, so there is nothing left to judge", "Stopped waiting for the rebuild step");
      runtime.state = createInitialState(applicableSteps());
    }
    // Boot safety. A run that died between setting the lock and writing its
    // continuation flag would otherwise leave the desktop locked with nothing
    // left to unlock it — there is no update to resume, so there is no lock to
    // hold. This is the one release path that does not follow a finished run.
    //
    // But releasing the lock is only half an answer, and the missing half is
    // TASK-731. The lock is on disk and the step list is not: an update whose
    // web server was replaced between `runUpdate`'s `setUpdateLock()` and the
    // rebuild step (which writes the continuation flag) leaves the lock held
    // and nothing to resume. This branch then cleared it and answered IDLE —
    // indistinguishable from a box nobody ever asked to update, over a run the
    // route had already accepted with `{ started: true }`. The e2e-install
    // upgrade spec then polls a state machine that cannot move for its whole
    // 45-minute budget.
    //
    // Two things are needed and neither is enough alone. The lock IS the
    // evidence, so it is read before it is cleared — and the verdict is
    // WRITTEN BACK, because the fault being detected is "the web server keeps
    // being replaced": a process that reports it in memory and then dies takes
    // the only record with it, and the next one finds a clean disk and answers
    // idle again, for good. `update_interrupted_at` is that record; it is
    // cleared by the next `startUpdate()` and by a Dismiss.
    //
    // An update that FINISHED and then failed its release is not an
    // interruption. `clearUpdateLock` is documented to fail softly, and
    // `launchUpdate` fires it unawaited, so a leftover flag is a real state —
    // and `update_completed` with no continuation flag is what tells the two
    // apart. Reporting there would tell an owner to re-run a ten-minute update
    // that already worked.
    //
    // …and the record is judged AGAINST that completion by time, which is the
    // 2026-09-06 follow-up. The state this branch reads — locked, nothing to
    // resume, not completed — is also what the SECOND HALF of an ordinary
    // update looks like to a reader that is not the process running it, so an
    // interruption gets stamped on the normal path of every update. Measured on
    // the Hermes box: `update_interrupted_at` 71 seconds BEFORE
    // `update_completed_at`, on an update that worked, and the box answered
    // "Update failed" with every step pending from then on. A completion newer
    // than the record voids it, here and on disk.
    // The release only when the lock was actually HELD. `set` is a
    // read-modify-write of the whole of data/config.json and this branch now
    // runs on every status poll, so an unconditional clear would rewrite that
    // file every two seconds — beside install.sh and the gateway, which have it
    // open by their own paths.
    // NOT AN INTERRUPTION WHILE THE UPDATE IS STILL RUNNING. This branch's whole
    // evidence is "the lock is held and there is nothing to resume", and that is
    // ALSO what a second web server sees while the first one is still working
    // through the steps — an update restarts this process by design, and the old
    // one keeps going until its last step lands. Read as a crash, the new
    // process released the lock and stamped `update_interrupted_at`, so a run
    // whose journal shows every step completing and BUILD IDENTITY OK was
    // reported failed with all thirteen steps pending (the OpenClaw box,
    // 2026-09-07). The lock records WHO took it, so "still running" and "died"
    // are now different answers; everything it cannot prove falls back to the
    // behaviour above.
    if (await updateLockHeldByLiveProcess()) {
      console.log(
        "[Updater] The lock is held by an update still running in another process — leaving it alone.",
      );
      return false;
    }
    // WHO held it, read BEFORE the release takes the record with it. The holder
    // carries the boot it was written on and the step the run was on
    // (update-lock.ts), which is the difference between "the web server was
    // replaced" and "the box restarted or lost power" — and between "start the
    // update again" and continuing from the step that died. On the three field
    // boxes of 2026-09-16 the run died inside `openclaw_install`, with the new
    // core's files not yet on the disk, and this branch blamed a replaced web
    // server and offered a fresh start over a box with no assistant.
    const holder = await readUpdateLockHolder();
    const released = (await isUpdateLocked()) && (await clearUpdateLock());
    const markers = await readSettledMarkers();
    // A store that could not be read decides NOTHING — it neither stamps a
    // record nor retracts the verdict this process is already holding.
    if (!markers) return false;
    const overtaken = completionOutranksInterruption(markers);
    if (overtaken) await forgetInterruption();
    const remembered = Boolean(markers.interruptedAt) && !overtaken;
    if ((released && !markers.completed) || remembered) {
      let record: InterruptionRecord | null;
      if (!remembered) {
        // Asked once more, immediately before the stamp. The run can finish
        // between the read above and this line, and a record dated after the
        // completion it describes would outrank it for ever — the very defect
        // this branch is being fixed for, through a window of milliseconds.
        const now = await readSettledMarkers();
        if (!now || now.completed) return false;
        record = interruptionRecordFrom(holder);
        // The detail before the stamp: a reader that finds the stamp finds the
        // detail too, and a detail with no stamp is ignored by every reader.
        await set(UPDATE_INTERRUPTED_DETAIL_KEY, record);
        // Only on the transition, so the record keeps the time it happened.
        await set(UPDATE_INTERRUPTED_KEY, new Date().toISOString());
        // The dead run's raw log ends here, with what its units said after it
        // died, instead of being followed by readers for ever. A resume
        // starts a new one.
        const interruption = interruptedMessage(describeInterruption(record, applicableSteps()).detail);
        void openUpdateLog({ fresh: false, resumeOnly: true, flow: "update", title: "The update was interrupted" })
          .then((id) => (id ? closeUpdateLog("failed", interruption) : undefined));
      } else {
        record = await readInterruptionRecord();
      }
      applyInterruptedVerdict(record, await restoreWarnings());
    } else if (isInterruptedVerdict(runtime.state)) {
      // This process is still holding a verdict whose record is gone — cleared
      // by the completion above, by the next run's prologue, or by a Dismiss in
      // another copy of this module. A failure the box has no evidence for is
      // not one to keep showing.
      runtime.state = createInitialState(applicableSteps());
    }
    return false;
  }

  // Read before the flags go: when this run dispatched its rebuild step.
  const rebuildDispatchedAt = await get(UPDATE_REBUILD_DISPATCHED_KEY);

  // Resolve the list ONCE and reuse it for the state, the resume index and the
  // runner. The edition is stable across the reboot (post_update re-bakes the
  // same value), so this matches the list the pre-restart half ran.
  const steps = applicableSteps();
  const restartIndex = steps.findIndex((s) => s.id === RESTART_STEP_ID);
  const startFrom = restartIndex + 1;

  // The flag only proves the rebuild unit was STARTED, not that it rebuilt
  // and restarted anything. Resuming blindly would stamp "Update complete"
  // on a box still running its old build. Demand evidence the rebuild
  // happened: the unit must not sit in `failed`, and the on-disk BUILD_ID
  // must be present AND differ from the one recorded before the rebuild
  // (systemd unit state resets across reboots, so the Result check alone can be
  // erased by a power cycle; the BUILD_ID can't). Legacy boolean flags (written
  // by the previous updater version) carry no build identity — for those the
  // unit check and the "is there a build at all" check apply.
  //
  // On a PC installed with install-x64.sh no rebuild unit ran: the owner built
  // in-process and a failure there clears the flag before it throws. A `failed`
  // rebuild_reboot Result on such a PC is an older updater's attempt, never
  // this run's — so only the build identity is evidence there.
  const ownerRebuilt = rebuiltByOwner();
  // Asked BEFORE the Result (see "NOT YET" below): a unit that ends between the
  // two questions is then "running" with a settled Result, never "settled" with
  // the `success` it answered while it still ran. Inside a wait this process
  // has seen begin, only a settled state ends it: an ask systemd did not answer
  // is no evidence the unit ended (rootStepStillRunning), and its `success`
  // would be the running oneshot's. A first ask keeps the strict reading, so a
  // unit nobody has seen run is judged at once.
  const unitRunning = !ownerRebuilt && (runtime.rebuildWaitSince != null
    ? await rootStepStillRunning(REBUILD_ROOT_STEP)
    : /^(?:activating|active|deactivating|reloading)$/.test((await getRootStepActiveState(REBUILD_ROOT_STEP)) ?? ""));
  const unitFailed = !ownerRebuilt && rootStepResultFailed(await getRootStepResult(REBUILD_ROOT_STEP));
  const recordedBuildId = typeof needsContinuation === "string" ? needsContinuation : null;
  const currentBuildId = await readBuildId();
  // The same build is evidence of a rebuild that did not happen — unless the
  // rebuild step kept it on purpose, because it already was this checkout's
  // (TASK-2517): then its note, written after this run dispatched it, names it.
  const keptOnPurpose = recordedBuildId !== null && recordedBuildId === currentBuildId && !unitFailed && !ownerRebuilt
    && (await rebuildKeptBuild(currentBuildId, rebuildDispatchedAt));
  if (keptOnPurpose) {
    console.log(`[Updater] The rebuild step kept build ${currentBuildId}: it already was this checkout's build`);
  }
  const buildUnchanged = recordedBuildId !== null && recordedBuildId === currentBuildId && !keptOnPurpose;
  // ...and NO build id is never evidence of a build. `do_rebuild` used to
  // delete `.next` before building, so an OOM-killed build left the box with
  // nothing — and an absent id compares UNEQUAL to the recorded one, which the
  // check above read as "the build changed". A box with no dashboard at all
  // then resumed and stamped itself complete. Measured on the OpenClaw dev box
  // 2026-09-04, TASK-709.
  const buildMissing = currentBuildId === "";

  // NOT YET while the rebuild unit is still running. A failed build restores
  // the previous one and restarts this server (install.sh restore_previous_build)
  // before its unit has ended, and a oneshot still running answers
  // `Result=success`: judged now, the failure read as "no new build", a fixed
  // sentence over the `Error:` line already in the unit's journal, and the
  // checkout rollback below stood aside for a unit "still running". This
  // process asks again by itself until the unit has ended. Nothing here blocks:
  // each ask questions systemd and returns. Only a positive answer waits — a
  // unit systemd cannot be asked about is judged now, as before — and the wait
  // ends with the unit (its TimeoutStartSec caps it). Not on the owner's path,
  // where that unit is never this run's.
  if (unitRunning && !unitFailed && (buildUnchanged || buildMissing)) {
    waitForRebuildUnit(steps, restartIndex, await restoreWarnings());
    return false;
  }

  // The restart this is resuming is the one the update ASKED FOR: the flag is
  // written by the rebuild step itself. So anything a reader stamped while that
  // replacement was under way describes the update's own normal path, and goes
  // with the flag rather than outliving it.
  // The owner's "Update anyway" for this run, read before it goes with the flag.
  const ignoreBusy = (await get(UPDATE_IGNORE_BUSY_KEY)) === true;
  await setMany({
    update_needs_continuation: undefined,
    [UPDATE_REBUILD_DISPATCHED_KEY]: undefined,
    [UPDATE_IGNORE_BUSY_KEY]: undefined,
    [UPDATE_INTERRUPTED_KEY]: undefined,
    [UPDATE_INTERRUPTED_DETAIL_KEY]: undefined,
  });

  if (unitFailed || buildUnchanged || buildMissing) {
    const logs = ownerRebuilt ? "the clawbox-setup service log" : "clawbox-root-update@rebuild_reboot logs";
    const message = unitFailed
      // This run's lines only, from the moment its record carries — see
      // readRootStepFailure. A longer tail than the other readers': this one
      // comes after everything the unit did once the server was back (engines,
      // node-pty, exit traps, every sudo's session lines — 16 entries after the
      // `Error:` line on a board, more when node-pty is rebuilt), and some of
      // that can print an error line of its own: the rebuild's verdict line is
      // the reason, whatever came after it.
      ? (await readRootStepFailure(REBUILD_ROOT_STEP, rebuildDispatchedWallClock(rebuildDispatchedAt), {
        lines: 200,
        own: REBUILD_FAILED_LINE,
      })) ?? "Rebuild failed before the restart"
      : buildMissing
        ? `ClawBox restarted with no build at all (.next/BUILD_ID is missing) — see ${logs}`
        : `ClawBox restarted without producing a new build — see ${logs}`;
    endRebuildWait(`the update failed: ${message}`);
    runtime.state = createInitialState(steps);
    runtime.state.warnings = await restoreWarnings();
    runtime.state.phase = "failed";
    for (let i = 0; i < restartIndex; i++) {
      runtime.state.steps[i].status = "completed";
    }
    runtime.state.steps[restartIndex].status = "failed";
    runtime.state.steps[restartIndex].error = message;
    runtime.state.error = message;
    // The raw log the first half was writing: the rebuild's own output, read
    // on from where that process stopped, and how it ended.
    // In the background: the verdict above is the update's, and nothing here
    // waits on the log.
    const restartStep = steps[restartIndex];
    void openUpdateLog({ fresh: false, resumeOnly: true, flow: "update", title: "ClawBox restarted" }).then((id) => {
      if (!id) return undefined;
      void logUpdateStepEnd(restartStep, "failed", message);
      return closeUpdateLog("failed", message);
    });
    // The rebuild failed and the previous build is what came back up: move the
    // checkout back to it rather than leave new code beside an old build —
    // unless install.sh dropped the record because the update had already moved
    // the OpenClaw core past that build's pin (update-checkout-rollback.ts; not
    // on an x64 PC, whose core step keeps the record).
    await rollBackCheckoutIfStranded();
    await clearUpdateLock();
    return false;
  }

  endRebuildWait("its build is in place, the update goes on");
  runtime.running = true;
  runtime.state = createInitialState(steps);
  // The drift warnings were raised before the rebuild, one reboot ago. Carry
  // them into the second half of the run so the owner still sees why their
  // box was repinned.
  runtime.state.warnings = await restoreWarnings();
  runtime.state.phase = "running";
  for (let i = 0; i <= restartIndex; i++) {
    runtime.state.steps[i].status = "completed";
  }
  runtime.state.currentStepIndex = startFrom;

  launchUpdate(steps, startFrom, { markCompleted: true, ignoreBusy });
  return true;
}

const DB_MAINTENANCE_BUSY =
  "OpenClaw database maintenance is running (the gateway is stopped for it) — update when it has finished";

const REPAIR_BUSY =
  "OpenClaw is being repaired (ClawKeep, Repair now) — update when it has finished";

/** The start functions' refusal while an update owns the box; callers tell it apart by this text. */
export const UPDATE_ALREADY_IN_PROGRESS = "Update already in progress";

export function startUpdate(
  opts: { allowHarnessDowngrade?: boolean; ignoreBusy?: boolean } = {},
): { started: boolean; error?: string } {
  if (updateOwned()) {
    return { started: false, error: UPDATE_ALREADY_IN_PROGRESS };
  }
  // A database compaction holds the gateway down with the same guard the
  // update takes and LIFTS when it is done — under a running compaction the
  // update would lift it halfway and start the gateway beside the doctor.
  if (dbMaintenanceRunning()) {
    return { started: false, error: DB_MAINTENANCE_BUSY };
  }
  // A repair has the gateway down and doctor on the state the update migrates.
  // Read in the stretch that takes the claim below (runRepair).
  if (isRepairRunning()) {
    return { started: false, error: REPAIR_BUSY };
  }
  // Its rebuild restarts services, or the box, under apt.
  if (osUpdateRunning()) {
    return { started: false, error: OS_UPDATE_BUSY };
  }

  runtime.running = true;
  const steps = applicableSteps();
  runtime.state = createInitialState(steps);
  runtime.state.phase = "running";
  runtime.state.currentStepIndex = 0;

  // A fresh run — which continues an interrupted one from the step it died on
  // when the disk says there was one (runUpdate).
  launchUpdate(steps, 0, {
    markCompleted: true,
    resumeFromInterruption: true,
    allowHarnessDowngrade: opts.allowHarnessDowngrade === true,
    ignoreBusy: opts.ignoreBusy === true,
  });
  return { started: true };
}

/**
 * The owner's "Update anyway" for the run that is going on: a busy wait or a
 * drain in progress ends at once, and the run's later gateway stops are the
 * plain ones. False, changing nothing, unless a run is holding a gateway stop
 * back right now.
 */
export function releaseBusyWait(): boolean {
  if (!updateOwned() || !runtime.state.busyWait) return false;
  if (!runtime.ignoreBusy) {
    console.warn(`[Updater] the owner chose "Update anyway"${runtime.state.busyWait ? ` with ${describeAgentRuns(runtime.state.busyWait.active)} still active` : ""}`);
  }
  runtime.ignoreBusy = true;
  // Past the rebuild's flag write, the continuation after the restart reads it from disk.
  void get("update_needs_continuation")
    .then((flag) => (flag ? set(UPDATE_IGNORE_BUSY_KEY, true) : undefined))
    .catch((err) => console.warn(
      "[Updater] Could not keep \"Update anyway\" for the continuation:",
      err instanceof Error ? err.message : err,
    ));
  return true;
}

// Scoped update path: re-installs OpenClaw + re-applies the gateway patch
// and bounces the gateway, without touching ClawBox itself. Reuses the
// same global state machine so the existing UpdateOverlay UI renders it.
const OPENCLAW_UPDATE_STEPS: UpdateStepDef[] = [
  {
    id: "openclaw_install",
    failFast: true,
    label: "Updating OpenClaw",
    timeoutMs: OPENCLAW_INSTALL_TIMEOUT_MS,
    requiresRoot: true,
  },
  {
    id: "openclaw_patch",
    label: "Patching OpenClaw gateway",
    timeoutMs: 30_000,
    requiresRoot: true,
  },
  {
    id: "gateway_restart",
    label: "Restarting OpenClaw gateway",
    timeoutMs: 30_000,
    // The core-only update changes the core too, so it owes the same retry.
    customRun: async () => {
      await ensureGatewayHealthy({ restartFirst: true, why: "the OpenClaw update restarts the gateway" });
      await retryPluginRepairsLeftByOlderCore();
      // First: the session check's throw must not swallow it.
      await warnIfOpenclawDatabasesDegraded();
      await ensureGatewayServesSessions();
    },
  },
];

export function startOpenclawUpdate(): { started: boolean; error?: string } {
  if (updateOwned()) {
    return { started: false, error: UPDATE_ALREADY_IN_PROGRESS };
  }
  if (dbMaintenanceRunning()) {
    return { started: false, error: DB_MAINTENANCE_BUSY };
  }
  if (isRepairRunning()) {
    return { started: false, error: REPAIR_BUSY };
  }
  // Its rebuild restarts services, or the box, under apt.
  if (osUpdateRunning()) {
    return { started: false, error: OS_UPDATE_BUSY };
  }
  // Every step in this list is OpenClaw's, so there is no filtered version of
  // it worth running — the whole flow is inapplicable. Refuse honestly instead
  // of no-opping the two install steps and then failing on a gateway this SKU
  // does not have. The UI never offers this on Hermes (getVersionInfo reports
  // no OpenClaw update), but the endpoint is reachable regardless.
  if (openclawIsAbsent()) {
    return { started: false, error: "This edition does not ship OpenClaw." };
  }

  runtime.running = true;
  runtime.state = {
    phase: "running",
    steps: createStepStates(OPENCLAW_UPDATE_STEPS),
    currentStepIndex: 0,
  };

  launchUpdate(OPENCLAW_UPDATE_STEPS, 0, { markCompleted: false });
  return { started: true };
}

async function checkInternet(): Promise<boolean> {
  for (const target of PING_TARGETS) {
    try {
      await execFile("ping", ["-c", "1", "-W", "5", target], { timeout: 10_000 });
      return true;
    } catch {
      // try next target
    }
  }
  // ICMP is blocked on some networks (hotel WiFi, cloud runners, corporate
  // egress). Fall back to an HTTPS probe before giving up — if the device
  // can talk to github.com it can certainly run the updater.
  try {
    const res = await fetch("https://github.com/", {
      method: "HEAD",
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok || (res.status >= 300 && res.status < 400)) return true;
  } catch {
    // no HTTPS path either
  }
  return false;
}

/**
 * The OpenClaw this update will INSTALL: the pin in the release it is about to
 * check out, not the one in the checkout it is leaving (TASK-1197).
 *
 * The pin file on disk is the CURRENT release's until `bootstrap_updater` syncs
 * the tree, and the pre-flight used to read exactly that — so it judged every
 * full update by the core the box already had. Both directions of that are
 * wrong. A box pinned 2026.9.3 whose store a 2026.9.4 core had migrated (the
 * TASK-1088 box) was refused the very update that pins 2026.9.4 and would have
 * repaired it; and an update to a release whose pin moves BACKWARDS was let
 * through on the newer pin, into the mid-run failure the check exists to stop.
 *
 * So the question is asked of the release itself: the branch the sync will
 * reset to (`resolveUpdateBranch`, the same answer `updateClawBoxAndReboot`
 * resets to), fetched, and its `config/openclaw-target.txt` read with
 * `git show` — nothing is checked out, so a refusal still leaves the box
 * exactly as it was. `OPENCLAW_PIN_VERSION` overrides it here as it does in
 * install.sh.
 *
 * Null whenever that cannot be done without guessing — no branch, a remote
 * that is not `origin`, a fetch that did not land, a release with no pin file.
 * ONE attempt: this is a pre-flight, and its failure costs nothing, because the
 * install step asks again on the synced tree before it touches the core (see
 * runUpdate). It must not make an offline box wait through retries for the
 * "No internet connection" it is about to be told.
 */
interface HarnessPins {
  /** The branch the pins were read off (`origin/<branch>`), when they were. */
  branch: string | null;
  openclaw: string | null;
  /** Asked for only on a box that runs Hermes. */
  hermes: { commit: string; version: string | null } | null;
  /** Whether the release's install.sh keeps an OpenClaw newer than its pin. */
  keepsNewerOpenclaw: boolean;
}

/** `<ref>:<file>` from the checkout's object store, or null when it is not there. */
async function showAtRef(ref: string, file: string): Promise<string | null> {
  try {
    const { stdout } = await execGit(PROJECT_DIR, ["show", `${ref}:${file}`], {
      timeout: 10_000,
      // install.sh is several hundred kilobytes.
      maxBuffer: 16 * 1024 * 1024,
    });
    return String(stdout ?? "");
  } catch {
    return null;
  }
}

/**
 * The harness pins `origin/<branch>` carries, read with ONE fetch and
 * `git show` — nothing is checked out, so a refusal leaves the box exactly as
 * it was. Shared by the update's pre-flight and the Settings update-branch
 * route, so both judge a branch by the same two files install.sh installs
 * from: `config/openclaw-target.txt` (first token, as readPinnedOpenclawVersion
 * and install.sh read it) and install.sh's `HERMES_PIN_COMMIT` (parseHermesPin).
 * `OPENCLAW_PIN_VERSION` overrides the OpenClaw pin here as it does in install.sh.
 *
 * ONE attempt, and every failure is a null pin rather than a throw: this is a
 * pre-flight, and the install step asks again on the synced tree.
 */
async function readPinsAtBranch(branch: string, wantHermes: boolean): Promise<HarnessPins> {
  const envPin = process.env.OPENCLAW_PIN_VERSION?.trim() || null;
  const pins: HarnessPins = { branch, openclaw: envPin, hermes: null, keepsNewerOpenclaw: false };
  // Only a core newer than the override makes the release's install.sh matter.
  if (envPin && !wantHermes && !(await openclawNewerThan(envPin))) return pins;
  if (!isSafeBranch(branch)) return { ...pins, branch: null };
  const remote = await reachOrigin(PROJECT_DIR, ["fetch", "--quiet", "origin", branch], {
    timeout: 20_000,
    attempts: 1,
  });
  if (!remote.reachable) return pins;
  const upstream = `origin/${branch}`;
  const [pin, installer] = await Promise.all([
    envPin ? null : showAtRef(upstream, "config/openclaw-target.txt"),
    showAtRef(upstream, "install.sh"),
  ]);
  if (!envPin) pins.openclaw = pin?.trim().split(/\s+/)[0] || null;
  pins.keepsNewerOpenclaw = installerKeepsNewerOpenclaw(installer);
  if (wantHermes) pins.hermes = installer ? parseHermesPin(installer) : null;
  return pins;
}

/**
 * The pins this update will INSTALL: the release it is about to sync to.
 * Null pins whenever that cannot be done without guessing — no branch, a
 * remote that is not `origin`, a fetch that did not land, a release with no
 * pin file.
 */
async function readUpdateTargetPins(wantHermes: boolean): Promise<HarnessPins> {
  const envPin = process.env.OPENCLAW_PIN_VERSION?.trim() || null;
  const unknown: HarnessPins = { branch: null, openclaw: envPin, hermes: null, keepsNewerOpenclaw: false };
  if (envPin && !wantHermes && !(await openclawNewerThan(envPin))) return unknown;
  let upstream: string;
  try {
    ({ upstream } = await resolveUpdateBranch(PROJECT_DIR));
  } catch {
    // Unresolvable: step 0 refuses the run with its own sentence.
    return unknown;
  }
  if (!upstream.startsWith("origin/")) return unknown;
  return readPinsAtBranch(upstream.slice("origin/".length), wantHermes);
}

/** The pins in the checkout on disk — the target once the sync is behind the run. */
async function readCheckoutPins(wantHermes: boolean): Promise<HarnessPins> {
  const installer = await readFile(path.join(PROJECT_DIR, "install.sh"), "utf-8").catch(() => null);
  return {
    branch: null,
    openclaw: await readPinnedOpenclawVersion(),
    hermes: wantHermes && installer ? parseHermesPin(installer) : null,
    keepsNewerOpenclaw: installerKeepsNewerOpenclaw(installer),
  };
}

/** `git` in the Hermes checkout the box runs, as its owner (this server's user). */
async function hermesGit(args: string[]): Promise<{ code: number; stdout: string }> {
  const dir = process.env.HERMES_AGENT_DIR || path.join(hermesHome(), "hermes-agent");
  try {
    const { stdout } = await execFile("git", ["-c", `safe.directory=${dir}`, "-C", dir, ...args], { timeout: 10_000 });
    return { code: 0, stdout: String(stdout ?? "").trim() };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    return { code: typeof code === "number" ? code : -1, stdout: "" };
  }
}

/**
 * What the Hermes checkout is on, and whether `targetCommit` is behind it.
 * `merge-base --is-ancestor` answers 0 (behind), 1 (not behind) or something
 * else (a commit this clone does not have — a shallow checkout); only the
 * first two are an answer.
 */
async function readInstalledHermes(targetCommit: string | null): Promise<{
  installed: { commit: string | null; version: string | null } | null;
  targetIsAncestor: boolean | null;
}> {
  const head = await hermesGit(["rev-parse", "HEAD"]);
  const commit = head.code === 0 && /^[0-9a-f]{40}$/i.test(head.stdout) ? head.stdout.toLowerCase() : null;
  if (commit && targetCommit && commit === targetCommit.toLowerCase()) {
    return { installed: { commit, version: null }, targetIsAncestor: false };
  }
  const version = await readHermesVersion();
  if (!commit && !version) return { installed: null, targetIsAncestor: null };
  let targetIsAncestor: boolean | null = null;
  if (commit && targetCommit) {
    const ancestry = await hermesGit(["merge-base", "--is-ancestor", targetCommit, "HEAD"]);
    targetIsAncestor = ancestry.code === 0 ? true : ancestry.code === 1 ? false : null;
  }
  return { installed: { commit, version: version ? version.replace(/^v/, "") : null }, targetIsAncestor };
}

/**
 * Whether Hermes keeps a session store on disk (`state.db`, the default
 * profile's or any named profile's) — the data an older release cannot run on
 * once a newer gateway runtime has written it. Without one there is nothing a
 * Hermes downgrade could break.
 */
function hermesHasData(): boolean {
  try {
    const home = hermesHome();
    if (existsSync(path.join(home, "state.db"))) return true;
    const profiles = path.join(home, "profiles");
    return readdirSync(profiles).some((name) => existsSync(path.join(profiles, name, "state.db")));
  } catch {
    return false;
  }
}

/**
 * The newest agent database on disk, by schema. A store that could not be
 * asked is no evidence: null, like readStateSchemaVersion's null.
 */
function newestAgentSchema(): SchemaOnDisk | null {
  try {
    let newest: SchemaOnDisk | null = null;
    for (const db of readAgentSchemaVersions()) {
      if (!newest || db.version > newest.version) newest = { label: db.path, version: db.version };
    }
    return newest;
  } catch (err) {
    console.warn("[Updater] could not read the OpenClaw agent databases' schema:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * "Would installing `pins` move a harness on this box backwards?" — the
 * versions installed now and the schemas on disk against the target's, judged
 * by assessHarnessDowngrade. Null when nothing would; never throws, because a
 * guard may not be the thing that fails an update.
 *
 * `openclaw` / `hermes` say which harnesses this run installs. The warnings for
 * an OpenClaw pin that could not be read, or one whose schemas the tables do
 * not know, are how the guard's own blind spots are found.
 */
async function harnessDowngradeFor(
  pins: HarnessPins,
  scope: { openclaw: boolean; hermes: boolean },
): Promise<HarnessDowngradeDetail | null> {
  try {
    let openclaw = null;
    if (scope.openclaw) {
      if (!pins.openclaw) {
        console.warn(
          "[Updater] could not read which OpenClaw this update installs; the state-DB pre-flight stood down"
          + " until the install step, which asks again on the synced tree",
        );
      } else {
        const supported = {
          state: openclawStateSchemaFor(pins.openclaw),
          agent: openclawAgentSchemaFor(pins.openclaw),
        };
        if (supported.state === null || supported.agent === null) {
          console.warn(
            `[Updater] no state schema recorded for the pinned OpenClaw ${pins.openclaw}; the state-DB pre-flight stood down`,
          );
        }
        const dbPath = statePath();
        const state = dbPath ? readStateSchemaVersion() : null;
        openclaw = {
          target: pins.openclaw,
          installed: await installedOpenclaw(),
          onDisk: {
            state: dbPath && state !== null ? { label: dbPath, version: state } : null,
            agent: newestAgentSchema(),
          },
          supported,
          keepsNewer: pins.keepsNewerOpenclaw,
        };
      }
    }
    let hermes = null;
    if (scope.hermes && pins.hermes && hermesHasData()) {
      hermes = { target: pins.hermes, hasData: true, ...(await readInstalledHermes(pins.hermes.commit)) };
    }
    const downgrades = assessHarnessDowngrade({ openclaw, hermes });
    return downgrades.length > 0 ? { branch: pins.branch, downgrades } : null;
  } catch (err) {
    console.warn(
      "[Updater] could not compare the harnesses before the update:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * For the Settings update-branch route: would updates that follow `branch`
 * install an older harness than the one that wrote this box's data? Read off
 * `origin/<branch>` without checking anything out; null when not, or when it
 * could not be told (an unreachable origin, a branch origin does not carry —
 * the update then refuses with its own sentence).
 */
export async function checkBranchHarnessDowngrade(branch: string): Promise<HarnessDowngradeDetail | null> {
  const scope = { openclaw: !openclawIsAbsent(), hermes: hasHermesHarness() };
  if (!scope.openclaw && !scope.hermes) return null;
  return harnessDowngradeFor(await readPinsAtBranch(branch, scope.hermes), scope);
}

/**
 * "This box's data is newer than the harness this update would install" —
 * asked BEFORE anything is touched, answered with the sentence and the detail
 * the screen localises, or not at all.
 *
 * `moment` (see DowngradeMoment): `before-update` is ahead of step 1, and
 * nothing has changed; `before-install` is the `openclaw_install` boundary,
 * after the repo sync and the package steps ahead of it have run — but before
 * the core is touched, so the assistant still has the one it had.
 *
 * WHY IT IS A PRE-FLIGHT AND NOT A FAILURE MESSAGE. OpenClaw migrates
 * `~/.openclaw/state/openclaw.sqlite` forward and NEVER back. A box whose store
 * a newer core has opened is on a schema every older core refuses outright, and
 * the refusal arrives from `npm install -g openclaw@<pin>`'s first CLI call —
 * i.e. from INSIDE `openclaw_install`, after the step has retired the working
 * core and written a new one over it. That is how a customer's V4.0 update
 * stopped dead at "Updating OpenClaw" with "the device pins 2026.9.3, but
 * ~/.openclaw/state/openclaw.sqlite uses schema 17 and this build supports only
 * schema 16" (TASK-1088), leaving a box with no assistant and an update it
 * could only retry into the same wall. The numbers are knowable before anything
 * is touched, so they are read before anything is touched.
 *
 * IT REFUSES ONLY ON PROOF (assessHarnessDowngrade): a database on a newer
 * schema than the target declares, or a target older than what is installed.
 * Every unknown — a target pin that could not be read, a pin whose schemas are
 * not in the tables, a device with no store, a store that could not be read, a
 * version that cannot be ordered — returns null, because none of them is
 * evidence, and an update refused over an unknown strands exactly the box an
 * update repairs. Standing down costs what the box has today: the mid-run
 * failure, which the installer's own pre-check now stops before the core is
 * swapped.
 *
 * `pins` are what the update will install — see readUpdateTargetPins for why
 * that is not simply the pin file on disk.
 */
async function harnessDowngradeRefusal(
  pins: HarnessPins,
  scope: { openclaw: boolean; hermes: boolean },
  moment: DowngradeMoment,
): Promise<{ message: string; detail: HarnessDowngradeDetail } | null> {
  const detail = await harnessDowngradeFor(pins, scope);
  return detail ? { detail, message: harnessDowngradeMessage(detail, moment) } : null;
}

/** Settle the run as refused before step 1: the box is as it was. */
async function refuseBeforeStepOne(
  error: string,
  errorCode: HarnessDowngradeErrorCode | typeof TRIAL_TARGET_UNSUPPORTED_CODE,
  detail?: HarnessDowngradeDetail,
) {
  runtime.state.phase = "failed";
  runtime.state.error = error;
  runtime.state.errorCode = errorCode;
  if (detail) runtime.state.downgrade = detail;
  runtime.state.currentStepIndex = -1;
  await clearUpdateLock();
}

/**
 * A trial box updates in place, but never onto code with no trial support
 * (TASK-3179): main has no scripts/trial/ and no /setup-api/trial routes, and
 * a box moved there is no trial any more. Asked of `origin/<update branch>`
 * after one fetch — the ref step 1 resets to, as fetched or, when the fetch
 * fails, as step 1 would find it on disk. No such ref counts as no support.
 */
async function trialTargetLacksSupport(): Promise<boolean> {
  let upstream: string;
  try {
    ({ upstream } = await resolveUpdateBranch(PROJECT_DIR));
  } catch {
    // Unresolvable: step 0 refuses the run with its own sentence.
    return false;
  }
  if (!upstream.startsWith("origin/")) return true;
  const branch = upstream.slice("origin/".length);
  if (!isSafeBranch(branch)) return true;
  await reachOrigin(PROJECT_DIR, ["fetch", "--quiet", "origin", branch], { timeout: 20_000, attempts: 1 });
  return (await showAtRef(upstream, "scripts/trial/pool-agent.mjs")) === null;
}

/**
 * The override's first half: back the data up, then tell the installer which
 * core it may set the newer databases aside for (harness-downgrade-backup.ts).
 * Both happen or the run is refused with the reason — never a downgrade
 * without a backup behind it.
 */
async function backUpForDowngrade(
  detail: HarnessDowngradeDetail,
): Promise<{ ok: true } | { ok: false; message: string; reason: string }> {
  console.warn(
    `[Updater] installing an older harness at the owner's request; backing its data up first: ${
      detail.downgrades.map((d) => `${d.harness} ${d.installed ?? "?"} -> ${d.target}`).join(", ")}`,
  );
  // The OpenClaw backup child is pinned to this device's tree, like every
  // other `openclaw` the updater starts.
  const backup = await backUpBeforeDowngrade(detail.downgrades, openclawChildEnv());
  if (!backup.ok) {
    return {
      ok: false,
      message: "The assistant's data could not be backed up, so the older version was not installed and "
        + `nothing was changed: ${backup.reason}`,
      // The screen says the sentence in the owner's language and this as given.
      reason: backup.reason,
    };
  }
  try {
    await writeDowngradeAuthorization({
      openclaw: detail.downgrades.find((d) => d.harness === "openclaw")?.target ?? null,
      hermes: detail.downgrades.find((d) => d.harness === "hermes")?.target ?? null,
      hermesCommit: detail.downgrades.find((d) => d.harness === "hermes")?.targetCommit ?? null,
      backupDir: backup.dir,
    });
  } catch (err) {
    const message = `The assistant's data was backed up to ${backup.dir}, but the installer could not be told to use it, `
      + `so the older version was not installed and nothing was changed: ${err instanceof Error ? err.message : String(err)}`;
    // The whole sentence, not just the error: here the backup DID happen, and
    // where it went is what the owner needs from this rare failure.
    return { ok: false, message, reason: message };
  }
  warnUpdate("harness-downgrade-backup", backup.summary);
  return { ok: true };
}

/** Execute or resume update steps, recording failure and respecting host maintenance ownership. */
async function runUpdate(steps: UpdateStepDef[], startFrom: number, options: RunOptions): Promise<void> {
  // The root-owned desktop adapter serializes its own core writers and
  // restores the gateway on both outcomes. An outer appliance guard made it
  // leave Telegram stopped until gateway_verify, which a failed rebuild or
  // rejected core pin never reaches. Resolve once for this run/continuation.
  const desktopIntegration = hasX64DesktopIntegration(PROJECT_DIR);
  // A PC installed with install-x64.sh and no integration package: its root
  // helper has no bootstrap_updater or rebuild_reboot, so those two run as the
  // owner and every other root step is best-effort (execX64InstallRootStep).
  // An appliance answers false here and runs exactly as before.
  const x64Install = !desktopIntegration && hasX64Install(PROJECT_DIR);
  // One card per half of the run: the half after the UI restart is a new
  // process, and its skips are its own.
  const x64Skipped: X64SkippedSteps = {
    code: startFrom === 0 ? X64_ROOT_STEPS_SKIPPED : `${X64_ROOT_STEPS_SKIPPED}:after-restart`,
    labels: [],
  };
  // The step an interrupted run died in, when this run resumes from it. It is
  // run again, never skipped as "already at the pin": the work it was doing
  // when it died may be what is unfinished.
  let resumedAt = -1;
  // Where the caller asked to start: 0 is a new run, anything later the second
  // half of one (the raw log goes on in the file the first half wrote).
  const requestedStart = startFrom;
  // Lock the desktop FIRST, AWAITED, before anything that can take time.
  //
  // It used to sit below the internet check and the drift baseline — up to two
  // 10 s ICMP attempts, an 8 s HTTPS HEAD and a `git` shell-out — and the
  // update was already accepted (`{started:true}`) for that whole window. A web
  // server replaced in it left NO trace on disk, so the run was lost and the
  // box reported "nothing is running" (TASK-731). The lock is the only durable
  // record that a run exists, so it goes on disk before the run can be lost.
  //
  // Scoped to the flow that contains the RESTART step: that is the one that
  // runs `git reset --hard` and `git clean -fd` over the project. The
  // OpenClaw-only flow reinstalls a package and bounces the gateway, and
  // locking the owner's desktop for that would be over-reach. It also covers
  // the continuation, whose flag survived the reboot but may not have on a box
  // that was power-cycled instead.
  const ownsTheDesktop = steps.some((s) => s.id === RESTART_STEP_ID);
  if (ownsTheDesktop) {
    await setUpdateLock();
    // A run started over an INTERRUPTED one continues from the step that died,
    // not from the top. Every step is an idempotent root unit, and a box that
    // died inside `openclaw_install` has no runnable core until that step runs
    // again — so the card's "Resume update" is a resume, and the verdict's own
    // sentence says so. Read AFTER the lock (the first disk write, the one durable record
    // that a run exists) and BEFORE the clear below takes the record; only the
    // owner's fresh full run asks for it, the continuation and the OpenClaw-only
    // flow pass their own start.
    if (options.resumeFromInterruption && startFrom === 0) {
      const at = await interruptedStepIndex(steps);
      if (at > 0) {
        // The network FIRST, while the record is still on disk: these boxes
        // are on WiFi and the desktop is reachable seconds after boot, and a
        // resume refused for want of a network must not forfeit its position —
        // the next press has to land on the same step, not on step 1.
        if (!(await checkInternet())) {
          runtime.state.phase = "failed";
          runtime.state.error = "No internet connection. Check your WiFi and try again.";
          runtime.state.currentStepIndex = -1;
          await clearUpdateLock();
          return;
        }
        startFrom = at;
        resumedAt = at;
        for (let i = 0; i < at; i++) runtime.state.steps[i].status = "completed";
        runtime.state.currentStepIndex = at;
        // The interrupted run's own diagnosis (the drift warnings it persisted
        // before its first step) travels with the resume, the way it travels
        // across the reboot: `captureDriftBaseline` below is a fresh run's.
        runtime.state.warnings = await restoreWarnings();
        console.log(`[Updater] Continuing the interrupted update from step ${at + 1}: ${steps[at].label}`);
      }
    }
    // AND clear what the last run left behind, in the same awaited prologue.
    //
    // `update_completed` is the discriminator resumeContinuation uses to tell
    // "an update was interrupted" from "one finished and only failed to release
    // its lock". Left standing, a FORCED run started after a successful one
    // (exactly what e2e-install's upgrade spec does, twice) would take the
    // lock, die before the rebuild writes its continuation flag, and be read as
    // the finished one — swallowing the very report the branch exists to make.
    // The box is not "completed" while it is updating, and the run writes both
    // again when it is.
    //
    // HERE rather than in startUpdate, and awaited: the window this whole
    // change is about begins when the first step runs, and by then the markers
    // are gone. A restart in the microseconds before this line finds no lock
    // either — both are written in the same prologue — so resumeContinuation
    // correctly says nothing.
    //
    // Reported and not fatal, the same rule setUpdateLock follows: refusing to
    // update a box because a marker could not be cleared is the worse outcome
    // by some way, and a config store that cannot be written is exactly the
    // state an update exists to repair. What it costs, said out loud, is that a
    // later interrupted run may be read as this one having finished.
    try {
      await setMany({
        [UPDATE_INTERRUPTED_KEY]: undefined,
        [UPDATE_INTERRUPTED_DETAIL_KEY]: undefined,
        update_completed: undefined,
        update_completed_at: undefined,
      });
    } catch (err) {
      console.warn(
        "[Updater] Could not clear the previous run's markers - an interruption of THIS run may be reported as a completed update:",
        err instanceof Error ? err.message : err,
      );
    }
  }

  // The raw log of this run (update-raw-log.ts): a new file for a new run, the
  // same file for the half after the restart and for a resumed run, so the
  // owner reads one transcript of one update. After the resume is resolved, so
  // a resume is known for one, and before anything below can refuse the run,
  // so a refusal is in it too.
  const continuing = requestedStart > 0 || resumedAt >= 0;
  await openUpdateLog({
    fresh: !continuing,
    flow: ownsTheDesktop ? "update" : "openclaw",
    title: continuing
      ? `${requestedStart > 0 ? "ClawBox restarted on the new build" : "Continuing the interrupted update"}`
        + ` — from step ${startFrom + 1}: ${steps[startFrom]?.label ?? ""}`
      : ownsTheDesktop ? "ClawBox update" : "OpenClaw update",
  });

  // THE STATE-SCHEMA PRE-FLIGHT — its first ask; the second stands at the
  // `openclaw_install` boundary in the loop.
  //
  // After the resume index has been resolved, so the question is asked about
  // the steps this run will ACTUALLY execute: a continuation or a resume that
  // is already past `openclaw_install` has its new core on the disk and must
  // not be stopped by a check it has overtaken — that would strand a half-
  // updated box. And before the loop, so it is ahead of every step that
  // changes the device, which is the whole point (see newerStateSchemaRefusal).
  //
  // The lock above is already on disk by now, and is released here the way the
  // internet refusal below releases it: it is a marker saying a run exists, not
  // a change to the box, and the run it marks is over as of this line.
  //
  // ASKED OF THE PIN THIS RUN INSTALLS (TASK-1197). With the repo sync still
  // ahead, that is the target release's pin, fetched and read without checking
  // anything out; once the sync is behind the run (the OpenClaw-only flow never
  // has one, a resume may be past it) the tree on disk IS the target. When the
  // target could not be read, the `openclaw_install` boundary below asks again
  // on the synced tree — `schemaCheckedPin` is what it compares against, so a
  // pin already cleared here is not asked twice.
  //
  // AND OF EVERY HARNESS IT MOVES. A run that syncs the checkout installs the
  // target branch's Hermes too, so on a box that runs Hermes that pin is read
  // off the same fetch; a run that is past the sync, or never has one, installs
  // the Hermes the box already has.
  //
  // THE OVERRIDE. `allowHarnessDowngrade` is the owner's "Back up and update
  // anyway": instead of the refusal, the data is backed up (ClawKeep, else the
  // harness's own backup command) and the installer is told which core it may
  // set the newer databases aside for. No backup, no downgrade. Every run
  // first withdraws any such authorisation an earlier one left — an override
  // run writes its own after its backup — so no run can ever set data aside
  // on an override it was not given.
  const remainingSteps = steps.slice(startFrom);

  // THE UPDATE CHANNEL (src/lib/update-channel.ts), asked before anything that
  // moves the checkout. Step 0 on an appliance is install.sh, which reads the
  // pin and never this channel: a CLAWBOX_UPDATE_CHANNEL it cannot honour
  // would otherwise move the tree first and be refused only at the restart
  // step's resolveUpdateBranch, over a box already half-moved. Refused here
  // the way the internet check below refuses: the box is as it was. Every box
  // whose channel is decided — every Jetson with no override — passes.
  if (remainingSteps.some((s) => s.id === "bootstrap_updater" || s.id === RESTART_STEP_ID)) {
    try {
      currentUpdateChannel(PROJECT_DIR);
    } catch (err) {
      if (!(err instanceof UpdateChannelError)) throw err;
      console.error(`[Updater] refusing the update before step 1: ${err.message}`);
      runtime.state.phase = "failed";
      runtime.state.error = err.message;
      runtime.state.currentStepIndex = -1;
      await clearUpdateLock();
      return;
    }
  }

  let schemaCheckedPin: string | null = null;
  const syncAhead = remainingSteps.some((s) => s.id === "bootstrap_updater");
  // isTrialBox's stat, made synchronously: every other box goes on without an extra await.
  // At every step that moves the checkout: the sync, and the restart, which
  // resets it to the update branch as resolved THEN — a run resumed there
  // after the owner changed the branch is asked too. A target with trial
  // support passes, so a supported resume goes on as before.
  const movesCheckout = syncAhead || remainingSteps.some((s) => s.id === RESTART_STEP_ID);
  if (movesCheckout && existsSync(TRIAL_ENV_PATH) && (await trialTargetLacksSupport())) {
    console.error(`[Updater] refusing the update before step 1: ${TRIAL_TARGET_UNSUPPORTED_MESSAGE}`);
    await refuseBeforeStepOne(TRIAL_TARGET_UNSUPPORTED_MESSAGE, TRIAL_TARGET_UNSUPPORTED_CODE);
    return;
  }
  const downgradeScope = {
    openclaw: remainingSteps.some((s) => s.id === "openclaw_install"),
    hermes: syncAhead && hasHermesHarness(),
  };
  if (downgradeScope.openclaw || downgradeScope.hermes) {
    await clearDowngradeAuthorization();
    const pins = syncAhead ? await readUpdateTargetPins(downgradeScope.hermes) : await readCheckoutPins(false);
    const refusal = await harnessDowngradeRefusal(pins, downgradeScope, "before-update");
    schemaCheckedPin = pins.openclaw;
    if (refusal && !options.allowHarnessDowngrade) {
      console.error(`[Updater] refusing the update before step 1: ${refusal.message}`);
      await refuseBeforeStepOne(refusal.message, HARNESS_DOWNGRADE_CODE, refusal.detail);
      return;
    }
    if (refusal) {
      const backup = await backUpForDowngrade(refusal.detail);
      if (!backup.ok) {
        console.error(`[Updater] refusing the update before step 1: ${backup.message}`);
        await refuseBeforeStepOne(backup.message, HARNESS_DOWNGRADE_BACKUP_FAILED_CODE, {
          ...refusal.detail,
          backupFailure: backup.reason,
        });
        return;
      }
    }
  }

  // (A resumed run made this check above, before the record it resumes from
  // was cleared.)
  if (startFrom === 0 && !(await checkInternet())) {
    runtime.state.phase = "failed";
    runtime.state.error = "No internet connection. Check your WiFi and try again.";
    runtime.state.currentStepIndex = -1;
    await clearUpdateLock();
    return;
  }

  // Diagnose the box BEFORE step 1 refreshes the repo — step 1 is what erases
  // the evidence. Only on a fresh run of the full flow: a continuation restores
  // the warnings this call persisted, and the OpenClaw-only flow never syncs
  // the repo, so there is nothing for it to observe.
  if (startFrom === 0 && steps.some((s) => s.id === RESTART_STEP_ID)) {
    await captureDriftBaseline();
  }

  // Before step 1 moves the tree: where a failed run puts it back (TASK-1423).
  // Only a run that starts with the sync records one; a continuation or resume
  // keeps the target recorded before its own step 1.
  const ownsCheckout = steps.some((s) => s.id === RESTART_STEP_ID);
  if (ownsCheckout && remainingSteps.some((s) => s.id === "bootstrap_updater")) {
    await recordCheckoutRollbackTarget();
  }

  let failed = false;
  // The pin `openclaw_install`'s pre-flight read, for the line the appliance's
  // fast path logs.
  let corePin: string | null = null;

  for (let i = startFrom; i < steps.length; i++) {
    const step = steps[i];
    runtime.state.currentStepIndex = i;
    runtime.state.steps[i].status = "running";
    runtime.state.steps[i].error = undefined;
    void logUpdateStepStart(step, i, steps.length);

    // Re-assert the lock at every step boundary, because another PROCESS can
    // drop it. config-store.set is an unlocked read-modify-write of the whole
    // of data/config.json, and post_update runs install.sh and restarts the
    // gateway — both of which have that file open by their own paths
    // (install.sh:2894, scripts/gateway-pre-start.sh's CLAWBOX_DEVICE_STORE).
    // A writer that READ the file before we set the flag and wrote after
    // silently removes it, and nothing in this process would ever know.
    //
    // Observed on hardware, 2026-09-04: the flag was set at 17:44, gone by
    // 17:51, and the run did not finish until 17:53:29 — so the owner's
    // desktop unlocked while post_update was still rewriting the box, which is
    // the one thing this lock exists to prevent. One cheap write per step
    // heals that within a step instead of leaving it lost for the rest of a
    // ten-minute run.
    // …naming the step about to run, so a successor of this process can say
    // where a dead run stopped and continue from there.
    if (ownsTheDesktop) {
      await setUpdateLock(step.id, runtime.state.steps.filter((s) => s.status === "failed").map((s) => s.id));
    }

    // THE PRE-FLIGHT'S SECOND ASK, at the one boundary where the pin on disk is
    // exactly the one install.sh is about to read (TASK-1197): the repo sync is
    // behind the run and the core has not been touched. Only for a pin the first
    // ask did not already clear — a target that could not be fetched then, or
    // a sync that landed somewhere else. Refused HERE, the step is failed with
    // the sentence and the run stops: the steps before it changed packages and
    // the checkout, never OpenClaw, so the assistant keeps the core it has
    // instead of the retired one the install would have left.
    //
    // An override run backs up here instead, for a pin the first ask could not
    // read; one whose authorisation already names this pin goes ahead.
    if (step.id === "openclaw_install") {
      const installing = await readPinnedOpenclawVersion();
      const refusal = installing === schemaCheckedPin
        ? null
        : await harnessDowngradeRefusal(
          await readCheckoutPins(false),
          { openclaw: true, hermes: false },
          "before-install",
        );
      let stop: { message: string; code: HarnessDowngradeErrorCode; backupFailure?: string } | null = null;
      if (refusal && !options.allowHarnessDowngrade) {
        stop = { message: refusal.message, code: HARNESS_DOWNGRADE_CODE };
      } else if (refusal && !(await downgradeAuthorizedFor(installing))) {
        const backup = await backUpForDowngrade(refusal.detail);
        if (!backup.ok) {
          stop = { message: backup.message, code: HARNESS_DOWNGRADE_BACKUP_FAILED_CODE, backupFailure: backup.reason };
        }
      }
      if (refusal && stop) {
        console.error(`[Updater] refusing to install OpenClaw ${installing}: ${stop.message}`);
        runtime.state.steps[i].status = "failed";
        runtime.state.steps[i].error = stop.message;
        runtime.state.error = stop.message;
        runtime.state.errorCode = stop.code;
        runtime.state.downgrade = stop.backupFailure === undefined
          ? refusal.detail
          : { ...refusal.detail, backupFailure: stop.backupFailure };
        void logUpdateStepEnd(step, "failed", stop.message);
        failed = true;
        break;
      }
      // A NEWER CORE STAYS, unless the owner took the override above. On the
      // appliance the step itself keeps it and matches its plugins to it. An
      // x64 PC's root helper may be older than that rule, which no update
      // replaces, so there the step is not started at all, resumed or not.
      // Not for desktopCoreReplacementPending() either: settling an unfinished
      // replacement migrates this core's data again, and a refusal puts the older
      // core and its old data back. Its marker and recovery point stay, and the
      // first update whose pin reaches this core settles them.
      const kept = await openclawNewerThan(installing);
      corePin = kept ?? installing;
      if (kept && (x64Install || desktopIntegration) && !(await downgradeAuthorizedFor(installing))) {
        const line = `OpenClaw ${kept} is newer than ${installing}, the version ClawBox tested; kept`;
        console.log(`[Updater] ${line}`);
        runtime.state.steps[i].status = "completed";
        void logUpdateStepEnd(step, "skipped", line);
        continue;
      }
    }

    // THE CORE IS ALREADY AT THE PIN, on an x64 PC. AFTER the pre-flight
    // above, which still refuses (or backs up for) a downgrade first, and
    // BEFORE any dispatch: a skipped step starts no root unit at all, so there
    // is no gateway stop, no `doctor --fix`, no npm install and no plugin
    // reinstall. The steps after it (openclaw_patch, gateway_setup,
    // post_update, gateway_verify) still run: a ClawBox change to the
    // OpenClaw patches or config needs them, and they are the safety net.
    //
    // x64 PCs only. On the appliance, install.sh's fast path below stays the
    // rule. It also asks whether the plugins, the last full refresh and the
    // gateway are healthy, which an equal version alone does not answer.
    if (step.skipWhenCoreAtPin && (x64Install || desktopIntegration) && i !== resumedAt) {
      const skip = await openclawStepSkip(desktopIntegration);
      if (skip.skip && skip.version) {
        console.log(`[Updater] ${openclawSkippedLine(skip.version)}`);
        runtime.state.steps[i].status = "completed";
        void logUpdateStepEnd(step, "skipped", openclawSkippedLine(skip.version));
        continue;
      }
    }

    // The window the warning read below is bounded by. Taken BEFORE the
    // dispatch, so nothing this step writes can fall outside it, and per step,
    // so one step's marker is never raised over the next one's.
    const stepStartedAt = Date.now();

    console.log(`[Updater] Running step: ${step.label}`);

    // Say what the step is DOING, not only which step it is. Root steps write
    // their sub-phases to the journal they are already writing, so this reads
    // them — it cannot affect how the step is started, timed, or torn down,
    // which is the whole reason it is a separate watcher rather than a change
    // to execAsRoot. `stepStartedAt` bounds it to THIS run of the step.
    // No guard needed on the write: `watchRootStepProgress` promises no headline
    // after its stopper runs, and the `finally` below stops it before the step
    // is marked anything but running.
    //
    // `viaRoot`: the step really goes through a root unit this time. On a PC
    // installed with install-x64.sh the checkout steps run as the owner, and
    // that unit's journal and Result then belong to some earlier run.
    const viaRoot = step.requiresRoot === true && !(x64Install && X64_INSTALL_OWNER_STEPS.has(step.id));
    const stopProgress = viaRoot
      ? watchRootStepProgress(step.id, stepStartedAt, (headline) => {
          runtime.state.steps[i].detail = headline;
        })
      : null;

    try {
      if (x64Install && step.id === "bootstrap_updater") {
        await syncCheckoutAsOwner();
      } else if (x64Install && step.id === RESTART_STEP_ID) {
        await updateClawBoxAsOwner();
      } else if (step.customRun && step.id === RESTART_STEP_ID && !desktopIntegration) {
        // The appliance's rebuild can pause the gateway for the build, then
        // restarts the services or reboots, which ends every agent run in
        // flight. No drain: those stops are a build away, far past a
        // two-minute lease.
        await withGatewayStopHeldForAgentWork(step.id, { drain: false }, step.customRun);
      } else if (step.customRun) {
        await step.customRun();
      } else if (step.requiresRoot && x64Install && step.id === "openclaw_install") {
        // install-x64.sh's core step stops and restarts the gateway itself.
        await withGatewayStopHeldForAgentWork(step.id, { drain: true }, () => execX64InstallRootStep(step, stepStartedAt, x64Skipped));
      } else if (step.requiresRoot && x64Install) {
        await execX64InstallRootStep(step, stepStartedAt, x64Skipped);
      } else if (step.requiresRoot) {
        // Desktop bootstrap also installs a missing Claude CLI. Its HTTPS
        // download alone allows five minutes; use the system-fixup budget.
        // The desktop's core step archives and migrates the state when the
        // pin moves, which is minutes per gigabyte of agent database
        // (X64_DESKTOP_CORE_STEP_TIMEOUT_MS says why the budget is its own).
        // Its patch step shares it: a patch that changed the core restarts the
        // gateway there, behind the same core lock, and a stop waits out the
        // gateway's own drain.
        const timeoutMs = desktopIntegration && step.id === "bootstrap_updater"
          ? 900_000
          : desktopIntegration && (step.id === "openclaw_install" || step.id === "openclaw_patch")
            ? X64_DESKTOP_CORE_STEP_TIMEOUT_MS
            : step.id === "openclaw_install"
              ? await applianceOpenclawInstallTimeoutMs()
              : step.timeoutMs;
        if (step.fastPathStep && !desktopIntegration && !gatewayIsAbsent()
          && await rootStepTookFastPath(step.fastPathStep, timeoutMs)) {
          // Done, with the gateway never stopped: nothing to recover. The fast
          // path holds only for a core at the pin, so say it the way the x64
          // skip above does.
          if (corePin) console.log(`[Updater] ${openclawSkippedLine(corePin)}`);
        } else if (!desktopIntegration && GATEWAY_QUIESCED_ROOT_STEPS.has(step.id) && !gatewayIsAbsent()) {
          await execAsRootWithGatewayQuiesced(step.id, timeoutMs);
        } else if (desktopIntegration && step.id === "openclaw_install") {
          // The desktop adapter's with_gateway_stopped stops the owner's user
          // gateway itself, first thing: the wait and the drain come here.
          await withGatewayStopHeldForAgentWork(step.id, { drain: true }, () => execAsRoot(step.id, timeoutMs));
        } else {
          await execAsRoot(step.id, timeoutMs);
        }
      } else if (step.command) {
        const command = step.command;
        await logUpdateCommand([command], () => execShell(command, {
          timeout: step.timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
        }));
      }
      if (desktopIntegration && step.id === "apt_update") {
        // Existing desktop adapters already refresh the verified mirror and
        // install these dependencies. Deliver the user-owned harness here as
        // well, so updating the UI never requires replacing a host's installed
        // root adapter (which can contain additional workstation repairs).
        // Match the coding runner's capability drop: the web server can carry
        // ambient network capabilities that its installer must not inherit.
        const harnessArgv = [
          "/usr/bin/setpriv",
          "--ambient-caps=-all", "--inh-caps=-all", "--no-new-privs", "--",
          "/bin/bash",
          "/var/lib/clawbox/root-exec-mirror/scripts/x64-migration/install-coding-harness.sh",
          "/var/lib/clawbox/root-exec-mirror/scripts/claude-ds",
          PROJECT_DIR,
        ];
        await logUpdateCommand(harnessArgv, () => execFile(harnessArgv[0], harnessArgv.slice(1), {
          timeout: 900_000,
          maxBuffer: 2 * 1024 * 1024,
        }));
      }
      // A root step that SUCCEEDED can still have skipped a fixup: install.sh's
      // non-fatal steps say so on a `CLAWBOX-WARN:` line, and this is where
      // that reaches the owner instead of only the journal.
      if (viaRoot) await collectRootStepWarnings(step.id, stepStartedAt);
      runtime.state.steps[i].status = "completed";
      console.log(`[Updater] Completed: ${step.label}`);
      void logUpdateStepEnd(step, "completed", undefined, stepStartedAt);
    } catch (err) {
      let message = err instanceof Error ? err.message : "Unknown error";
      // An overrun on an advisory step doesn't fail the update. Serialized
      // gateway writers have already waited for the root unit to settle before
      // reaching this catch, so advancing cannot overlap its remaining work.
      if (err instanceof BudgetOverrunError && step.advisoryOnOverrun) {
        // The marker is read HERE too. `post_update` is the one advisory step,
        // and an overrun is its ORDINARY shape on the repair path (a Hermes
        // clone plus a 3.2 GB model fetch) — so this is the run most likely to
        // have skipped a fixup, and the one where the step is shown green.
        if (viaRoot) await collectRootStepWarnings(step.id, stepStartedAt);
        runtime.state.steps[i].status = "completed";
        console.warn(`[Updater] ${step.label}: ${message} — treating as advisory`);
        void logUpdateStepEnd(step, "completed", `${message} (advisory)`, stepStartedAt);
        continue;
      }
      // Only let the unit's journal override the error when the unit actually
      // FAILED — on a generic budget overrun its last journal line can still
      // be whatever fixup happened to finish most recently. And never over a
      // launcher that could not be asked (root-step-runner's
      // RootStepUnavailableError, duck-typed because route tests mock that
      // module): the unit did not run this time, so its "failed" result and
      // any line in its journal belong to an earlier run, while the message
      // already says what is wrong and names the command that repairs it.
      const launcherUnavailable = (err as { rootStepUnavailable?: boolean } | null)?.rootStepUnavailable === true;
      if (viaRoot && !launcherUnavailable && rootStepResultFailed(await getRootStepResult(step.id))) {
        const rootFailure = await readRootStepFailure(step.id, stepStartedAt);
        if (rootFailure) message = rootFailure;
      }
      // A step that FAILED can still have skipped fixups before it did, and the
      // list of them is the only record of which. Raised as warnings beside the
      // step's own error, never instead of it — `state.steps[i].error` below is
      // untouched.
      if (viaRoot) await collectRootStepWarnings(step.id, stepStartedAt);
      runtime.state.steps[i].status = "failed";
      runtime.state.steps[i].error = message;
      console.error(`[Updater] Failed: ${step.label} — ${message}`);
      void logUpdateStepEnd(step, "failed", message, stepStartedAt);
      failed = true;
      if (step.failFast || (desktopIntegration && step.id === "apt_update")) {
        runtime.state.error = message;
        break;
      }
    } finally {
      // Both exits, including the advisory `continue` and the failFast `break`:
      // a step that has stopped running must not keep the last thing it was
      // doing on screen, and the watcher must not outlive it.
      stopProgress?.();
      runtime.state.steps[i].detail = undefined;
    }
  }

  // The drift diagnosis was taken before step 1 and carried across the reboot,
  // so on a run that WORKED it now describes a tree that no longer exists —
  // and it was reaching the owner as a live instruction to update a box the
  // update had just realigned. Re-measure and retire what this run resolved;
  // anything the box is still drifted by stays, restated from the measurement
  // taken now. A run that FAILED realigned nothing, so it keeps every warning
  // exactly as captured — that is the state the owner has to act on.
  //
  // BEFORE the phase is published, and this order is load-bearing: the status
  // route answers with this very object for any non-idle phase, and the panel
  // stops polling on the first answer that is not `running`. A poll landing
  // between a `completed` written here and this measurement — several git
  // shell-outs, up to their 15 s timeout — would latch the pre-run warnings on
  // the completion card until the owner reloaded the page, which is the exact
  // defect this fix is for.
  //
  // Measured only when there IS a drift warning to settle, so a healthy box
  // does not pay a git shell-out at the end of every run.
  if (!failed && hasDriftWarning(runtime.state.warnings ?? [])) {
    runtime.state.warnings = reconcileDriftWarnings(runtime.state.warnings ?? [], await measureDrift());
  }

  // The warnings have been carried across the reboot and are now in the live
  // state; drop the persisted copy so the NEXT update starts from a clean
  // sheet rather than re-showing a condition it already fixed.
  await set("update_warnings", undefined);

  if (ownsCheckout) {
    if (failed) await rollBackCheckoutIfStranded();
    else await dropCheckoutRollbackTarget();
  }

  if (!failed && options.markCompleted) {
    await setMany({
      update_completed: true,
      update_completed_at: new Date().toISOString(),
      // In the SAME write, so the two records can never disagree: an
      // interruption stamped while this run was going describes this run, and
      // this run finished. Left standing it is read as the newer fact for ever
      // — "Update failed", every step pending, over an update that worked
      // (measured on the Hermes box, 2026-09-06).
      [UPDATE_INTERRUPTED_KEY]: undefined,
      [UPDATE_INTERRUPTED_DETAIL_KEY]: undefined,
    });
  }
  if (!failed && steps.some((s) => s.id === "openclaw_install")) {
    const tested = await readPinnedOpenclawVersion();
    const kept = await openclawNewerThan(tested);
    // Loaded only here: that module imports this one.
    if (kept) await (await import("./update-notice")).notifyOpenclawKept(kept, tested);
  }
  // A terminal phase stops UI polling. Publish only after every final write
  // succeeds; launchUpdate reports a persistence failure through its catch.
  runtime.state.currentStepIndex = -1;
  runtime.state.phase = failed ? "failed" : "completed";

  // Force the next /update/versions poll to refetch — both the device's
  // installed versions and the desktop notification depend on it.
  invalidateVersionCache();
  console.log("[Updater] Update process finished");
}
