/**
 * EC2 machines (TASK-3655): AWS instances a coding run is placed on, started
 * when a task needs one and stopped when it is done.
 *
 * src/lib/coding-machines.ts dispatches acquire, release and test here for a
 * machine of kind "ec2"; it holds the one-holder rule, this module the AWS side.
 *
 * THE SDK is loaded by a dynamic import inside the driver
 * (coding-machines-ec2-sdk.js, whose .d.ts says why it is JavaScript): a box
 * with no EC2 machine never loads it. The AWS keys are read from the coding secret store
 * (`@coding-machines`) for one session and go into the SDK client only — never
 * into a run's environment, a log, an error or an answer. AWS's own error text
 * is never repeated (it can carry account ids): only its error NAME, mapped to
 * a reason word, is.
 *
 * TAGS: every instance is tagged IN its RunInstances call with
 * `clawbox-coding=<this box's id>`, `clawbox-machine=<machine id>` and
 * `clawbox-launched-at=<ISO time>`. Every DescribeInstances filters on
 * `clawbox-coding=<this box's id>`, and before each Start, Stop or Terminate the
 * instance is described again with that filter and its tags re-checked on the
 * answer: an untagged instance, or another box's, is never touched.
 *
 * LIFETIME: an instance is reused while warm (running, or stopped and started
 * again), stopped after `idleMinutes` with no holder and TERMINATED at
 * `ttlHours` after its launch (the launch-time tag: AWS's LaunchTime restarts
 * with every start). A SWEEP — at server start (src/instrumentation.ts), before
 * each acquire and on a timer — re-reads the instances from AWS by tag, never
 * from memory alone, so a restart of the web server leaks nothing: an instance
 * that is past its lifetime, belongs to a removed machine or whose host key the
 * box does not know is terminated; an idle one is stopped. One whose disk
 * keeps work not brought back (`ec2KeepWork`) is stopped at its lifetime's end
 * instead, until that work comes back — the box goes back for it by itself
 * (coding-team.ts fetchKeptWork) — or the machine is removed.
 *
 * SSH keeps the machines' rule — StrictHostKeyChecking=yes against a saved key.
 * The box makes the instance's ed25519 HOST key pair and hands its private half
 * to cloud-init in the user-data, so the public half is pinned (in the cloud
 * ledger) before the first contact. The LOGIN key pair is the machine's own:
 * its private key is the machine's SSH key row in the secret store (made at
 * the first launch), its public key goes to cloud-init's ssh_authorized_keys.
 * The image needs cloud-init, git, node and Claude Code: the EC2 test is a
 * dry run that never logs in, so nothing installs Claude Code on an instance
 * (the SSH test's install path is for SSH hosts), and a run on an instance
 * without it is a lost machine (coding-machines-remote.ts RUN_SCRIPT).
 *
 * COST: src/lib/coding-machines-budget.ts. A capped cloud budget refuses every
 * acquire (`budget_capped`); an instance is stopped as soon as its holder lets
 * it go while the budget is capped — never mid-task. A type with no price is
 * never started.
 */
import crypto from "crypto";
import fs from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR } from "@/lib/config-store";
import { loadEc2Sdk, type Ec2ClientLike, type Ec2Command, type Ec2Instance as Instance, type Ec2Sdk } from "@/lib/coding-machines-ec2-sdk";
import { processStore } from "@/lib/process-store";
import { readDeviceSecret, setDeviceSecret } from "@/lib/project-secrets";
import { getOrCreateDeviceId } from "@/lib/portal-heartbeat";
import { awsKeySecretNames, listMachines, MACHINE_SECRET_SCOPE, sshKeySecretName, sshReachable } from "@/lib/coding-machines";
import {
  announceCloudBudgetIfDue,
  cloudBudgetStatus,
  cloudLedgerHasRoom,
  cloudPriceFor,
  cloudPrices,
  ledgerFreed,
  ledgerHostKey,
  ledgerStarted,
  ledgerStopped,
  ledgerTerminated,
  liveLedgerInstances,
  openLedgerEntry,
  readCloudLedger,
  type CloudLedgerEntry,
} from "@/lib/coding-machines-budget";
import { MACHINE_ID_RE, type Ec2Machine, type MachineTest, type MachineTestFailure, type SshTarget } from "@/lib/coding-machines-shape";

/** The tag that makes an instance this box's: its value is the box's stable id. */
export const EC2_BOX_TAG = "clawbox-coding";
export const EC2_MACHINE_TAG = "clawbox-machine";
export const EC2_LAUNCHED_TAG = "clawbox-launched-at";

/** How often the timer sweeps (src/instrumentation.ts). */
export const EC2_SWEEP_MS = 3 * 60_000;

/** Why an EC2 machine was not handed out — a word, never AWS's text. */
export const EC2_REFUSALS = [
  "budget_capped",
  "unpriced_type",
  "no_key",
  "secret_store",
  "sdk_missing",
  "no_box_id",
  "aws_auth",
  "aws_capacity",
  "aws_config",
  "aws_unreachable",
  "aws_failed",
  "boot_timeout",
  "ssh_timeout",
  "host_key_changed",
  "ledger_unwritable",
  // The owner's Remote machines switch is off (startRefusal).
  "machines_off",
  // Held for another holder: coding-machines.ts says the same for its claims.
  "busy",
  // Its instance keeps work not brought back that the owner did not discard (ec2Forget).
  "kept_work",
] as const;
export type Ec2Reason = (typeof EC2_REFUSALS)[number];

export type Ec2Refusal = { ok: false; reason: string };

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const BOX_ID_RE = /^dev_[a-f0-9]{16}$/;
const INSTANCE_ID_RE = /^i-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
const LAUNCH_TEMPLATE_ID_RE = /^lt-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
const MAX_DESCRIBE_PAGES = 20;

/** A new instance can be unknown to a named DescribeInstances this long: its NotFound says it is gone only after it. */
const NOT_FOUND_AFTER_MS = 10 * MINUTE_MS;

const timing = { pollMs: 5_000, bootWaitMs: 5 * MINUTE_MS, sshWaitMs: 5 * MINUTE_MS, stoppingWaitMs: 3 * MINUTE_MS, sshTryMs: 20_000, callMs: 60_000 };

/** Tests shorten the waits. */
export function _setEc2TimingForTests(next: Partial<typeof timing>): void {
  Object.assign(timing, next);
}

const refuse = (reason: Ec2Reason): Ec2Refusal => ({ ok: false, reason });
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── state ──────────────────────────────────────────────────────────────────

/**
 * The pause before each of the box's own tries to fetch kept work
 * (coding-team.ts fetchKeptWork): one try per pause, then no more.
 */
export const KEPT_FETCH_PAUSES_MS: readonly number[] = [5 * MINUTE_MS, 30 * MINUTE_MS, 2 * HOUR_MS, 8 * HOUR_MS, 24 * HOUR_MS];

/** The instance that keeps a holder's work not brought back, and how fetching it went so far (ec2KeptNote). */
export interface KeptWork {
  machineId: string;
  instanceId: string;
  /** Tries begun. */
  tries?: number;
  /** No try before this time. */
  nextAt?: number;
  /** The last thing the owner was told of it: that the cloud budget holds it back, or that the tries are over. */
  told?: "budget" | "failed";
}

interface Ec2State {
  /** machine id → the holder and the instance it was handed. */
  held: Map<string, { holder: string; instanceId: string }>;
  /** machine id → its last queued AWS work: one at a time per machine. */
  chains: Map<string, Promise<unknown>>;
  idleTimers: Map<string, ReturnType<typeof setTimeout>>;
  sweeping: Promise<void> | null;
  /** image id → the image's root device (for the disk size), and whether it maps EBS volumes besides it. */
  images: Map<string, { imageId?: string; rootDevice?: string; extraVolumes?: boolean }>;
  /** The last AWS start's turn, across every machine (startTurn). */
  starts: Promise<void>;
  /** holder → the instance that keeps its work not brought back (ec2KeepWork); KEPT_PATH on disk, read once (keptWork). */
  kept: Map<string, KeptWork>;
  keptRead: boolean;
  /** KEPT_PATH is there but could not be read: never written over, and every instance is treated as keeping work (stopped, never terminated, at its lifetime's end). */
  keptUnreadable: boolean;
  /** Holders whose hold was cleared while KEPT_PATH could not be read: the file's rows for them are not brought back (readKeptWork). */
  keptCleared: Set<string>;
  /** The last write of KEPT_PATH failed: written again by every sweep until it is (sweepEc2Machines), so a restart finds what memory holds. */
  keptUnsaved: boolean;
  /** machine id → who holds which instance, as last written to HOLDS_PATH (this server's, and one a server that died left); read once (holds). */
  holds: Map<string, Hold> | null;
  /** HOLDS_PATH is there but could not be read: read again at each look, never written over, and a machine nothing is known of counts as held (unknownHold). */
  holdsUnreadable: boolean;
  /** Machines whose hold ended while HOLDS_PATH could not be read: the file's rows for them are not brought back. */
  holdsCleared: Set<string>;
}

const st = processStore<Ec2State>("coding-machines-ec2", () => ({
  held: new Map(),
  chains: new Map(),
  idleTimers: new Map(),
  sweeping: null,
  images: new Map(),
  starts: Promise.resolve(),
  kept: new Map(),
  keptRead: false,
  keptUnreadable: false,
  keptCleared: new Set(),
  keptUnsaved: false,
  holds: null,
  holdsUnreadable: false,
  holdsCleared: new Set(),
}));

/**
 * The instances that keep work not brought back, as the box last knew them:
 * written BEFORE the holder releases its instance (ec2KeepWork), so a restart
 * of the web server never forgets one — the sweep would otherwise terminate it
 * at its lifetime's end, and its disk with the only copy of that work. Small
 * and rare, so read and written synchronously.
 */
export const KEPT_WORK_FILE_NAME = "coding-machines-kept.json";
const KEPT_PATH = path.join(DATA_DIR, KEPT_WORK_FILE_NAME);
const HOLDER_TEXT_RE = /^[\x20-\x7e]{1,200}$/;

/** The kept map, read from disk the first time it is asked for in this process. */
function keptWork(): Map<string, KeptWork> {
  if (st.keptRead) return st.kept;
  st.keptRead = true;
  readKeptWork();
  // With what only a hold tells of (Hold.kept).
  holds();
  return st.kept;
}

/**
 * KEPT_PATH into the kept map — the first time, and again at each sweep while
 * it could not be read (sweepEc2Machines): a hold kept in memory meanwhile is
 * never replaced by the file's.
 */
function readKeptWork(): void {
  try {
    const raw = JSON.parse(fs.readFileSync(KEPT_PATH, "utf8")) as { kept?: unknown };
    for (const row of Array.isArray(raw.kept) ? raw.kept : []) {
      const r = row as { holder?: unknown; machineId?: unknown; instanceId?: unknown; tries?: unknown; nextAt?: unknown; told?: unknown };
      if (typeof r.holder !== "string" || !HOLDER_TEXT_RE.test(r.holder) || typeof r.machineId !== "string" || !MACHINE_ID_RE.test(r.machineId)) continue;
      if (typeof r.instanceId !== "string" || !INSTANCE_ID_RE.test(r.instanceId)) continue;
      if (st.kept.has(r.holder) || st.keptCleared.has(r.holder)) continue;
      st.kept.set(r.holder, {
        machineId: r.machineId,
        instanceId: r.instanceId,
        ...(typeof r.tries === "number" && r.tries > 0 ? { tries: r.tries } : {}),
        ...(typeof r.nextAt === "number" ? { nextAt: r.nextAt } : {}),
        ...(r.told === "budget" || r.told === "failed" ? { told: r.told } : {}),
      });
    }
    st.keptUnreadable = false;
    st.keptCleared.clear();
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      st.keptUnreadable = false;
    } else if (!st.keptUnreadable) {
      st.keptUnreadable = true;
      console.warn("[coding-machines] the kept EC2 work list could not be read: no instance is terminated at its lifetime's end until it can be");
    }
  }
}

/** The kept map written back (0600, through a temp file): logged, never thrown — the map in memory still holds, and the next sweep writes it again. */
function saveKeptWork(): void {
  // What could not be read is never written over: its rows would be lost.
  keptWork();
  if (st.keptUnreadable) {
    console.warn("[coding-machines] the kept EC2 work list is not written: it could not be read (kept in memory only)");
    return;
  }
  const tmp = untraced(`${KEPT_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const rows = [...keptWork()].map(([holder, k]) => ({ holder, ...k }));
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, kept: rows }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, KEPT_PATH);
    st.keptUnsaved = false;
  } catch {
    fs.rmSync(tmp, { force: true });
    st.keptUnsaved = true;
    console.warn("[coding-machines] the kept EC2 work list could not be written (kept in memory only; written again at the next sweep)");
  }
}

/** Forget the kept work that matches: saved when anything was forgotten. */
function forgetKept(match: (k: { machineId: string; instanceId: string }, holder: string) => boolean): void {
  let changed = false;
  for (const [holder, k] of keptWork()) {
    if (!match(k, holder)) continue;
    st.kept.delete(holder);
    changed = true;
  }
  if (changed) saveKeptWork();
}

/** Who holds which instance, written at each acquire and release: a restart does not end a run (it is reattached), so what `st.held` forgets is not lost with it. */
const HOLDS_PATH = path.join(DATA_DIR, "coding-machines-holds.json");
/** `kept`: KEPT_PATH cannot say that the instance keeps this holder's work (setHold, ec2Release): this row says it. */
type Hold = { holder: string; instanceId: string; kept?: true };

function holds(): Map<string, Hold> {
  if (st.holds && !st.holdsUnreadable) return st.holds;
  const again = st.holdsUnreadable;
  const all = (st.holds ??= new Map());
  try {
    const raw = JSON.parse(fs.readFileSync(HOLDS_PATH, "utf8")) as { holds?: unknown };
    for (const row of Array.isArray(raw.holds) ? (raw.holds as Record<string, unknown>[]) : []) {
      const { holder, machineId, instanceId } = row;
      if (typeof holder === "string" && HOLDER_TEXT_RE.test(holder) && typeof machineId === "string" && MACHINE_ID_RE.test(machineId) && typeof instanceId === "string" && INSTANCE_ID_RE.test(instanceId)) {
        // What this server wrote meanwhile is newer than the file.
        if (all.has(machineId) || st.holdsCleared.has(machineId)) continue;
        all.set(machineId, { holder, instanceId, ...(row.kept === true ? { kept: true as const } : {}) });
        if (row.kept === true && !st.kept.has(holder)) {
          st.kept.set(holder, { machineId, instanceId });
          st.keptUnsaved = true;
        }
      }
    }
    st.holdsUnreadable = false;
  } catch (err) {
    // Only a file that is not there is an empty one.
    st.holdsUnreadable = (err as NodeJS.ErrnoException)?.code !== "ENOENT";
    if (st.holdsUnreadable && !again) console.warn(`[coding-machines] ${HOLDS_PATH} could not be read: who holds an EC2 instance is not known, so none is handed out until it can be, or its instances have ended`);
  }
  if (again && !st.holdsUnreadable) {
    st.holdsCleared.clear();
    writeHolds(all);
  }
  return all;
}

/** Whether a hold on the machine may stand in a holds file that cannot be read. */
const unknownHold = (machineId: string): boolean => !holds().has(machineId) && st.holdsUnreadable && !st.holdsCleared.has(machineId);

/** The hold on a machine a server that died left — this server holds nothing there. */
const leftHold = (machineId: string) => (st.held.has(machineId) ? undefined : holds().get(machineId));

/** A machine's hold is `hold` (null: none), written back (0600, temp file + rename): logged, never thrown. */
function setHold(machineId: string, hold: Hold | null): void {
  const all = holds();
  if (!hold && st.holdsUnreadable) st.holdsCleared.add(machineId);
  // While the kept list does not have it on disk, every write of the hold says that it keeps work.
  const unlisted = hold !== null && (st.keptUnsaved || st.keptUnreadable) && st.kept.get(hold.holder)?.instanceId === hold.instanceId;
  if (hold) all.set(machineId, unlisted ? { ...hold, kept: true } : hold);
  else if (!all.delete(machineId)) return;
  // What could not be read is never written over: its rows would be lost.
  if (!st.holdsUnreadable) writeHolds(all);
}

function writeHolds(all: ReadonlyMap<string, Hold>): void {
  const tmp = untraced(`${HOLDS_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const rows = [...all].map(([machineId, h]) => ({ holder: h.holder, machineId, instanceId: h.instanceId, ...(h.kept ? { kept: true } : {}) }));
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, holds: rows }, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, HOLDS_PATH);
  } catch {
    fs.rmSync(tmp, { force: true });
    console.warn("[coding-machines] the EC2 holds could not be written: a restart would not know who holds an instance");
  }
}

/** A hold is over (released, its instance ended, its machine removed): forgotten in memory and on disk. */
function dropHold(machineId: string): void {
  st.held.delete(machineId);
  setHold(machineId, null);
}

/** Whether a run placed on the machine is live or paused; true when that cannot be read (coding-agent.ts imports this module, so it is loaded here). */
export async function runOnMachine(machineId: string): Promise<boolean> {
  try {
    return (await import("@/lib/coding-agent")).liveRunMachineIds().has(machineId);
  } catch {
    return true;
  }
}

/** Whether a server that died left the machine held, or may have (unknownHold): that holder's work may be only on its instance (one marked kept is protected by that). Ends with its release, or its instance. */
export function ec2LeftHeld(machineId: string): boolean {
  if (unknownHold(machineId)) return true;
  const left = leftHold(machineId);
  return left !== undefined && !isKept(left.instanceId);
}

/** Whether the work an instance keeps is on disk only as its machine's hold: the kept list could not be written (tried once more here), or cannot be read. */
function keptOnlyByHold(machineId: string): boolean {
  const hold = holds().get(machineId);
  if (!hold || !isKept(hold.instanceId)) return false;
  if (st.keptUnsaved) saveKeptWork();
  return st.keptUnsaved || st.keptUnreadable;
}

/** Whether an instance is held or kept for this holder (by this server or one that died): a later acquire hands it that one, never another. */
export function ec2Holds(machineId: string, holder: string): boolean {
  return holds().get(machineId)?.holder === holder || keptWork().get(holder)?.machineId === machineId;
}

/** One AWS conversation per machine at a time: a sweep never stops what an acquire is starting. */
function onMachine<T>(machineId: string, work: () => Promise<T>): Promise<T> {
  const previous = st.chains.get(machineId) ?? Promise.resolve();
  const next = previous.then(work, work);
  const settled = next.then(() => undefined, () => undefined);
  st.chains.set(machineId, settled);
  void settled.then(() => {
    if (st.chains.get(machineId) === settled) st.chains.delete(machineId);
  });
  return next;
}

/**
 * One AWS start at a time across EVERY machine: the ledger's room is asked,
 * the instance started and its ledger row written before the next start asks —
 * two machines' starts never both pass the room check for one entry. Waits
 * for the turn; answers the call that ends it (always called, in a finally).
 */
async function startTurn(): Promise<() => void> {
  const previous = st.starts;
  let done!: () => void;
  st.starts = new Promise<void>((resolve) => {
    done = resolve;
  });
  await previous;
  return done;
}

const isKept = (instanceId: string): boolean => [...keptWork().values()].some((k) => k.instanceId === instanceId);
/** At its lifetime's end: stopped rather than terminated — kept, or the kept list unreadable (it may be). */
const mayKeep = (instanceId: string): boolean => isKept(instanceId) || st.keptUnreadable;

// ── the AWS session ────────────────────────────────────────────────────────

class Ec2Failure extends Error {
  readonly reason: Ec2Reason;
  readonly awsName: string;
  constructor(reason: Ec2Reason, awsName: string) {
    super(`EC2 call failed: ${awsName}`);
    this.name = "Ec2Failure";
    this.reason = reason;
    this.awsName = awsName;
  }
}

interface Session {
  sdk: Ec2Sdk;
  client: Ec2ClientLike;
  boxId: string;
  close(): void;
}

const AUTH_ERRORS = new Set([
  "AuthFailure",
  "UnauthorizedOperation",
  "InvalidClientTokenId",
  "SignatureDoesNotMatch",
  "OptInRequired",
  "Blocked",
  "UnrecognizedClientException",
  "ExpiredToken",
  "InvalidAccessKeyId",
  "PendingVerification",
]);
const CAPACITY_ERRORS = new Set([
  "InsufficientInstanceCapacity",
  "InsufficientCapacity",
  "InstanceLimitExceeded",
  "VcpuLimitExceeded",
  "Unsupported",
  "InsufficientHostCapacity",
]);
const NETWORK_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH"]);

/** An SDK error as a reason word and its NAME — never its message. */
function classify(err: unknown): Ec2Failure {
  if (err instanceof Ec2Failure) return err;
  const e = (err ?? {}) as { name?: unknown; Code?: unknown; code?: unknown; $metadata?: { httpStatusCode?: number } };
  const name = typeof e.name === "string" && /^[A-Za-z0-9.]{1,80}$/.test(e.name) ? e.name : typeof e.Code === "string" ? e.Code.slice(0, 80) : "Error";
  if (name === "DryRunOperation") return new Ec2Failure("aws_failed", name);
  if (AUTH_ERRORS.has(name)) return new Ec2Failure("aws_auth", name);
  if (CAPACITY_ERRORS.has(name)) return new Ec2Failure("aws_capacity", name);
  if (name.startsWith("Invalid") || name === "MissingParameter") return new Ec2Failure("aws_config", name);
  const code = typeof e.code === "string" ? e.code : "";
  if (NETWORK_CODES.has(code) || name === "TimeoutError" || name === "RequestTimeout" || (e.$metadata?.httpStatusCode === undefined && code)) {
    return new Ec2Failure("aws_unreachable", code || name);
  }
  return new Ec2Failure("aws_failed", name);
}

/** One AWS call, bounded by `timing.callMs`: a request that never answers is aborted and fails as aws_unreachable. */
async function send<O>(s: Session, command: Ec2Command): Promise<O> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(Object.assign(new Error("TimeoutError"), { name: "TimeoutError" }));
    }, timing.callMs);
  });
  try {
    return (await Promise.race([s.client.send(command, { abortSignal: abort.signal }), deadline])) as O;
  } catch (err) {
    throw classify(err);
  } finally {
    clearTimeout(timer);
  }
}

/** A DryRun call: AWS answers DryRunOperation when the real call would have been allowed. */
async function dryRun(s: Session, command: Ec2Command): Promise<void> {
  try {
    await send(s, command);
  } catch (err) {
    if (err instanceof Ec2Failure && err.awsName === "DryRunOperation") return;
    throw err;
  }
}

async function boxId(): Promise<string | null> {
  try {
    const id = await getOrCreateDeviceId();
    return BOX_ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The machine's AWS keys, read for this session and handed to the SDK client alone. */
async function openSession(machine: Ec2Machine): Promise<{ ok: true; session: Session } | Ec2Refusal> {
  const names = awsKeySecretNames(machine.id);
  const [keyId, secret] = await Promise.all([
    readDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name: names.accessKeyId }),
    readDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name: names.secretAccessKey }),
  ]);
  if (!keyId.found || !secret.found) {
    const missing = (!keyId.found && keyId.reason === "missing") || (!secret.found && secret.reason === "missing");
    return refuse(missing ? "no_key" : "secret_store");
  }
  const box = await boxId();
  if (!box) return refuse("no_box_id");
  let sdk: Ec2Sdk;
  try {
    sdk = await loadEc2Sdk();
  } catch {
    return refuse("sdk_missing");
  }
  const client = new sdk.EC2Client({
    region: machine.region,
    credentials: { accessKeyId: keyId.value, secretAccessKey: secret.value },
    maxAttempts: 3,
  });
  return {
    ok: true,
    session: {
      sdk,
      client,
      boxId: box,
      close: () => {
        try {
          client.destroy();
        } catch {
          // nothing more to free
        }
      },
    },
  };
}

// ── tags ───────────────────────────────────────────────────────────────────

function tagOf(instance: Instance, key: string): string | undefined {
  return instance.Tags?.find((t) => t.Key === key)?.Value;
}

/** Tagged with THIS box's id — checked on every instance AWS answers, whatever the filter said. */
function isOurs(instance: Instance, box: string): boolean {
  return typeof instance.InstanceId === "string" && INSTANCE_ID_RE.test(instance.InstanceId) && tagOf(instance, EC2_BOX_TAG) === box;
}

const stateOf = (instance: Instance): string => instance.State?.Name ?? "unknown";
const isGone = (instance: Instance): boolean => stateOf(instance) === "terminated" || stateOf(instance) === "shutting-down";

/**
 * This box's instances (all of them, or the named ones), described with the
 * box's tag as a filter. `complete` is false when there were more pages than
 * were read: an instance not listed is then not known to be gone.
 */
async function describeOurs(s: Session, instanceIds?: readonly string[]): Promise<Instance[] & { complete: boolean }> {
  const out: Instance[] = [];
  let token: string | undefined;
  let pages = 0;
  do {
    let res: { Reservations?: { Instances?: Instance[] }[]; NextToken?: string };
    try {
      res = await send(s, new s.sdk.DescribeInstancesCommand({
        Filters: [{ Name: `tag:${EC2_BOX_TAG}`, Values: [s.boxId] }],
        ...(instanceIds ? { InstanceIds: [...instanceIds] } : {}),
        ...(token ? { NextToken: token } : {}),
      }));
    } catch (err) {
      // A named instance that no longer exists is not an error: it is gone.
      if (instanceIds && err instanceof Ec2Failure && err.awsName.startsWith("InvalidInstanceID")) return Object.assign([], { complete: true });
      throw err;
    }
    for (const reservation of res.Reservations ?? []) {
      for (const instance of reservation.Instances ?? []) if (isOurs(instance, s.boxId)) out.push(instance);
    }
    token = res.NextToken;
  } while (token && ++pages < MAX_DESCRIBE_PAGES);
  return Object.assign(out, { complete: !token });
}

/**
 * Start, stop or terminate ONE instance — after describing it again with the
 * box's tag as a filter and checking the tags on the answer: this box's id,
 * and the machine's when one is named. Answers whether the call was made.
 * `before` is asked after that describe, right before the call: a reason it
 * answers is thrown as the refusal, and nothing is sent.
 */
async function mutate(
  s: Session,
  action: "start" | "stop" | "terminate",
  instanceId: string,
  machineId: string | null,
  before?: () => Promise<Ec2Reason | null>,
): Promise<boolean> {
  const [fresh] = await describeOurs(s, [instanceId]);
  if (!fresh || fresh.InstanceId !== instanceId || !isOurs(fresh, s.boxId) || (machineId !== null && tagOf(fresh, EC2_MACHINE_TAG) !== machineId)) {
    console.warn(`[coding-machines] EC2 ${action} of ${instanceId} skipped: it is not tagged as this ClawBox's`);
    return false;
  }
  const refused = before ? await before() : null;
  if (refused) throw new Ec2Failure(refused, refused);
  const Command = action === "start" ? s.sdk.StartInstancesCommand : action === "stop" ? s.sdk.StopInstancesCommand : s.sdk.TerminateInstancesCommand;
  await send(s, new Command({ InstanceIds: [instanceId] }));
  return true;
}

/**
 * Terminate an instance that keeps no work: `kept` when it does, or may, asked
 * after the describe too, right before the call — a close can mark it kept
 * during that wait (ec2KeepWork does not take the machine's turn).
 */
async function endUnkept(s: Session, id: string, machineId: string): Promise<"ended" | "kept" | "skipped"> {
  try {
    return (await mutate(s, "terminate", id, machineId, async () => (mayKeep(id) ? "kept_work" : null))) ? "ended" : "skipped";
  } catch (err) {
    if (err instanceof Ec2Failure && err.reason === "kept_work") return "kept";
    throw err;
  }
}

/** One instance's stop or terminate in a sweep: AWS's no to it is logged and answers `refused`, so the other instances still get theirs. Keys AWS refuses, or no AWS at all, end the sweep. */
async function onItsOwn<T>(id: string, action: "stop" | "terminate", work: Promise<T>, refused: T): Promise<T> {
  try {
    return await work;
  } catch (err) {
    const failure = classify(err);
    if (failure.reason === "aws_auth" || failure.reason === "aws_unreachable") throw failure;
    console.warn(`[coding-machines] EC2 ${action} of ${id} failed: ${failure.awsName}`);
    return refused;
  }
}

// ── keys ───────────────────────────────────────────────────────────────────

function sshString(b: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(b.length);
  return Buffer.concat([length, b]);
}

const OPENSSH_MAGIC = Buffer.from("openssh-key-v1\0", "latin1");
/** The PEM label of an OpenSSH private key; spelled in two words so no source line reads as a key. */
const OPENSSH_LABEL = `${"OPENSSH"} PRIVATE KEY`;
const OPENSSH_KEY_RE = new RegExp(`-----BEGIN ${OPENSSH_LABEL}-----\n([A-Za-z0-9+/=\n]+)\n-----END ${OPENSSH_LABEL}-----`);

/** A new ed25519 key pair: the private key as OpenSSH writes it (no passphrase), the public as `ssh-ed25519 <base64>`. */
export function newEd25519KeyPair(comment: string): { privateKey: string; publicKey: string } {
  const pair = crypto.generateKeyPairSync("ed25519");
  const pub = Buffer.from(pair.publicKey.export({ format: "jwk" }).x as string, "base64url");
  const seed = Buffer.from(pair.privateKey.export({ format: "jwk" }).d as string, "base64url");
  const type = Buffer.from("ssh-ed25519");
  const blob = Buffer.concat([sshString(type), sshString(pub)]);
  const check = crypto.randomBytes(4);
  const body = Buffer.concat([check, check, sshString(type), sshString(pub), sshString(Buffer.concat([seed, pub])), sshString(Buffer.from(comment))]);
  const pad: number[] = [];
  for (let i = 1; (body.length + pad.length) % 8 !== 0; i++) pad.push(i);
  const file = Buffer.concat([
    OPENSSH_MAGIC,
    sshString(Buffer.from("none")),
    sshString(Buffer.from("none")),
    sshString(Buffer.alloc(0)),
    Buffer.from([0, 0, 0, 1]),
    sshString(blob),
    sshString(Buffer.concat([body, Buffer.from(pad)])),
  ]);
  const lines = file.toString("base64").match(/.{1,70}/g) ?? [];
  return {
    privateKey: `-----BEGIN ${OPENSSH_LABEL}-----\n${lines.join("\n")}\n-----END ${OPENSSH_LABEL}-----\n`,
    publicKey: `ssh-ed25519 ${blob.toString("base64")}`,
  };
}

/** The public key inside an unencrypted OpenSSH ed25519 private key; null when it is not one. */
export function publicKeyOfOpenSsh(privateKey: string): string | null {
  const m = OPENSSH_KEY_RE.exec(privateKey);
  if (!m) return null;
  const file = Buffer.from(m[1].replace(/\n/g, ""), "base64");
  if (!file.subarray(0, OPENSSH_MAGIC.length).equals(OPENSSH_MAGIC)) return null;
  let at = OPENSSH_MAGIC.length;
  const next = (): Buffer | null => {
    if (at + 4 > file.length) return null;
    const length = file.readUInt32BE(at);
    if (at + 4 + length > file.length) return null;
    const out = file.subarray(at + 4, at + 4 + length);
    at += 4 + length;
    return out;
  };
  if (next()?.toString() !== "none" || next()?.toString() !== "none" || next() === null) return null;
  if (at + 4 > file.length || file.readUInt32BE(at) !== 1) return null;
  at += 4;
  const blob = next();
  if (!blob) return null;
  const typeLength = blob.length >= 4 ? blob.readUInt32BE(0) : -1;
  if (typeLength !== 11 || blob.subarray(4, 15).toString() !== "ssh-ed25519") return null;
  return `ssh-ed25519 ${blob.toString("base64")}`;
}

/** The machine's login key: the stored one, or a new pair filed under its SSH key row. Answers the PUBLIC key only. */
async function loginPublicKey(machine: Ec2Machine): Promise<string | null> {
  const name = sshKeySecretName(machine.id);
  const stored = await readDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name });
  if (stored.found) {
    const pub = publicKeyOfOpenSsh(stored.value);
    if (pub) return pub;
  } else if (stored.reason !== "missing") {
    return null;
  }
  const pair = newEd25519KeyPair(`clawbox-${machine.name}`);
  try {
    await setDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name, value: pair.privateKey });
  } catch {
    return null;
  }
  return pair.publicKey;
}

/** cloud-init's user-data: THIS host key (so it is pinned before first contact) and the machine's login key. */
export function cloudInitUserData(host: { privateKey: string; publicKey: string }, loginPublicKey: string): string {
  const indent = (text: string, by: string) => text.trimEnd().split("\n").map((line) => `${by}${line}`).join("\n");
  return [
    "#cloud-config",
    "ssh_deletekeys: true",
    "ssh_genkeytypes: []",
    "ssh_keys:",
    "  ed25519_private: |",
    indent(host.privateKey, "    "),
    `  ed25519_public: ${host.publicKey} clawbox-host`,
    "ssh_authorized_keys:",
    `  - ${loginPublicKey} clawbox-login`,
    "ssh_pwauth: false",
    "disable_root: true",
    "",
  ].join("\n");
}

// ── launch settings ────────────────────────────────────────────────────────

/** A block device mapping as AWS describes one (an image's, or a launch template's). */
interface BlockMapping {
  DeviceName?: string;
  Ebs?: unknown;
  NoDevice?: string;
}

/** An EBS volume besides the root one: a disk the ledger would not count. */
const extraEbs = (mappings: readonly BlockMapping[] | undefined, rootDevice: string): boolean =>
  (mappings ?? []).some((m) => m.Ebs !== undefined && m.Ebs !== null && m.NoDevice === undefined && m.DeviceName !== rootDevice);

/**
 * Why the box would not launch what this machine names: what it launches is
 * counted (coding-machines-budget.ts), so the instance gets ONE disk, the root
 * one, at the machine's size. `image`: no literal AMI id to read the root
 * device of (a template whose image AWS resolves at launch, say); `root`: AWS
 * named no root device for it; `volumes`: the image or the template adds EBS
 * volumes besides it, which the ledger would not count (nor end with it).
 */
export type UnsupportedLaunch = "image" | "root" | "volumes";

/** Each in a sentence, for the log and the machine test. */
const UNSUPPORTED_NOTES: Record<UnsupportedLaunch, string> = {
  image: "its launch template names no AMI id (ami-…) whose root disk the ClawBox can size and count, so no instance would be launched",
  root: "AWS named no root device for its image, so the ClawBox cannot size and count its disk, and no instance would be launched",
  volumes: "its image or launch template adds EBS volumes besides the root disk, which the cloud budget would not count, so no instance would be launched",
};

/**
 * The image's root device, so the root disk gets the machine's size. A launch
 * template's default version is resolved on every call and its NUMBER is
 * launched (`templateVersion`): the root device read is always the one of the
 * image that starts. `failed`: AWS did not answer, so the disk the instance
 * would get is not known. `unsupported`: a launch whose disks the box could not
 * count — never started (UnsupportedLaunch).
 */
async function launchImage(s: Session, machine: Ec2Machine): Promise<{ imageId?: string; rootDevice?: string; templateVersion?: string; failed?: true; unsupported?: UnsupportedLaunch }> {
  let imageId = machine.ami;
  let templateVersion: string | undefined;
  let templateMappings: BlockMapping[] | undefined;
  try {
    // Read whenever there is one: with an AMI of the machine's own the
    // template still brings its other settings — its volumes among them.
    if (machine.launchTemplate) {
      const lt = machine.launchTemplate;
      const res = await send<{ LaunchTemplateVersions?: { VersionNumber?: number; LaunchTemplateData?: { ImageId?: string; BlockDeviceMappings?: BlockMapping[] } }[] }>(
        s,
        new s.sdk.DescribeLaunchTemplateVersionsCommand({
          ...(LAUNCH_TEMPLATE_ID_RE.test(lt) ? { LaunchTemplateId: lt } : { LaunchTemplateName: lt }),
          Versions: ["$Default"],
        }),
      );
      const version = res.LaunchTemplateVersions?.[0];
      imageId ??= version?.LaunchTemplateData?.ImageId;
      templateMappings = version?.LaunchTemplateData?.BlockDeviceMappings;
      if (typeof version?.VersionNumber === "number" && Number.isInteger(version.VersionNumber)) templateVersion = String(version.VersionNumber);
    }
    const pinned = templateVersion ? { templateVersion } : {};
    if (!imageId || !/^ami-[0-9a-f]{8,17}$/.test(imageId)) return { ...pinned, unsupported: "image" };
    let image = st.images.get(imageId);
    if (!image) {
      const images = await send<{ Images?: { RootDeviceName?: string; BlockDeviceMappings?: BlockMapping[] }[] }>(s, new s.sdk.DescribeImagesCommand({ ImageIds: [imageId] }));
      const described = images.Images?.[0];
      const rootDevice = described?.RootDeviceName;
      const root = rootDevice && /^\/dev\/[a-z0-9]{1,16}$/.test(rootDevice) ? rootDevice : undefined;
      image = { imageId, ...(root ? { rootDevice: root, extraVolumes: extraEbs(described?.BlockDeviceMappings, root) } : {}) };
      st.images.set(imageId, image);
    }
    const found = { imageId, ...(image.rootDevice ? { rootDevice: image.rootDevice } : {}), ...pinned };
    if (!image.rootDevice) return { ...found, unsupported: "root" };
    if (image.extraVolumes || extraEbs(templateMappings, image.rootDevice)) return { ...found, unsupported: "volumes" };
    return found;
  } catch (err) {
    if (err instanceof Ec2Failure && err.reason === "aws_auth") throw err;
    return { ...(imageId ? { imageId } : {}), ...(templateVersion ? { templateVersion } : {}), failed: true };
  }
}

function launchInput(
  machine: Ec2Machine,
  type: string,
  box: string,
  launchedAt: string,
  rootDevice: string | undefined,
  extra: { userData?: string; clientToken?: string; dryRun?: boolean; templateVersion?: string } = {},
): Record<string, unknown> {
  const tags = [
    { Key: EC2_BOX_TAG, Value: box },
    { Key: EC2_MACHINE_TAG, Value: machine.id },
    { Key: EC2_LAUNCHED_TAG, Value: launchedAt },
    { Key: "Name", Value: `clawbox-${machine.name}` },
  ];
  const lt = machine.launchTemplate;
  return {
    MinCount: 1,
    MaxCount: 1,
    InstanceType: type,
    ...(machine.ami ? { ImageId: machine.ami } : {}),
    ...(lt
      ? {
        LaunchTemplate: {
          ...(LAUNCH_TEMPLATE_ID_RE.test(lt) ? { LaunchTemplateId: lt } : { LaunchTemplateName: lt }),
          ...(extra.templateVersion ? { Version: extra.templateVersion } : {}),
        },
      }
      : {}),
    ...(machine.subnetId ? { SubnetId: machine.subnetId } : {}),
    ...(machine.securityGroupId ? { SecurityGroupIds: [machine.securityGroupId] } : {}),
    ...(rootDevice
      ? { BlockDeviceMappings: [{ DeviceName: rootDevice, Ebs: { VolumeSize: machine.volumeGb, VolumeType: "gp3", DeleteOnTermination: true } }] }
      : {}),
    // Tagged IN the launch: there is no moment the instance exists untagged.
    TagSpecifications: [
      { ResourceType: "instance", Tags: tags },
      { ResourceType: "volume", Tags: tags },
    ],
    MetadataOptions: { HttpTokens: "required", HttpEndpoint: "enabled" },
    // Off whatever a launch template says: a protected instance would refuse the idle stop and the lifetime's end.
    DisableApiStop: false,
    DisableApiTermination: false,
    ...(extra.userData ? { UserData: Buffer.from(extra.userData, "utf8").toString("base64") } : {}),
    ...(extra.clientToken ? { ClientToken: extra.clientToken } : {}),
    ...(extra.dryRun ? { DryRun: true } : {}),
  };
}

const launchedAtOf = (instance: Instance): number => Date.parse(tagOf(instance, EC2_LAUNCHED_TAG) ?? "");
const expiresAt = (instance: Instance, machine: Ec2Machine): number => launchedAtOf(instance) + machine.ttlHours * HOUR_MS;
/** An instance with less life left than this is not handed out: a task would meet its end. */
const minLifeMs = (machine: Ec2Machine): number => Math.min(HOUR_MS, (machine.ttlHours * HOUR_MS) / 2);

function targetOf(machine: Ec2Machine, instance: Instance, hostKey: string): SshTarget | null {
  const host = instance.PublicIpAddress ?? instance.PrivateIpAddress;
  if (!host || !/^[0-9.]{7,15}$/.test(host)) return null;
  return { machineId: machine.id, name: machine.name, host, port: 22, user: machine.user, hostKey: `${host} ${hostKey}` };
}

async function readLedgerOrNull(): Promise<CloudLedgerEntry[] | null> {
  try {
    return await readCloudLedger();
  } catch {
    return null;
  }
}

/** A ledger write that must not stop the AWS side: logged, never thrown. */
async function noted(write: Promise<void>): Promise<void> {
  try {
    await write;
  } catch {
    console.warn("[coding-machines] the cloud ledger could not be written");
  }
}

/**
 * Why no AWS start of `type` may happen now — Remote machines are off (or that
 * cannot be read), the cloud budget is capped, the type lost its price, or the
 * ledger has no room to count it — or null. Asked right before each
 * StartInstances and each RunInstances: any may have changed since the last
 * AWS call.
 */
async function startRefusal(type: string): Promise<Ec2Reason | null> {
  // Loaded here, as in runOnMachine.
  if (!(await import("@/lib/coding-agent").then((m) => m.getMachinesEnabled()).catch(() => false))) return "machines_off";
  const now = Date.now();
  if ((await cloudBudgetStatus(now)).level === "capped") return "budget_capped";
  if ((await cloudPriceFor(type)) === null) return "unpriced_type";
  return (await cloudLedgerHasRoom()) ? null : "ledger_unwritable";
}

/**
 * Whether AWS says by name that a counted instance is ended: a terminated or
 * shutting-down state, or InvalidInstanceID.NotFound once its launch is older
 * than a new id takes to show. Any other answer, an error included, is no.
 */
async function endedByName(s: Session, id: string, entries: readonly CloudLedgerEntry[], now: number): Promise<boolean> {
  try {
    const res = await send<{ Reservations?: { Instances?: Instance[] }[] }>(s, new s.sdk.DescribeInstancesCommand({
      Filters: [{ Name: `tag:${EC2_BOX_TAG}`, Values: [s.boxId] }],
      InstanceIds: [id],
    }));
    return (res.Reservations ?? []).some((r) => (r.Instances ?? []).some((i) => i.InstanceId === id && isGone(i)));
  } catch (err) {
    const launched = Math.min(...entries.filter((e) => e.instanceId === id).map((e) => e.startedAt));
    return classify(err).awsName === "InvalidInstanceID.NotFound" && now - launched >= NOT_FOUND_AFTER_MS;
  }
}

// ── the sweep ──────────────────────────────────────────────────────────────

/**
 * Bring ONE machine's instances in line with its rules, from what AWS says now:
 * terminated past their lifetime or with no pinned host key (stopped instead
 * while one keeps work not brought back), stopped when idle (or at once
 * while the cloud budget is capped) — never one a holder has.
 * `known` names every machine on the box: an instance of a machine that is not
 * among them is an orphan and is terminated (null: an acquire, which judges its
 * own machine's instances only and stops none — it is about to use one).
 * Answers the machine's instances that are left.
 */
async function reconcile(s: Session, machine: Ec2Machine, now: number, known: ReadonlySet<string> | null): Promise<Instance[]> {
  const stopIdle = known !== null;
  const instances = await describeOurs(s);
  const entries = await readLedgerOrNull();
  const capped = (await cloudBudgetStatus(now)).level === "capped";
  const held = st.held.get(machine.id);
  // Asked BEFORE `hold` is read: a file that can be read again between the two is then a loaded hold, never neither.
  const holdUnknown = unknownHold(machine.id);
  const hold = held ?? holds().get(machine.id);
  const left: Instance[] = [];
  const seen = new Set<string>();
  // The machines on the box as they are AFTER the list above: one added since
  // `known` was read may already have an instance in it — never an orphan.
  let registered: Set<string> | null | undefined;
  const stillRegistered = async (owner: string): Promise<boolean> => {
    if (registered === undefined) registered = await listMachines().then((ms) => new Set(ms.map((m) => m.id)), () => null);
    // Not readable: not known to be gone.
    return registered === null || registered.has(owner);
  };
  for (const instance of instances) {
    const id = instance.InstanceId!;
    seen.add(id);
    const owner = tagOf(instance, EC2_MACHINE_TAG);
    if (owner !== machine.id) {
      if (!known || (owner !== undefined && known.has(owner))) continue;
      if (owner !== undefined && (await stillRegistered(owner))) continue;
      // This box's tag, a machine the box no longer has: nothing else would ever end it.
      // Its count closes on evidence only: AWS says it is gone, or took the terminate.
      const ended = isGone(instance) || (await onItsOwn(id, "terminate", mutate(s, "terminate", id, null), false));
      if (ended && !isGone(instance)) console.info(`[coding-machines] terminated ${id}: its machine was removed`);
      if (ended) await noted(ledgerTerminated([id], Date.now()));
      continue;
    }
    if (isGone(instance)) {
      // Gone (the owner's own terminate, say): no holder has it, and the work it kept is gone with it.
      if (hold?.instanceId === id) dropHold(machine.id);
      await noted(ledgerTerminated([id], Date.now()));
      forgetKept((k) => k.instanceId === id);
      continue;
    }
    const expired = !Number.isFinite(launchedAtOf(instance)) || now >= expiresAt(instance, machine);
    // Not while it is held: a ledger lost under a live run ends nothing of that run.
    const unpinned = entries !== null && !ledgerHostKey(entries, id) && hold?.instanceId !== id;
    const over = expired ? "its lifetime is over" : "its host key is not known";
    // Its disk keeps work that was not brought back (ec2KeepWork): it is STOPPED below, never terminated.
    let keeping = (expired || unpinned) && mayKeep(id);
    if ((expired || unpinned) && !keeping) {
      const end = await onItsOwn(id, "terminate", endUnkept(s, id, machine.id), "skipped");
      if (end === "ended") {
        console.info(`[coding-machines] terminated ${id}: ${over}`);
        await noted(ledgerTerminated([id], Date.now()));
        if (hold?.instanceId === id) dropHold(machine.id);
      }
      if (end !== "kept") continue;
      keeping = true;
    }
    const state = stateOf(instance);
    if (state === "running" || state === "pending") {
      const open = entries ? openLedgerEntry(entries, id) : undefined;
      let idleSince = open ? (open.freedAt ?? open.startedAt) : now;
      let uncounted = false;
      if (entries && !open) {
        // Running and not counted (a start the box did not see): counted from AWS's start time.
        const at = Math.min(instance.LaunchTime instanceof Date ? instance.LaunchTime.getTime() : now, now);
        // In the start turn: this row never takes the room a start was just told it has.
        const done = await startTurn();
        try {
          await ledgerStarted({ instanceId: id, machineId: machine.id, type: instance.InstanceType ?? machine.instanceTypes[0], volumeGb: machine.volumeGb, at });
          idleSince = at;
        } catch {
          // Still not counted: never handed out, and stopped by the sweep, until its run is recorded.
          console.warn(`[coding-machines] ${id} runs and the cloud ledger could not count it`);
          uncounted = true;
        } finally {
          done();
        }
      }
      // A hold a server that died left — or may have, on any of them — stands while a run on the machine is live or paused: it was reattached.
      const inUse = held?.instanceId === id || (stopIdle && (hold?.instanceId === id || holdUnknown || unknownHold(machine.id)) && (await runOnMachine(machine.id)));
      if (stopIdle && !inUse) {
        if (uncounted || capped || keeping || now - idleSince >= machine.idleMinutes * MINUTE_MS) {
          if (await onItsOwn(id, "stop", mutate(s, "stop", id, machine.id), false)) {
            console.info(`[coding-machines] stopped ${id}: ${uncounted ? "it is not counted" : capped ? "the cloud budget is capped" : keeping ? `${over}, kept: work not brought back` : "idle"}`);
            await noted(ledgerStopped(id, Date.now()));
            instance.State = { ...instance.State, Name: "stopping" };
            uncounted = false;
          }
        }
      }
      if (uncounted) continue;
    } else if ((state === "stopped" || state === "stopping") && entries && openLedgerEntry(entries, id)) {
      await noted(ledgerStopped(id, Date.now()));
    }
    left.push(instance);
  }
  if (instances.complete) {
    // Counted by the ledger, or keeping work not brought back, and not
    // answered by AWS under this box's tag: asked for by name. Only AWS saying
    // it is ended (or, past a new id's delay, does not exist) closes the count
    // and forgets the kept work (so its holder is not refused forever); any
    // other answer keeps both until the next sweep — a list can miss an
    // instance for a while, and its disk may hold the only copy of that work.
    // Only from a complete list: one cut short says nothing about the rest.
    const missing = entries ? [...liveLedgerInstances(entries)].filter(([id, owner]) => owner === machine.id && !seen.has(id)).map(([id]) => id) : [];
    const keptMissing = [...keptWork().values()].filter((k) => k.machineId === machine.id && !seen.has(k.instanceId)).map((k) => k.instanceId);
    const gone = new Set<string>();
    for (const id of new Set([...missing, ...keptMissing])) if (await endedByName(s, id, entries ?? [], now)) gone.add(id);
    if (entries) await noted(ledgerTerminated(missing.filter((id) => gone.has(id)), Date.now()));
    forgetKept((k) => k.machineId === machine.id && gone.has(k.instanceId));
    if (hold && gone.has(hold.instanceId)) dropHold(machine.id);
    // The holds file cannot be read, and the machine has no instance left: whatever hold it names is over.
    if (!left.length && unknownHold(machine.id)) {
      const counted = await readLedgerOrNull();
      if (counted && ![...liveLedgerInstances(counted)].some(([, owner]) => owner === machine.id)) dropHold(machine.id);
    }
  }
  return left;
}

async function sweepMachine(machine: Ec2Machine, known: ReadonlySet<string>, now: number): Promise<void> {
  const opened = await openSession(machine);
  if (!opened.ok) return;
  try {
    await reconcile(opened.session, machine, now, known);
  } catch (err) {
    console.warn(`[coding-machines] EC2 sweep of ${machine.name} failed: ${classify(err).awsName}`);
  } finally {
    opened.session.close();
  }
}

/**
 * The sweep: every EC2 machine's instances, read from AWS by tag. At server
 * start, before each acquire (its own machine), after an idle timeout and every
 * EC2_SWEEP_MS. Reads the machines file and nothing else on a box with no EC2
 * machine; never throws.
 */
export function sweepEc2Machines(now: number = Date.now()): Promise<void> {
  if (st.sweeping) return st.sweeping;
  const run = (async () => {
    let machines;
    try {
      machines = await listMachines();
    } catch {
      return;
    }
    const known = new Set(machines.map((m) => m.id));
    // A kept-work list that could not be read: read again, and once it is,
    // written with the holds kept in memory meanwhile.
    if (st.keptUnreadable) {
      readKeptWork();
      if (!st.keptUnreadable) saveKeptWork();
    }
    // A kept-work list whose last write failed: written now, before a restart can lose it.
    if (st.keptUnsaved) saveKeptWork();
    // A removed machine's ledger rows are never closed here: its removal
    // closed those AWS confirmed ended (ec2Forget), and one removed with keys
    // AWS refused (or none) may still run — counted until AWS says it is gone
    // (reconcile, from another machine's keys).
    const ec2 = machines.filter((m): m is Ec2Machine => m.kind === "ec2");
    if (!ec2.length) return;
    await Promise.all(ec2.map((m) => onMachine(m.id, () => sweepMachine(m, known, now))));
    // Not awaited: a slow notice must never hold the next sweep back.
    void announceCloudBudgetIfDue(now).catch(() => false);
  })().finally(() => {
    st.sweeping = null;
  });
  st.sweeping = run;
  return run;
}

function armIdleStop(machine: Ec2Machine): void {
  const previous = st.idleTimers.get(machine.id);
  if (previous) clearTimeout(previous);
  const timer = setTimeout(() => {
    st.idleTimers.delete(machine.id);
    void (async () => {
      const machines = await listMachines();
      const current = machines.find((m) => m.id === machine.id);
      if (current?.kind !== "ec2") return;
      const known = new Set(machines.map((m) => m.id));
      await onMachine(current.id, () => sweepMachine(current, known, Date.now()));
    })().catch(() => undefined);
  }, machine.idleMinutes * MINUTE_MS + 5_000);
  timer.unref?.();
  st.idleTimers.set(machine.id, timer);
}

function disarmIdleStop(machineId: string): void {
  const timer = st.idleTimers.get(machineId);
  if (timer) clearTimeout(timer);
  st.idleTimers.delete(machineId);
}

// ── acquire / release ──────────────────────────────────────────────────────

async function waitFor(s: Session, instanceId: string, done: (i: Instance) => boolean, deadlineMs: number): Promise<Instance | null> {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const [instance] = await describeOurs(s, [instanceId]);
    // Not listed is not gone: a new instance can be missing from DescribeInstances for a while.
    if (instance && isGone(instance)) return null;
    if (instance && done(instance)) return instance;
    if (Date.now() >= until) return null;
    await sleep(timing.pollMs);
  }
}

/** Until ssh answers with the pinned key: null when it does, the reason otherwise. */
async function waitForSsh(target: SshTarget): Promise<Ec2Reason | null> {
  const until = Date.now() + timing.sshWaitMs;
  for (;;) {
    const failure = await sshReachable(target, timing.sshTryMs);
    if (failure === null) return null;
    if (failure === "host_key_changed") return "host_key_changed";
    if (failure === "no_key") return "no_key";
    if (Date.now() >= until) return "ssh_timeout";
    await sleep(timing.pollMs);
  }
}

/** Running, with an address and ssh answering; terminated otherwise (it is of no use, and costs) — stopped when it keeps work not brought back. */
async function bringUp(s: Session, machine: Ec2Machine, instanceId: string, hostKey: string): Promise<{ ok: true; target: SshTarget } | Ec2Refusal> {
  let running: Instance | null = null;
  let thrown: Ec2Reason | null = null;
  try {
    running = await waitFor(s, instanceId, (i) => stateOf(i) === "running" && !!targetOf(machine, i, hostKey), timing.bootWaitMs);
  } catch (err) {
    // A readiness describe that failed: not known to come up, so ended like one that did not (its reason kept).
    thrown = classify(err).reason;
  }
  const target = running ? targetOf(machine, running, hostKey) : null;
  const failure: Ec2Reason | null = thrown ?? (target ? await waitForSsh(target) : "boot_timeout");
  if (failure === null && target) return { ok: true, target };
  // One that keeps work not brought back (ec2KeepWork), or is held already, is stopped instead: its disk holds that work.
  const keep = mayKeep(instanceId) || holds().get(machine.id)?.instanceId === instanceId;
  if (await mutate(s, keep ? "stop" : "terminate", instanceId, machine.id).catch(() => false)) {
    await noted(keep ? ledgerStopped(instanceId, Date.now()) : ledgerTerminated([instanceId], Date.now()));
  }
  console.warn(`[coding-machines] EC2 instance ${instanceId} of ${machine.name} ${keep ? "stopped" : "terminated"}: ${failure}`);
  return refuse(failure ?? "ssh_timeout");
}

async function launch(s: Session, machine: Ec2Machine): Promise<{ ok: true; target: SshTarget; instanceId: string } | Ec2Refusal> {
  const prices = await cloudPrices();
  const priced = machine.instanceTypes.filter((t) => typeof prices.instanceHourEur[t] === "number");
  if (!priced.length) return refuse("unpriced_type");
  const login = await loginPublicKey(machine);
  if (!login) return refuse("secret_store");
  const host = newEd25519KeyPair("clawbox-host");
  const userData = cloudInitUserData(host, login);
  const { rootDevice, templateVersion, failed, unsupported } = await launchImage(s, machine);
  // The ledger counts the disk the machine asks for: not launched when AWS could not say which device that is,
  // nor when the launch would get a disk it does not count.
  if (failed) return refuse("aws_failed");
  if (unsupported) {
    console.warn(`[coding-machines] EC2 launch for ${machine.name} refused: ${UNSUPPORTED_NOTES[unsupported]}`);
    return refuse("aws_config");
  }
  let last: Ec2Failure | null = null;
  for (const type of priced) {
    let id: string | undefined;
    // From the room check to the ledger row, one start at a time across every machine.
    const done = await startTurn();
    try {
      // The cap may have been lowered, the type's price removed or the ledger filled since the last AWS call: asked again before each launch.
      const refused = await startRefusal(type);
      if (refused === "unpriced_type") {
        last = new Ec2Failure(refused, refused);
        continue;
      }
      if (refused) return refuse(refused);
      // When THIS attempt is made — after the image lookup and the wait for the
      // turn — for its launch tag and its ledger row alike: never minutes early.
      const at = Date.now();
      let instance: Instance | undefined;
      try {
        const res = await send<{ Instances?: Instance[] }>(
          s,
          new s.sdk.RunInstancesCommand(launchInput(machine, type, s.boxId, new Date(at).toISOString(), rootDevice, { userData, clientToken: crypto.randomUUID(), templateVersion })),
        );
        instance = res.Instances?.[0];
      } catch (err) {
        last = classify(err);
        // Only AWS's definite no for this type (capacity, a setting it refused)
        // tries the next one. Anything else may have launched an instance after
        // all: no second one is started (a sweep ends any that did, as unpinned).
        if (last.reason !== "aws_capacity" && last.reason !== "aws_config") break;
        continue;
      }
      id = instance?.InstanceId;
      if (!id || !INSTANCE_ID_RE.test(id)) {
        last = new Ec2Failure("aws_failed", "NoInstance");
        continue;
      }
      try {
        await ledgerStarted({ instanceId: id, machineId: machine.id, type, volumeGb: machine.volumeGb, hostKey: host.publicKey, at });
      } catch {
        // Not counted means not run: an instance the box cannot account for is ended now.
        await mutate(s, "terminate", id, machine.id).catch(() => false);
        return refuse("ledger_unwritable");
      }
    } finally {
      done();
    }
    console.info(`[coding-machines] launched ${id} (${type}) for ${machine.name}`);
    const up = await bringUp(s, machine, id, host.publicKey);
    return up.ok ? { ...up, instanceId: id } : up;
  }
  console.warn(`[coding-machines] EC2 launch for ${machine.name} failed: ${last?.awsName ?? "no type"}`);
  return refuse(last?.reason ?? "aws_failed");
}

const REUSE_ORDER: Record<string, number> = { running: 0, pending: 1, stopped: 2, stopping: 3 };

async function acquireNow(machine: Ec2Machine, holder: string, heldOnly: boolean): Promise<{ ok: true; target: SshTarget } | Ec2Refusal> {
  // Held for another holder (its release not through yet): never handed to this one too.
  const held = st.held.get(machine.id);
  if (held && held.holder !== holder) return refuse("busy");
  // Read before the sweep below, which forgets a hold whose instance is gone: then nothing is handed, never a new one.
  const left = leftHold(machine.id);
  // Held by this server for this same holder: an acquire of its own just before this one, on the same instance.
  const own = held?.instanceId ?? (left?.holder === holder ? left.instanceId : null);
  const now = Date.now();
  // A capped budget refuses every acquire but this one: its run's work comes home from an instance that is already counted (a start is still refused).
  if (!own && (await cloudBudgetStatus(now)).level === "capped") return refuse("budget_capped");
  const opened = await openSession(machine);
  if (!opened.ok) return opened;
  const s = opened.session;
  try {
    const instances = await reconcile(s, machine, now, null);
    // Asked after the sweep, which forgets a hold whose instance has ended.
    // Nor is a hold replaced that alone tells a restart of the work its instance keeps.
    if (!own && (ec2LeftHeld(machine.id) || keptOnlyByHold(machine.id))) return refuse("busy");
    const entries = (await readLedgerOrNull()) ?? [];
    // The instance that keeps this holder's work not brought back (ec2KeepWork): the only one it is handed, whatever its life left.
    // Likewise the one a server that died left this holder holding: a new instance would not have its run's work.
    const kept = keptWork().get(holder);
    const mine = kept?.machineId === machine.id ? kept.instanceId : own;
    // Asked for the instance it holds or keeps, and a sweep before this forgot it (it ended): never another one, nor a launch.
    if (heldOnly && mine === null) return refuse("aws_failed");
    // coding-machines.ts lets one holder at a time ask: any instance of the machine is free for this one —
    // but one that keeps another holder's work not brought back, which stays that holder's for its harvest.
    const usable = instances
      .filter((i) => ledgerHostKey(entries, i.InstanceId!) !== null && REUSE_ORDER[stateOf(i)] !== undefined && (mine === null ? !mayKeep(i.InstanceId!) : i.InstanceId === mine))
      .sort((a, b) => REUSE_ORDER[stateOf(a)] - REUSE_ORDER[stateOf(b)]);
    let chosen: { target: SshTarget; instanceId: string } | null = null;
    for (const instance of usable) {
      const id = instance.InstanceId!;
      const hostKey = ledgerHostKey(entries, id)!;
      if (id !== mine && expiresAt(instance, machine) - now < minLifeMs(machine)) {
        // Too close to its end to take a task, and nothing else will use it (one that keeps work is left for that work).
        if (!mayKeep(id) && (await endUnkept(s, id, machine.id)) === "ended") await noted(ledgerTerminated([id], Date.now()));
        continue;
      }
      // A warm instance that does not come up is terminated by bringUp; the next one, or a launch, follows.
      const state = stateOf(instance);
      let up: Awaited<ReturnType<typeof bringUp>>;
      if (state === "running" || state === "pending") {
        up = await bringUp(s, machine, id, hostKey);
      } else {
        if ((await cloudPriceFor(instance.InstanceType ?? "")) === null) continue;
        if (state === "stopping" && !(await waitFor(s, id, (i) => stateOf(i) === "stopped", timing.stoppingWaitMs))) continue;
        // From the room check to the ledger row, one start at a time across every machine.
        const done = await startTurn();
        try {
          // The cap, the type's price and the ledger's room are asked again after the describe, right before the start
          // (a refusal is thrown; a price removed meanwhile skips this instance for the next one, or a launch).
          const started = await mutate(s, "start", id, machine.id, () => startRefusal(instance.InstanceType ?? "")).catch((err: unknown) => {
            if (err instanceof Ec2Failure && err.reason === "unpriced_type") return false;
            throw err;
          });
          if (!started) continue;
          try {
            await ledgerStarted({ instanceId: id, machineId: machine.id, type: instance.InstanceType ?? machine.instanceTypes[0], volumeGb: machine.volumeGb, at: Date.now() });
          } catch {
            // Not counted means not run: stopped again and not handed out (a stop that fails is the sweep's).
            await mutate(s, "stop", id, machine.id).catch(() => false);
            return refuse("ledger_unwritable");
          }
        } finally {
          done();
        }
        console.info(`[coding-machines] started warm ${id} for ${machine.name}`);
        up = await bringUp(s, machine, id, hostKey);
      }
      if (!up.ok) continue;
      // The cap may have been reached while it came up: no new holder then (it
      // stays running, for the sweep's stop) — asked once more before it is handed out.
      if (id !== own && (await cloudBudgetStatus(Date.now())).level === "capped") return refuse("budget_capped");
      if (id !== mine && expiresAt(instance, machine) - Date.now() < minLifeMs(machine)) {
        // The wait for it used up its life: ended, never handed out short (one that keeps work is left to the sweep, which stops it).
        if (!mayKeep(id) && (await endUnkept(s, id, machine.id).catch(() => null)) === "ended") await noted(ledgerTerminated([id], Date.now()));
        continue;
      }
      chosen = { target: up.target, instanceId: id };
      break;
    }
    // Its kept instance or nothing: a new one would not hold the work.
    if (!chosen && mine) return refuse("aws_failed");
    if (!chosen) {
      const launched = await launch(s, machine);
      if (!launched.ok) return launched;
      // As for a warm one: a cap reached while it came up hands it to no one (it idles to the sweep's stop).
      if ((await cloudBudgetStatus(Date.now())).level === "capped") return refuse("budget_capped");
      chosen = { target: launched.target, instanceId: launched.instanceId };
    }
    st.held.set(machine.id, { holder, instanceId: chosen.instanceId });
    setHold(machine.id, { holder, instanceId: chosen.instanceId });
    disarmIdleStop(machine.id);
    await noted(ledgerFreed(chosen.instanceId, null));
    return { ok: true, target: chosen.target };
  } catch (err) {
    const failure = classify(err);
    console.warn(`[coding-machines] EC2 acquire for ${machine.name} failed: ${failure.awsName}`);
    return refuse(failure.reason);
  } finally {
    s.close();
    void announceCloudBudgetIfDue().catch(() => false);
  }
}

/**
 * Hand `holder` a running instance of this machine: a warm one (started again
 * when stopped), else a new one — the first of its instance types that
 * launches. Refused `budget_capped` while the cloud budget is capped.
 * `heldOnly`: the instance held or kept for this holder, or nothing.
 */
export async function ec2Acquire(machine: Ec2Machine, holder: string, heldOnly = false): Promise<{ ok: true; target: SshTarget } | Ec2Refusal> {
  return onMachine(machine.id, () => acquireNow(machine, holder, heldOnly));
}

/**
 * The holder is done: the instance idles toward its stop after `idleMinutes`,
 * or stops now while the cloud budget is capped (its task is over: never
 * mid-task).
 */
export async function ec2Release(machine: Ec2Machine, holder: string): Promise<{ ok: true } | Ec2Refusal> {
  return onMachine(machine.id, async () => {
    const held = st.held.get(machine.id);
    if (!held || held.holder !== holder) return { ok: true as const };
    if (keptOnlyByHold(machine.id)) {
      // Let go here, but its hold stays on disk and says that it keeps work: a restart keeps it by that.
      st.held.delete(machine.id);
      setHold(machine.id, { ...held, kept: true });
    } else {
      dropHold(machine.id);
    }
    const now = Date.now();
    await noted(ledgerFreed(held.instanceId, now, now));
    if ((await cloudBudgetStatus(now)).level === "capped") {
      const opened = await openSession(machine);
      if (opened.ok) {
        try {
          if (await mutate(opened.session, "stop", held.instanceId, machine.id)) {
            console.info(`[coding-machines] stopped ${held.instanceId}: the cloud budget is capped`);
            await noted(ledgerStopped(held.instanceId, Date.now()));
          }
        } catch (err) {
          console.warn(`[coding-machines] EC2 stop of ${held.instanceId} failed: ${classify(err).awsName}`);
          armIdleStop(machine);
        } finally {
          opened.session.close();
        }
      } else {
        armIdleStop(machine);
      }
    } else {
      armIdleStop(machine);
    }
    void announceCloudBudgetIfDue(now).catch(() => false);
    return { ok: true as const };
  });
}

/**
 * A workspace's work could not be brought back (coding-machines-remote.ts
 * closeCheckout), before its holder releases the machine: `keep` marks the
 * instance it holds, or held when a server died — past its lifetime the sweep STOPS it instead of
 * terminating it (its disk, still counted, keeps the work), and `holder` is
 * handed that instance again, or nothing, for a later harvest. Removing the
 * machine, or the owner terminating it, still ends it. `keep` false: the work
 * came back, and the instance is under the usual rules again. On disk
 * (KEPT_PATH) before the release, so a restart keeps it.
 * Answers whether an EC2 instance now keeps the work.
 */
/** Whether an instance of this machine keeps work not brought back, or may (the kept list cannot be read): removing the machine ends it. */
export function ec2KeepsWork(machineId: string): boolean {
  return [...keptWork().values()].some((k) => k.machineId === machineId) || st.keptUnreadable;
}

/** Every holder's work an instance keeps; none while the list cannot be read (how often it was tried is not known then). */
export function ec2KeptWork(): (KeptWork & { holder: string })[] {
  const kept = keptWork();
  return st.keptUnreadable ? [] : [...kept].map(([holder, k]) => ({ holder, ...k }));
}

/** Write down how fetching a holder's kept work goes. False, and nothing noted, when it is kept no more or could not be written: a restart would not know of it. */
export function ec2KeptNote(holder: string, note: Pick<KeptWork, "tries" | "nextAt" | "told">): boolean {
  const kept = keptWork().get(holder);
  if (!kept) return false;
  st.kept.set(holder, { ...kept, ...note });
  saveKeptWork();
  if (!st.keptUnsaved && !st.keptUnreadable) return true;
  st.kept.set(holder, kept);
  return false;
}

/** Names exactly what ec2KeepsWork, or a hold a dead server left, is true for now: the owner's discard is good for the work it was asked about, never for work kept since. */
export function ec2KeptDigest(machineId: string): string {
  const rows = [...keptWork()].filter(([, k]) => k.machineId === machineId).map(([holder, k]) => [holder, k.instanceId]).sort();
  const left = ec2LeftHeld(machineId) ? (leftHold(machineId) ?? "unknown") : null;
  return crypto.createHash("sha256").update(JSON.stringify([rows, st.keptUnreadable, left])).digest("hex").slice(0, 16);
}

/** A removed machine's kept work and hold, forgotten — once its removal is done (coding-machines.ts removeMachine). */
export function ec2ForgetKept(machineId: string): void {
  forgetKept((k) => k.machineId === machineId);
  setHold(machineId, null);
}

export function ec2KeepWork(machineId: string, holder: string, keep: boolean): boolean {
  // Held by this server, or by one that died (a close that could not acquire it again); else what it keeps already.
  const held = st.held.get(machineId) ?? holds().get(machineId);
  const kept = keptWork();
  const already = kept.get(holder);
  const instanceId = held?.holder === holder ? held.instanceId : already?.machineId === machineId ? already.instanceId : null;
  if (!keep || !instanceId) {
    // Cleared while the list cannot be read: its row there must not come back once it can.
    if (st.keptUnreadable) st.keptCleared.add(holder);
    if (kept.delete(holder)) saveKeptWork();
    // The hold this server still has says it no longer either: a restart before its release would bring the row back.
    const active = st.held.get(machineId);
    if (active?.holder === holder && holds().get(machineId)?.kept) setHold(machineId, active);
    // Nor does a hold that said it for the list (ec2Release) bring it back.
    const left = leftHold(machineId);
    if (left?.kept && left.holder === holder) dropHold(machineId);
    return false;
  }
  // On disk before the holder lets the instance go: a restart keeps it kept.
  // A fetch that failed again keeps its count and its next time.
  if (already?.instanceId !== instanceId) kept.set(holder, { machineId, instanceId, nextAt: Date.now() + KEPT_FETCH_PAUSES_MS[0] });
  saveKeptWork();
  // Not on disk there: its hold says it now — a release by a server that never claimed it (the claim died with another one) writes none.
  if (held?.holder === holder && (st.keptUnsaved || st.keptUnreadable)) setHold(machineId, { holder, instanceId });
  console.warn(`[coding-machines] ${instanceId} is kept: work not brought back`);
  return true;
}

/**
 * Terminate every instance of a machine that is being removed. Its AWS keys
 * leave with it, so this is the last chance; refused (and the removal with it)
 * when AWS could not be asked, or while a hold a dead server left stands (`busy`).
 * `discardKept`: the kept work the owner discarded (ec2KeptDigest). A close that
 * runs during the removal can mark other work kept: `kept_work`, asked right
 * before each terminate.
 */
export function ec2Forget(machine: Ec2Machine, discardKept: string | null = null): Promise<{ ok: true } | Ec2Refusal> {
  return onMachine(machine.id, async () => {
    const keptSince = (): Ec2Reason | null => (ec2KeepsWork(machine.id) && discardKept !== ec2KeptDigest(machine.id) ? "kept_work" : null);
    const left = ec2LeftHeld(machine.id);
    disarmIdleStop(machine.id);
    st.held.delete(machine.id);
    const opened = await openSession(machine);
    if (!opened.ok) return opened;
    const s = opened.session;
    try {
      const now = Date.now();
      // Work not brought back may be only on the instance a dead server left held: asked after a sweep, which forgets a hold whose instance has ended.
      if (left) {
        await reconcile(s, machine, now, null);
        if (ec2LeftHeld(machine.id)) return refuse("busy");
      }
      if (keptSince()) return refuse("kept_work");
      const ended: string[] = [];
      let unconfirmed = 0;
      const instances = await describeOurs(s);
      for (const instance of instances) {
        if (tagOf(instance, EC2_MACHINE_TAG) !== machine.id) continue;
        if (isGone(instance) || (await mutate(s, "terminate", instance.InstanceId!, machine.id, async () => keptSince()))) ended.push(instance.InstanceId!);
        else unconfirmed++;
      }
      // Counted by the ledger and not in the list (a new instance AWS does not list yet): ended by name, or not confirmed.
      // A ledger that cannot be read could hide one: the removal is refused, keys kept.
      const entries = await readLedgerOrNull();
      if (!entries) return refuse("ledger_unwritable");
      const listed = new Set(instances.map((i) => i.InstanceId));
      for (const [id, owner] of liveLedgerInstances(entries)) {
        if (owner !== machine.id || listed.has(id)) continue;
        if ((await mutate(s, "terminate", id, machine.id, async () => keptSince())) || (await endedByName(s, id, entries, now))) ended.push(id);
        else unconfirmed++;
      }
      // Counted ended now, or the removal is refused: once the machine is gone, nothing would close its rows.
      try {
        await ledgerTerminated(ended, Date.now());
      } catch {
        return refuse("ledger_unwritable");
      }
      // An instance not confirmed ended (or a list cut short) keeps the keys:
      // without them nothing could end it. The removal is refused; try again.
      if (unconfirmed > 0 || !instances.complete) return refuse("aws_failed");
      return { ok: true as const };
    } catch (err) {
      return refuse(classify(err).reason);
    } finally {
      s.close();
    }
  });
}

// ── the test ───────────────────────────────────────────────────────────────

function ec2Failure(reason: string): MachineTestFailure {
  switch (reason) {
    case "no_key":
      return "no_key";
    case "aws_auth":
      return "auth";
    case "aws_unreachable":
      return "unreachable";
    default:
      return "failed";
  }
}

function ec2TestResult(ok: boolean, reachable: boolean, failure: MachineTestFailure | null): MachineTest {
  return { at: Date.now(), ok, reachable, diskFreeMb: null, git: null, node: null, claude: null, installedClaude: false, failure: ok ? null : failure ?? "failed" };
}

/** A stored EC2 test in one sentence. */
export function ec2TestMessage(machine: Ec2Machine, test: MachineTest): string {
  switch (test.failure) {
    case null:
      return `"${machine.name}" is ready: its AWS keys work and its launch settings pass a dry run in ${machine.region}. Nothing was started.`;
    case "no_key":
      return `No AWS keys are stored for "${machine.name}"; remove it and add it again.`;
    case "auth":
      return `AWS refused the keys of "${machine.name}", or they may not describe and run instances in ${machine.region}.`;
    case "unreachable":
    case "timeout":
      return `AWS did not answer in ${machine.region}.`;
    default:
      return `The launch settings of "${machine.name}" did not pass AWS's dry run in ${machine.region}: check the AMI or launch template, subnet, security group and instance types.`;
  }
}

/**
 * Check an EC2 machine without starting anything: its keys work (a DryRun
 * DescribeInstances with the box's tag), every instance type has a price, and
 * the launch settings resolve (a DryRun RunInstances per priced type).
 */
export async function ec2Test(machine: Ec2Machine): Promise<{ ok: true; test: MachineTest; message: string } | Ec2Refusal> {
  const opened = await openSession(machine);
  if (!opened.ok) {
    const test = ec2TestResult(false, false, ec2Failure(opened.reason));
    return { ok: true, test, message: ec2TestMessage(machine, test) };
  }
  const s = opened.session;
  try {
    await dryRun(s, new s.sdk.DescribeInstancesCommand({ Filters: [{ Name: `tag:${EC2_BOX_TAG}`, Values: [s.boxId] }], DryRun: true }));
    const prices = await cloudPrices();
    const unpriced = machine.instanceTypes.filter((t) => typeof prices.instanceHourEur[t] !== "number");
    const priced = machine.instanceTypes.filter((t) => !unpriced.includes(t));
    const { rootDevice, templateVersion, failed: noImage, unsupported } = await launchImage(s, machine);
    const passed: string[] = [];
    const refused: string[] = [];
    let failure: Ec2Failure | null = null;
    // An image AWS could not describe, or a launch whose disks the box could not count, refuses every launch (launch()): the test fails too.
    for (const type of noImage || unsupported ? [] : priced) {
      try {
        await dryRun(s, new s.sdk.RunInstancesCommand(launchInput(machine, type, s.boxId, new Date().toISOString(), rootDevice, { dryRun: true, templateVersion })));
        passed.push(type);
      } catch (err) {
        failure = classify(err);
        refused.push(type);
        if (failure.reason === "aws_auth" || failure.reason === "aws_unreachable") break;
      }
    }
    const ok = passed.length > 0;
    const test = ec2TestResult(ok, true, ok ? null : failure ? ec2Failure(failure.reason) : "failed");
    const notes = [
      noImage ? "AWS did not describe its image, so no instance would be launched." : "",
      unsupported ? `${UNSUPPORTED_NOTES[unsupported].charAt(0).toUpperCase()}${UNSUPPORTED_NOTES[unsupported].slice(1)}.` : "",
      unpriced.length ? `No price for ${unpriced.join(", ")} in the cloud budget's table, so ${unpriced.length === 1 ? "it is" : "they are"} never started.` : "",
      refused.length && ok ? `AWS's dry run refused ${refused.join(", ")}.` : "",
      !priced.length ? `Give a price for at least one of its instance types (the Coding Agent app → Settings → Remote machines).` : "",
    ].filter(Boolean);
    return { ok: true, test, message: [ec2TestMessage(machine, test), ...notes].join(" ") };
  } catch (err) {
    const test = ec2TestResult(false, classify(err).reason !== "aws_unreachable", ec2Failure(classify(err).reason));
    return { ok: true, test, message: ec2TestMessage(machine, test) };
  } finally {
    s.close();
  }
}
