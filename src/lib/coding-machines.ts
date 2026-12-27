/**
 * Coding Agent "Machines" (TASK-3655): the store, the secrets and every
 * connection to a machine a coding run may be placed on.
 *
 * THE STORE is DATA_DIR/coding-machines.json — the public half of each machine
 * (src/lib/coding-machines-shape.ts), written 0600 through a temp file and a
 * rename, one change after another. It is denied to every run by name
 * (DATA_SECRET_FILES in src/lib/coding-agent.ts, HARD_SEGMENTS in
 * src/lib/coding-permission-rules.ts).
 *
 * THE SECRETS — an SSH private key, an AWS key pair — are rows of the box's
 * coding secret store under the device scope `@coding-machines`, sealed like
 * the owner's own secrets and outside every owner surface. They never reach
 * the store file, a log, an error, a route's answer or a tool's result. For
 * one connection a key exists as a 0600 file in a private 0700 temp folder,
 * removed by `cleanup()` whether the connection worked or not.
 *
 * THE HOST KEY is read (`probeSshHost`) and shown to the owner as a
 * fingerprint BEFORE anything is saved; `addSshMachine` saves only a key the
 * host still presents and whose fingerprint is the one shown. From then on
 * every connection runs with StrictHostKeyChecking=yes against a known_hosts
 * file holding that key alone: a changed key fails, clearly, and nothing is
 * overwritten.
 *
 * `sshCommand` is the ONE way anything reaches a machine. One holder per
 * machine (`acquireMachine` / `releaseMachine`), in a process-wide map.
 */
import crypto from "crypto";
import { spawn, type ChildProcess } from "child_process";
import fs from "fs/promises";
import { rmSync } from "fs";
import os from "os";
import path, { untraced } from "@/lib/runtime-path";
import { DATA_DIR } from "@/lib/config-store";
import { processStore } from "@/lib/process-store";
import { deleteDeviceSecret, listDeviceSecretNames, readDeviceSecret, setDeviceSecret } from "@/lib/project-secrets";
import { SecretStoreError } from "@/lib/project-secrets-shape";
import { ec2Acquire, ec2Forget, ec2ForgetKept, ec2KeepsWork, ec2KeptDigest, ec2LeftHeld, ec2Release, ec2Test, ec2TestMessage, runOnMachine } from "@/lib/coding-machines-ec2";
import {
  AWS_ACCESS_KEY_ID_RE,
  AWS_SECRET_ACCESS_KEY_RE,
  checkEc2Fields,
  checkSshFields,
  cleanVersionText,
  HOST_KEY_TYPES,
  isFingerprint,
  isMachineHost,
  isMachinePort,
  isMachineUser,
  knownHostsPattern,
  machineHealthy,
  machineIdFrom,
  MACHINE_ID_ALPHABET,
  MACHINE_NAME_RE,
  MACHINE_TEST_FAILURES,
  MACHINES_FILE_NAME,
  MAX_MACHINES,
  MIN_FREE_DISK_MB,
  normalizeMachine,
  parseHostKeyLines,
  sshTargetOf,
  type Ec2Machine,
  type HostKeyLine,
  type Machine,
  type MachineTest,
  type MachineTestFailure,
  type MachineView,
  type SshMachine,
  type SshTarget,
} from "@/lib/coding-machines-shape";

const MACHINES_PATH = path.join(DATA_DIR, MACHINES_FILE_NAME);

/** The device scope the machines' credentials are filed under (DEVICE_SECRET_SCOPES). */
export const MACHINE_SECRET_SCOPE = "@coding-machines";

const KEYSCAN_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 60_000;
const INSTALL_TIMEOUT_MS = 10 * 60_000;
/** The secret store keeps values up to MAX_SECRET_VALUE_CHARS (8,192); an RSA-4096 key is about 3,400. */
const MAX_PRIVATE_KEY_CHARS = 8_000;
const MAX_HOLDER_CHARS = 200;

// ── errors ─────────────────────────────────────────────────────────────────

export type MachineErrorKind =
  | "invalid"
  | "not_found"
  | "name_taken"
  | "full"
  | "busy"
  | "kept_work"
  | "unreachable"
  | "host_key_mismatch"
  | "no_key"
  | "ssh_missing"
  | "store_unreadable"
  | "store_unwritable"
  | "secret_store";

const STATUS: Record<MachineErrorKind, number> = {
  invalid: 400,
  not_found: 404,
  name_taken: 409,
  full: 409,
  busy: 409,
  kept_work: 409,
  unreachable: 502,
  host_key_mismatch: 409,
  no_key: 409,
  ssh_missing: 500,
  store_unreadable: 500,
  store_unwritable: 500,
  secret_store: 500,
};

/** A refusal with a sentence the owner can act on. Never carries a secret or what a remote program printed. */
export class MachineError extends Error {
  readonly kind: MachineErrorKind;
  readonly field: string | null;
  /** Of a `kept_work`: names the kept work it was refused for (ec2KeptDigest), for the confirm that discards it. */
  readonly kept: string | null;
  constructor(kind: MachineErrorKind, message: string, field: string | null = null, kept: string | null = null) {
    super(message);
    this.name = "MachineError";
    this.kind = kind;
    this.field = field;
    this.kept = kept;
  }
  get status(): number {
    return STATUS[this.kind];
  }
}

const invalid = (field: string, message: string) => new MachineError("invalid", message, field);

/** A secret store refusal, said without its detail (a path, a code): the store's own words stay in the server's log. */
function secretStoreFailure(err: unknown): MachineError {
  if (err instanceof MachineError) return err;
  if (err instanceof SecretStoreError && err.code === "full") {
    return new MachineError("full", "This ClawBox's store for machine keys is full; remove a machine first.");
  }
  return new MachineError("secret_store", "This ClawBox could not use its secret store for the machine's key.");
}

// ── secrets ────────────────────────────────────────────────────────────────

function idBody(id: string): string {
  const clean = machineIdFrom(id);
  if (!clean) throw invalid("id", "That is not a machine id.");
  // Rebuilt again from the alphabet: this is what names a secret.
  return [...clean.slice(2)].map((ch) => MACHINE_ID_ALPHABET[MACHINE_ID_ALPHABET.indexOf(ch)]).join("").toUpperCase();
}

/** The secret row holding a machine's SSH private key (an EC2 instance's too, once one is running). */
export function sshKeySecretName(machineId: string): string {
  return `MACHINE_${idBody(machineId)}_SSH_KEY`;
}

/** The secret rows holding an EC2 machine's AWS keys. */
export function awsKeySecretNames(machineId: string): { accessKeyId: string; secretAccessKey: string } {
  const body = idBody(machineId);
  return { accessKeyId: `MACHINE_${body}_AWS_ACCESS_KEY_ID`, secretAccessKey: `MACHINE_${body}_AWS_SECRET_ACCESS_KEY` };
}

function secretNamesOf(machine: Machine): string[] {
  const aws = awsKeySecretNames(machine.id);
  // An EC2 machine's instance key is filed under the SSH name too.
  return machine.kind === "ssh" ? [sshKeySecretName(machine.id)] : [aws.accessKeyId, aws.secretAccessKey, sshKeySecretName(machine.id)];
}

function hasKeyIn(machine: Machine, names: ReadonlySet<string> | null): boolean {
  if (!names) return false;
  if (machine.kind === "ssh") return names.has(sshKeySecretName(machine.id));
  const aws = awsKeySecretNames(machine.id);
  return names.has(aws.accessKeyId) && names.has(aws.secretAccessKey);
}

async function storedSecretNames(): Promise<Set<string> | null> {
  try {
    return new Set(await listDeviceSecretNames(MACHINE_SECRET_SCOPE));
  } catch {
    return null;
  }
}

// ── the store ──────────────────────────────────────────────────────────────

/**
 * One claim on a machine: who holds it, and — for an EC2 machine — the record
 * it was acquired with, so its release reaches the driver whatever the file
 * says then. A new object per acquire: a release clears only the claim it
 * checked, never a later one by the same holder.
 */
interface Claim {
  holder: string;
  ec2: Ec2Machine | null;
  /** An acquire answered ok on it: a failed acquire of the same holder leaves it standing. */
  held?: boolean;
}

interface MachinesState {
  /** machine id → its claim. */
  holders: Map<string, Claim>;
  /** Machines being removed: never handed out meanwhile. */
  removing: Set<string>;
  chain: Promise<unknown>;
}

const state = processStore<MachinesState>(`coding-machines:${MACHINES_PATH}`, () => ({
  holders: new Map(),
  removing: new Set(),
  chain: Promise.resolve(),
}));

/** Every change runs after the previous one settled (the secret store's reason: two windows, one file). */
function serialised<T>(work: () => Promise<T>): Promise<T> {
  const next = state.chain.then(work, work);
  state.chain = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * The machines, each row checked. A file that cannot be read or parsed is an
 * ERROR, not an empty list: read as empty, the next save would write it back
 * empty and lose every machine while their keys stay in the secret store.
 * `forWrite`: a row that fails its check (or repeats another's id or name)
 * refuses the read too — written back, that row would be lost and its keys
 * left behind in the secret store.
 */
async function readMachines(forWrite = false): Promise<Machine[]> {
  let raw: string;
  try {
    raw = await fs.readFile(MACHINES_PATH, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw new MachineError("store_unreadable", "This ClawBox could not read its list of machines.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new MachineError("store_unreadable", "This ClawBox's list of machines is not readable.");
  }
  const rows = parsed && typeof parsed === "object" ? (parsed as { machines?: unknown }).machines : null;
  if (!Array.isArray(rows)) throw new MachineError("store_unreadable", "This ClawBox's list of machines is not the list it should be.");
  const out: Machine[] = [];
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const row of rows) {
    const machine = normalizeMachine(row);
    if (!machine || ids.has(machine.id) || names.has(machine.name)) {
      if (forWrite) throw new MachineError("store_unreadable", "This ClawBox's list of machines has a row it cannot read; nothing was changed, so that row is not lost.");
      continue;
    }
    ids.add(machine.id);
    names.add(machine.name);
    out.push(machine);
  }
  return out;
}

async function writeMachines(machines: Machine[]): Promise<void> {
  const tmp = untraced(`${MACHINES_PATH}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify({ version: 1, machines }, null, 2)}\n`, { mode: 0o600 });
    await fs.chmod(tmp, 0o600);
    // The rename is the last step that can fail: once it is done, the row is saved.
    await fs.rename(tmp, MACHINES_PATH);
  } catch {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new MachineError("store_unwritable", "This ClawBox could not save its list of machines.");
  }
}

function viewOf(machine: Machine, names: ReadonlySet<string> | null): MachineView {
  return { ...machine, hasKey: hasKeyIn(machine, names), busy: state.holders.has(machine.id), healthy: machineHealthy(machine) };
}

/** The machines, as stored. Never a secret: a machine holds none. */
export async function listMachines(): Promise<Machine[]> {
  return readMachines();
}

/** The machines as every surface shows them. */
export async function machineViews(): Promise<MachineView[]> {
  const [machines, names] = await Promise.all([readMachines(), storedSecretNames()]);
  return machines.map((machine) => viewOf(machine, names));
}

/** One machine by its id or its name; null when there is none. */
export async function getMachine(idOrName: unknown): Promise<Machine | null> {
  const id = machineIdFrom(idOrName);
  const name = typeof idOrName === "string" && MACHINE_NAME_RE.test(idOrName) ? idOrName : null;
  if (!id && !name) return null;
  const machines = await readMachines();
  return machines.find((m) => (id !== null && m.id === id) || (name !== null && m.name === name)) ?? null;
}

/** One machine's view; null when there is none. */
export async function machineView(idOrName: unknown): Promise<MachineView | null> {
  const machine = await getMachine(idOrName);
  return machine ? viewOf(machine, await storedSecretNames()) : null;
}

function newMachineId(taken: ReadonlySet<string>): string {
  for (;;) {
    let id = "m-";
    for (let i = 0; i < 8; i++) id += MACHINE_ID_ALPHABET[crypto.randomInt(MACHINE_ID_ALPHABET.length)];
    if (!taken.has(id)) return id;
  }
}

async function assertRoomFor(name: string): Promise<void> {
  const machines = await readMachines();
  if (machines.some((m) => m.name === name)) throw new MachineError("name_taken", `There is already a machine called "${name}".`, "name");
  if (machines.length >= MAX_MACHINES) throw new MachineError("full", `This ClawBox keeps at most ${MAX_MACHINES} machines.`);
}

/** The secrets first, then the row; a row that cannot be written takes its secrets back out. */
async function saveNewMachine(build: (id: string) => Machine, secrets: (id: string) => [string, string][]): Promise<Machine> {
  return serialised(async () => {
    const machines = await readMachines(true);
    const machine = build(newMachineId(new Set(machines.map((m) => m.id))));
    if (machines.some((m) => m.name === machine.name)) throw new MachineError("name_taken", `There is already a machine called "${machine.name}".`, "name");
    if (machines.length >= MAX_MACHINES) throw new MachineError("full", `This ClawBox keeps at most ${MAX_MACHINES} machines.`);
    const written: string[] = [];
    try {
      for (const [name, value] of secrets(machine.id)) {
        await setDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name, value });
        written.push(name);
      }
      await writeMachines([...machines, machine]);
    } catch (err) {
      for (const name of written) await deleteDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name }).catch(() => false);
      throw secretStoreFailure(err);
    }
    return machine;
  });
}

// ── keys ───────────────────────────────────────────────────────────────────

const PRIVATE_KEY_RE = /^-----BEGIN ((?:OPENSSH |RSA |EC )?)PRIVATE KEY-----\n([A-Za-z0-9+/=\n]+)\n-----END \1PRIVATE KEY-----$/;
const OPENSSH_MAGIC = Buffer.from("openssh-key-v1\0", "latin1");

/** An unencrypted private key in a form OpenSSH reads, with Unix line ends; refused otherwise. */
function checkPrivateKey(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/\r\n?/g, "\n").trim() : "";
  if (!text || text.length > MAX_PRIVATE_KEY_CHARS) {
    throw invalid("privateKey", "The private key is the text of an OpenSSH or PEM key file.");
  }
  const m = PRIVATE_KEY_RE.exec(text);
  if (!m) {
    if (/ENCRYPTED/.test(text)) throw invalid("privateKey", "That key has a passphrase. A coding run connects unattended: give a key without one.");
    throw invalid("privateKey", "The private key is the text of an OpenSSH or PEM key file (-----BEGIN … PRIVATE KEY-----).");
  }
  if (m[1] === "OPENSSH ") {
    const body = Buffer.from(m[2].replace(/\n/g, ""), "base64");
    const at = OPENSSH_MAGIC.length;
    const cipherLength = body.length >= at + 4 && body.subarray(0, at).equals(OPENSSH_MAGIC) ? body.readUInt32BE(at) : -1;
    if (cipherLength < 0 || cipherLength > 64 || body.length < at + 4 + cipherLength) {
      throw invalid("privateKey", "That OpenSSH key is not readable.");
    }
    if (body.subarray(at + 4, at + 4 + cipherLength).toString("latin1") !== "none") {
      throw invalid("privateKey", "That key has a passphrase. A coding run connects unattended: give a key without one.");
    }
  } else {
    // A PEM key is parsed whole: a block whose body is not a key would be saved and then refused by ssh.
    try {
      crypto.createPrivateKey({ key: text, format: "pem" });
    } catch {
      throw invalid("privateKey", "That PEM key is not readable.");
    }
  }
  return `${text}\n`;
}

/** The type a key blob names inside itself (`string type` at its head); null when it is not a key blob. */
function blobType(base64: string): string | null {
  const blob = Buffer.from(base64, "base64");
  if (blob.length < 4) return null;
  const length = blob.readUInt32BE(0);
  if (length < 1 || length > 64 || blob.length < 4 + length) return null;
  return blob.subarray(4, 4 + length).toString("latin1");
}

/** OpenSSH's fingerprint of a host key: SHA256 of the blob, base64 without padding. */
export function hostKeyFingerprint(base64: string): string {
  const digest = crypto.createHash("sha256").update(Buffer.from(base64, "base64")).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

function validKey(line: HostKeyLine): boolean {
  return blobType(line.key) === line.type;
}

// ── processes ──────────────────────────────────────────────────────────────

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnFailed: boolean;
}

const MAX_OUTPUT_CHARS = 64 * 1024;

/** What ssh and ssh-keyscan get: no agent socket, nothing of the box's own environment. */
function sshEnv(): NodeJS.ProcessEnv {
  const keep: Record<string, string> = { LC_ALL: "C" };
  for (const name of ["PATH", "HOME", "USER", "LOGNAME"]) {
    const value = process.env[name];
    if (value !== undefined) keep[name] = value;
  }
  return keep as unknown as NodeJS.ProcessEnv;
}

function killGroup(child: ChildProcess | undefined): void {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

/** spawn with a deadline; its own process group, so the deadline stops everything it started. */
function runProcess(bin: string, argv: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let child: ChildProcess | undefined;
    const finish = (code: number | null, spawnFailed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut, spawnFailed });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child);
      finish(null);
    }, timeoutMs);
    try {
      child = spawn(bin, argv, { stdio: ["ignore", "pipe", "pipe"], env, detached: process.platform !== "win32" });
    } catch {
      finish(null, true);
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (err: NodeJS.ErrnoException) => finish(null, err?.code === "ENOENT"));
    child.on("close", (code: number | null) => finish(code));
  });
}

// ── ssh ────────────────────────────────────────────────────────────────────

/**
 * The options of every connection to a machine. The cluster view's
 * (SSH_OPTIONS in src/lib/cluster-view.ts) with what a remote run needs: a
 * longer connect and keep-alive, no config file and no agent at all, and the
 * pinned known_hosts file the caller adds.
 */
const MACHINE_SSH_OPTIONS = [
  "-F", "/dev/null",
  "-T",
  "-o", "BatchMode=yes",
  "-o", "ConnectionAttempts=1",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "GlobalKnownHostsFile=/dev/null",
  "-o", "CheckHostIP=no",
  "-o", "UpdateHostKeys=no",
  "-o", "IdentitiesOnly=yes",
  "-o", "IdentityAgent=none",
  "-o", "PasswordAuthentication=no",
  "-o", "KbdInteractiveAuthentication=no",
  "-o", "ForwardAgent=no",
  "-o", "ForwardX11=no",
  "-o", "ControlMaster=no",
  "-o", "ControlPath=none",
  "-o", "PermitLocalCommand=no",
  "-o", "LogLevel=ERROR",
];

export interface SshCommandOptions {
  /** Seconds to wait for the connection (default 10). */
  connectTimeoutSeconds?: number;
  /** Seconds between keep-alives; four unanswered ones end the connection (default 15). */
  keepAliveSeconds?: number;
}

export interface SshCommand {
  bin: string;
  argv: string[];
  env: NodeJS.ProcessEnv;
  /** Removes the private temp folder (key and known_hosts). Call it once the process has exited, success or not; safe to call twice. */
  cleanup(): void;
}

/** One argv word for a POSIX shell: as is when it is plainly safe, single-quoted otherwise. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_\/.,:=@%+-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

/** A private temp folder's parent whose path ssh reads back as one word (no space, quote or %-token). */
function tempBase(): string {
  const base = os.tmpdir();
  return /^\/[A-Za-z0-9._\/-]*$/.test(base) ? base : "/tmp";
}

function checkTarget(target: SshTarget): { id: string; keys: HostKeyLine[] } {
  const id = machineIdFrom(target?.machineId);
  if (!id) throw invalid("machineId", "That is not a machine id.");
  if (!isMachineHost(target.host) || !isMachinePort(target.port) || !isMachineUser(target.user)) {
    throw invalid("target", "That machine's host, port or user is not valid.");
  }
  const keys = parseHostKeyLines(target.hostKey);
  if (!keys) throw invalid("hostKey", "That machine has no pinned host key.");
  return { id, keys };
}

/**
 * The ONE way to reach a machine: `ssh` with its argv and environment, the
 * machine's key in a private temp folder and its pinned host key as the only
 * known one. `remoteArgv` runs on the machine as argv, each word quoted.
 *
 * Asynchronous because the key is read from the secret store. The caller
 * spawns `bin` with `argv` and `env` and calls `cleanup()` once the process
 * has exited; on a refusal here nothing is left behind.
 */
export async function sshCommand(target: SshTarget, remoteArgv: readonly string[], opts: SshCommandOptions = {}): Promise<SshCommand> {
  const { id, keys } = checkTarget(target);
  if (!Array.isArray(remoteArgv) || remoteArgv.length === 0 || remoteArgv.some((w) => typeof w !== "string" || w.includes("\0"))) {
    throw invalid("remoteArgv", "A remote command is a non-empty list of words.");
  }
  const connect = Number.isInteger(opts.connectTimeoutSeconds) && opts.connectTimeoutSeconds! > 0 ? opts.connectTimeoutSeconds! : 10;
  const alive = Number.isInteger(opts.keepAliveSeconds) && opts.keepAliveSeconds! > 0 ? opts.keepAliveSeconds! : 15;

  const secret = await readDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name: sshKeySecretName(id) });
  if (!secret.found) {
    throw secret.reason === "missing"
      ? new MachineError("no_key", "No private key is stored for this machine; remove it and add it again.")
      : new MachineError("secret_store", "This ClawBox could not read the machine's key from its secret store.");
  }

  const dir = await fs.mkdtemp(path.join(tempBase(), "clawbox-machine-"));
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // nothing more this process can do about it
    }
  };
  try {
    await fs.chmod(dir, 0o700);
    const keyPath = path.join(dir, "key");
    const knownHostsPath = path.join(dir, "known_hosts");
    await fs.writeFile(keyPath, secret.value.endsWith("\n") ? secret.value : `${secret.value}\n`, { mode: 0o600, flag: "wx" });
    await fs.chmod(keyPath, 0o600);
    // Under an alias of the machine's own, so the lookup does not depend on how
    // the host is spelled (case, brackets, port): this file holds one key and
    // only that key is accepted.
    const alias = `clawbox-${id}`;
    await fs.writeFile(knownHostsPath, `${keys.map((k) => `${alias} ${k.type} ${k.key}`).join("\n")}\n`, { mode: 0o600, flag: "wx" });
    const argv = [
      ...MACHINE_SSH_OPTIONS,
      "-o", `ConnectTimeout=${connect}`,
      "-o", `ServerAliveInterval=${alive}`,
      "-o", "ServerAliveCountMax=4",
      "-o", `UserKnownHostsFile=${knownHostsPath}`,
      "-o", `HostKeyAlias=${alias}`,
      "-i", keyPath,
      "-p", String(target.port),
      "-l", target.user,
      "--",
      target.host,
      remoteArgv.map(shellQuote).join(" "),
    ];
    return { bin: "ssh", argv, env: sshEnv(), cleanup };
  } catch (err) {
    cleanup();
    if (err instanceof MachineError) throw err;
    throw new MachineError("secret_store", "This ClawBox could not prepare the connection to the machine.");
  }
}

async function runOverSsh(target: SshTarget, remoteArgv: readonly string[], timeoutMs: number): Promise<RunResult> {
  const command = await sshCommand(target, remoteArgv);
  try {
    return await runProcess(command.bin, command.argv, command.env, timeoutMs);
  } finally {
    command.cleanup();
  }
}

/**
 * One `true` over SSH with the pinned key: null when the machine answered, why
 * not otherwise. What an EC2 instance's boot is waited on with.
 */
export async function sshReachable(target: SshTarget, timeoutMs = 20_000): Promise<MachineTestFailure | null> {
  try {
    const result = await runOverSsh(target, ["true"], timeoutMs);
    return result.code === 0 && !result.timedOut ? null : sshFailure(result);
  } catch (err) {
    return err instanceof MachineError && err.kind === "no_key" ? "no_key" : "failed";
  }
}

/** Why ssh failed, from what it said — a word, never the text. */
function sshFailure(result: RunResult): MachineTestFailure {
  if (result.timedOut) return "timeout";
  const said = result.stderr.toLowerCase();
  if (
    said.includes("host key verification failed")
    || said.includes("remote host identification has changed")
    || said.includes("host key is known for")
  ) {
    return "host_key_changed";
  }
  if (said.includes("permission denied")) return "auth";
  if (said.includes("timed out")) return "timeout";
  if (
    result.code === 255
    || said.includes("could not resolve")
    || said.includes("refused")
    || said.includes("no route")
    || said.includes("unreachable")
    || said.includes("connection closed")
    || said.includes("connection reset")
  ) {
    return "unreachable";
  }
  return "failed";
}

// ── host keys ──────────────────────────────────────────────────────────────

export interface HostKeyProbe {
  host: string;
  port: number;
  keyType: string;
  /** The known_hosts line to pin. */
  hostKey: string;
  fingerprint: string;
}

function checkHostAndPort(input: { host?: unknown; port?: unknown }): { host: string; port: number } {
  if (!isMachineHost(input.host)) throw invalid("host", "The host is a host name or an IP address.");
  const port = input.port === undefined || input.port === null ? 22 : input.port;
  if (!isMachinePort(port)) throw invalid("port", "The SSH port is a number from 1 to 65535.");
  return { host: input.host, port };
}

/** Every pinnable key the host presents, best first. */
async function scanHostKeys(host: string, port: number): Promise<HostKeyProbe[]> {
  const result = await runProcess(
    "ssh-keyscan",
    ["-T", "5", "-p", String(port), "-t", "ed25519,ecdsa,rsa", "--", host],
    sshEnv(),
    KEYSCAN_TIMEOUT_MS,
  );
  if (result.spawnFailed) throw new MachineError("ssh_missing", "This ClawBox has no ssh-keyscan to read the host's key.");
  const seen = new Set<string>();
  const found: HostKeyProbe[] = [];
  for (const line of result.stdout.split("\n")) {
    if (!line.trim() || line.startsWith("#")) continue;
    const parsed = parseHostKeyLines(line)?.[0];
    if (!parsed || !validKey(parsed) || seen.has(parsed.key)) continue;
    seen.add(parsed.key);
    found.push({
      host,
      port,
      keyType: parsed.type,
      hostKey: `${knownHostsPattern(host, port)} ${parsed.type} ${parsed.key}`,
      fingerprint: hostKeyFingerprint(parsed.key),
    });
  }
  const rank = (type: string) => (HOST_KEY_TYPES as readonly string[]).indexOf(type);
  return found.sort((a, b) => rank(a.keyType) - rank(b.keyType));
}

/**
 * Read a host's SSH key, to show the owner its fingerprint. Saves NOTHING: the
 * owner compares the fingerprint with their machine's own, and only then is
 * `addSshMachine` called with it.
 */
export async function probeSshHost(input: { host: unknown; port?: unknown }): Promise<HostKeyProbe> {
  const { host, port } = checkHostAndPort(input);
  const keys = await scanHostKeys(host, port);
  if (keys.length === 0) throw new MachineError("unreachable", `No SSH server answered at ${host}:${port}.`);
  return keys[0];
}

/** The fingerprint the owner was shown: given as the fingerprint itself or as the known_hosts line it came from. */
function shownFingerprint(raw: unknown): string {
  if (isFingerprint(raw)) return raw;
  const lines = parseHostKeyLines(raw);
  if (lines && lines.length === 1 && validKey(lines[0])) return hostKeyFingerprint(lines[0].key);
  throw invalid("hostKey", "Read the host's key first and pass back the key or fingerprint that was shown.");
}

// ── add / remove ───────────────────────────────────────────────────────────

/**
 * Save an SSH machine: its key in the secret store, its row in the store —
 * pinned to the host key the owner was shown, and only if the host still
 * presents that key.
 */
export async function addSshMachine(input: {
  name: unknown;
  host: unknown;
  port?: unknown;
  user: unknown;
  privateKey: unknown;
  hostKey: unknown;
}): Promise<MachineView> {
  const fields = checkSshFields(input as Record<string, unknown>);
  if (!fields.ok) throw invalid(fields.field, fields.error);
  const privateKey = checkPrivateKey(input.privateKey);
  const shown = shownFingerprint(input.hostKey);
  await assertRoomFor(fields.value.name);
  const { host, port } = fields.value;
  const presented = await scanHostKeys(host, port);
  if (presented.length === 0) throw new MachineError("unreachable", `No SSH server answered at ${host}:${port}; nothing was saved.`);
  const pinned = presented.find((k) => k.fingerprint === shown);
  if (!pinned) {
    throw new MachineError(
      "host_key_mismatch",
      `${host}:${port} no longer presents the key that was shown (${shown}). Nothing was saved: read its key again and compare the new fingerprint with the machine's own.`,
      "hostKey",
    );
  }
  const machine = await saveNewMachine(
    (id): SshMachine => ({
      id,
      name: fields.value.name,
      kind: "ssh",
      user: fields.value.user,
      host,
      port,
      hostKey: pinned.hostKey,
      fingerprint: pinned.fingerprint,
      createdAt: Date.now(),
    }),
    (id) => [[sshKeySecretName(id), privateKey]],
  );
  return viewOf(machine, new Set(secretNamesOf(machine)));
}

/** Save an EC2 machine: the AWS keys in the secret store, the rest in the store. */
export async function addEc2Machine(input: Record<string, unknown> & { accessKeyId: unknown; secretAccessKey: unknown }): Promise<MachineView> {
  const fields = checkEc2Fields(input);
  if (!fields.ok) throw invalid(fields.field, fields.error);
  if (typeof input.accessKeyId !== "string" || !AWS_ACCESS_KEY_ID_RE.test(input.accessKeyId)) {
    throw invalid("accessKeyId", "The AWS access key id is 20 characters starting with AKIA: a long-term key (a temporary ASIA… key needs a session token a machine does not keep).");
  }
  if (typeof input.secretAccessKey !== "string" || !AWS_SECRET_ACCESS_KEY_RE.test(input.secretAccessKey)) {
    throw invalid("secretAccessKey", "The AWS secret access key is 40 characters.");
  }
  const accessKeyId = input.accessKeyId;
  const secretAccessKey = input.secretAccessKey;
  await assertRoomFor(fields.value.name);
  const machine = await saveNewMachine(
    (id): Ec2Machine => ({ id, kind: "ec2", createdAt: Date.now(), ...fields.value }),
    (id) => {
      const names = awsKeySecretNames(id);
      return [[names.accessKeyId, accessKeyId], [names.secretAccessKey, secretAccessKey]];
    },
  );
  return viewOf(machine, new Set(secretNamesOf(machine)));
}

/**
 * Forget a machine and its secrets. Refused while a run holds it or is placed on it. `warning`:
 * an EC2 machine removed with keys AWS refused (or none), whose instances
 * nothing could end — the owner ends them in the AWS console, and the cloud
 * budget goes on counting them meanwhile (sweepEc2Machines). An EC2 machine
 * whose instance keeps work that was not brought back (or may, by a hold a dead server
 * left, once its keys no longer work) is refused `kept_work`
 * unless `discardKept` is that refusal's `kept`: ending it is a decision of its own, the owner's
 * (the route's), and for the work the owner was told of — work kept since is refused again.
 */
export async function removeMachine(idOrName: unknown, opts: { discardKept?: string | null } = {}): Promise<Machine & { warning?: string }> {
  const machine = await getMachine(idOrName);
  if (!machine) throw new MachineError("not_found", "There is no such machine.");
  return serialised(async () => {
    const inUse = () => new MachineError("busy", `"${machine.name}" is in use by a run; remove it once that run is over.`);
    if (state.holders.has(machine.id) || state.removing.has(machine.id)) throw inUse();
    // Before the first await: an acquire during the look below is refused, never claimed under the removal.
    state.removing.add(machine.id);
    try {
      // A restart forgets the holders, not the run (it is reattached): a live or paused run placed here counts as in use too.
      if (await runOnMachine(machine.id)) throw inUse();
      const keepsWork = () =>
        new MachineError("kept_work", `${opts.discardKept ? "The work it keeps has changed since you were asked. " : ""}"${machine.name}" keeps, or may keep, work of a run that was not brought back, and it is only on its EC2 instance: removing the machine ends that instance and the work is gone. Copy it off first, or the box owner confirms the removal again in the Coding Agent app -> Settings -> Remote machines to discard it.`, null, ec2KeptDigest(machine.id));
      if (machine.kind === "ec2" && ec2KeepsWork(machine.id) && opts.discardKept !== ec2KeptDigest(machine.id)) throw keepsWork();
      // A list with a row it cannot read refuses BEFORE anything is ended or deleted.
      // Gone from it: another removal had its turn before this one.
      if (!(await readMachines(true)).some((m) => m.id === machine.id)) throw new MachineError("not_found", "There is no such machine.");
      let warning: string | undefined;
      if (machine.kind === "ec2") {
        // Its instances go before its AWS keys do: afterwards nothing could end them.
        // Keys AWS refuses (or that are gone) could not end them either: the owner is told to.
        const forgot = await ec2Forget(machine, opts.discardKept ?? null);
        // A close that ran meanwhile marked its work kept: the owner is asked about that first.
        if (!forgot.ok && forgot.reason === "kept_work") throw keepsWork();
        if (!forgot.ok && forgot.reason === "busy") {
          throw new MachineError("busy", `"${machine.name}" still holds work of a run that was not brought back; remove it once that is done, or once its instance has reached its lifetime (${machine.ttlHours} h).`);
        }
        if (!forgot.ok && forgot.reason !== "no_key" && forgot.reason !== "aws_auth") {
          throw new MachineError("unreachable", `This ClawBox could not terminate the EC2 instances of "${machine.name}" (${forgot.reason}); nothing was removed. Try again.`);
        }
        // Nothing here could ask what a dead server's holder left there: its work goes out of reach with the keys, so the owner says so first.
        if (!forgot.ok && (ec2LeftHeld(machine.id) || ec2KeepsWork(machine.id)) && opts.discardKept !== ec2KeptDigest(machine.id)) {
          throw new MachineError("kept_work", `${opts.discardKept ? "What it holds has changed since you were asked. " : ""}"${machine.name}" may hold work of a run that was not brought back, and ${forgot.reason === "aws_auth" ? "AWS refuses its keys" : "its AWS keys are gone"}, so this ClawBox cannot reach it: removing the machine forgets that work. Copy it off its EC2 instance first, or the box owner confirms the removal again in the Coding Agent app -> Settings -> Remote machines to discard it.`, null, ec2KeptDigest(machine.id));
        }
        if (!forgot.ok) {
          warning = `"${machine.name}" was removed, but ${forgot.reason === "aws_auth" ? "AWS refused its keys" : "its AWS keys were gone"}, so this ClawBox could not end its EC2 instances. Any still running or stopped keep costing money: end the instances tagged clawbox-machine=${machine.id} in the AWS console. This ClawBox cannot see them end, so its cloud budget goes on counting them.`;
        }
      }
      // The secrets first: a machine whose secrets could not be deleted stays
      // listed, so the owner can see it and try again — never a key with no row.
      for (const name of secretNamesOf(machine)) {
        try {
          await deleteDeviceSecret({ scope: MACHINE_SECRET_SCOPE, name });
        } catch (err) {
          throw secretStoreFailure(err);
        }
      }
      const machines = await readMachines(true);
      await writeMachines(machines.filter((m) => m.id !== machine.id));
      // Removed: nothing of it is kept for a later harvest (never before the removal is written).
      if (machine.kind === "ec2") ec2ForgetKept(machine.id);
      return warning ? { ...machine, warning } : machine;
    } finally {
      state.removing.delete(machine.id);
    }
  });
}

// ── the machine test ───────────────────────────────────────────────────────

/**
 * Run in a LOGIN shell on the machine, like install.sh's probe — with
 * ~/.local/bin FIRST on its PATH, as the run's own bootstrap has it
 * (coding-machines-remote.ts RUN_SCRIPT): the `claude` found is the one a run
 * would start, the native installer's once it put one there.
 */
const CLAUDE_FIRST_PATH = "PATH=\"$HOME/.local/bin:$PATH\"; export PATH";

const PROBE_SCRIPT = [
  "echo 'CBM:reach'",
  // A run's processes are told and ended through /proc (coding-machines-remote.ts STOP_RUN): no /proc, no runs there.
  "if [ -d /proc/self ]; then echo 'CBM:proc'; fi",
  CLAUDE_FIRST_PATH,
  "d=$(df -Pk \"$HOME\" 2>/dev/null | tail -n 1 | awk '{print $4}')",
  "echo \"CBM:disk ${d:-}\"",
  // Like Claude Code's below: only a version check that exits 0 counts.
  "if v=$(git --version 2>/dev/null </dev/null); then echo \"CBM:git $(printf '%s\\n' \"$v\" | head -n 1)\"; fi",
  "if v=$(node --version 2>/dev/null </dev/null); then echo \"CBM:node $(printf '%s\\n' \"$v\" | head -n 1)\"; fi",
  "c=$(command -v claude 2>/dev/null)",
  "if [ -n \"$c\" ]; then",
  // Only a version check that exits 0 counts: a claude that is there but does not start is missing.
  "  if command -v timeout >/dev/null 2>&1; then v=$(timeout 20 \"$c\" --version 2>/dev/null </dev/null); else v=$(\"$c\" --version 2>/dev/null </dev/null); fi && ok=1 || ok=",
  "  v=$(printf '%s\\n' \"$v\" | head -n 1)",
  "  if [ -n \"$ok\" ]; then echo \"CBM:claude ${v:-installed}\"; fi",
  "fi",
  "echo 'CBM:end'",
].join("\n");

/**
 * Claude Code the way install.sh's `ensure_claude_code` installs it: Anthropic's
 * native installer, as the login user, downloaded to a file and checked to be a
 * shell script (a region block answers HTML with HTTP 200) before it runs.
 * Skipped only for a `claude` whose version check passes, like the probe's: a
 * broken one is installed over (the native installer writes ~/.local/bin,
 * first on the PATH the probe and the run use). Exit 3: the installer could
 * not be fetched.
 */
const INSTALL_SCRIPT = [
  CLAUDE_FIRST_PATH,
  "t=; if command -v timeout >/dev/null 2>&1; then t=\"timeout 20\"; fi",
  "if c=$(command -v claude 2>/dev/null) && $t \"$c\" --version >/dev/null 2>&1 </dev/null; then exit 0; fi",
  "f=$(mktemp) || exit 3",
  "trap 'rm -f \"$f\"' EXIT",
  "if curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --retry 3 --retry-connrefused https://claude.ai/install.sh -o \"$f\" 2>/dev/null"
    + " && [ -s \"$f\" ] && ! head -c 512 \"$f\" | grep -qiE '<!doctype|<html|unavailable in region'; then",
  "  bash \"$f\" </dev/null >/dev/null 2>&1",
  "else",
  "  exit 3",
  "fi",
].join("\n");

interface Facts {
  diskFreeMb: number | null;
  git: string | null;
  node: string | null;
  claude: string | null;
}

type ProbeOutcome = { ok: true; facts: Facts; proc: boolean } | { ok: false; failure: MachineTestFailure };

async function readFacts(target: SshTarget): Promise<ProbeOutcome> {
  let result: RunResult;
  try {
    result = await runOverSsh(target, ["bash", "-lc", PROBE_SCRIPT], PROBE_TIMEOUT_MS);
  } catch (err) {
    if (err instanceof MachineError && err.kind === "no_key") return { ok: false, failure: "no_key" };
    throw err;
  }
  const said = new Map<string, string>();
  for (const line of result.stdout.split("\n")) {
    const m = /^CBM:([a-z]+)(?: (.*))?$/.exec(line.trim());
    if (m && !said.has(m[1])) said.set(m[1], m[2] ?? "");
  }
  if (result.timedOut || result.code !== 0 || !said.has("reach") || !said.has("end")) {
    return { ok: false, failure: said.has("reach") && !result.timedOut ? "failed" : sshFailure(result) };
  }
  const kb = Number.parseInt(said.get("disk") ?? "", 10);
  return {
    ok: true,
    proc: said.has("proc"),
    facts: {
      diskFreeMb: Number.isFinite(kb) && kb >= 0 ? Math.floor(kb / 1024) : null,
      git: said.has("git") ? cleanVersionText(said.get("git")) ?? "installed" : null,
      node: said.has("node") ? cleanVersionText(said.get("node")) ?? "installed" : null,
      claude: said.has("claude") ? cleanVersionText(said.get("claude")) ?? "installed" : null,
    },
  };
}

function failedTest(failure: MachineTestFailure): MachineTest {
  return { at: Date.now(), ok: false, reachable: false, diskFreeMb: null, git: null, node: null, claude: null, installedClaude: false, failure };
}

async function testSshMachine(machine: SshMachine): Promise<MachineTest> {
  const target = sshTargetOf(machine);
  const first = await readFacts(target);
  if (!first.ok) return failedTest(first.failure);
  // No /proc (a BSD or macOS host): a Pause could not end the run's harness there, nor the sweep its leftovers.
  if (!first.proc) return { ...failedTest("no_proc"), reachable: true };
  let facts = first.facts;
  let installedClaude = false;
  if (!facts.claude) {
    const install = await runOverSsh(target, ["bash", "-lc", INSTALL_SCRIPT], INSTALL_TIMEOUT_MS);
    // ssh's own failure (exit 255: the host key changed, the key refused, the
    // connection lost) or the time running out is that, not the installer's.
    if (install.timedOut || install.code === 255) return failedTest(sshFailure(install));
    if (install.code === 0) {
      const again = await readFacts(target);
      // The second look failed in its own right (the host key changed, the key refused): that is the answer.
      if (!again.ok) return failedTest(again.failure);
      facts = again.facts;
      installedClaude = facts.claude !== null;
    }
  }
  const failure: MachineTestFailure | null = !facts.claude
    ? (facts.git && facts.node ? "install_failed" : "missing_tools")
    : !facts.git || !facts.node
      ? "missing_tools"
      : facts.diskFreeMb === null
        ? "failed" // free disk space could not be measured: never "ready" on a guess
        : facts.diskFreeMb < MIN_FREE_DISK_MB
          ? "low_disk"
          : null;
  return { at: Date.now(), ok: failure === null, reachable: true, ...facts, installedClaude, failure };
}

function gb(mb: number): string {
  return (mb / 1024).toFixed(1);
}

/** The test's outcome in one sentence: what was found, never what a remote program printed beyond a version. */
export function machineTestMessage(machine: Machine, test: MachineTest): string {
  if (machine.kind === "ec2") return ec2TestMessage(machine, test);
  const where = `${machine.user}@${machine.host}:${machine.port}`;
  const tools = () => {
    const missing = [!test.git && "git", !test.node && "node", !test.claude && "Claude Code"].filter(Boolean);
    return missing.length ? `missing: ${missing.join(", ")}` : "git, node and Claude Code are there";
  };
  switch (test.failure) {
    case null:
      return `"${machine.name}" is ready: reachable, ${test.diskFreeMb === null ? "disk free unknown" : `${gb(test.diskFreeMb)} GB free`}, git ${test.git}, node ${test.node}, Claude Code ${test.claude}${test.installedClaude ? " (installed by this test)" : ""}.`;
    case "host_key_changed":
      return `${where} no longer presents the host key saved for "${machine.name}" (${machine.fingerprint}). Nothing was changed. If that machine was reinstalled, remove it and add it again to read its new key; otherwise do not connect to it.`;
    case "auth":
      return `${where} refused the saved private key for "${machine.name}".`;
    case "unreachable":
      return `No SSH answer from ${where}.`;
    case "timeout":
      return `${where} did not answer in time.`;
    case "no_key":
      return `No private key is stored for "${machine.name}"; remove it and add it again.`;
    case "missing_tools":
      return `"${machine.name}" is reachable but ${tools()}.`;
    case "install_failed":
      return `"${machine.name}" is reachable but Claude Code is not installed there, and its installer failed or could not be downloaded.`;
    case "low_disk":
      return `"${machine.name}" has only ${gb(test.diskFreeMb ?? 0)} GB free in its home folder; a coding run needs at least ${gb(MIN_FREE_DISK_MB)} GB.`;
    case "ec2_not_ready":
      return `EC2 machines cannot run yet on this ClawBox; "${machine.name}" is saved.`;
    case "no_proc":
      return `"${machine.name}" is reachable but has no /proc: coding runs need a Linux machine with /proc.`;
    case "failed":
      if (test.reachable && test.diskFreeMb === null) {
        return `"${machine.name}" is reachable, but the free disk space in its home folder could not be measured; a coding run needs at least ${gb(MIN_FREE_DISK_MB)} GB.`;
      }
      return `The test of "${machine.name}" did not complete.`;
    default:
      return `The test of "${machine.name}" did not complete.`;
  }
}

async function recordTest(id: string, test: MachineTest): Promise<void> {
  try {
    await serialised(async () => {
      const machines = await readMachines(true);
      const at = machines.findIndex((m) => m.id === id);
      if (at < 0) return;
      // Only the test result: the pinned host key is never rewritten by a test.
      machines[at] = { ...machines[at], lastTest: test };
      await writeMachines(machines);
    });
  } catch (err) {
    // A list with an unreadable row, or one that could not be written, is said, never a result quietly unsaved
    // (the machine would keep its old health).
    if (err instanceof MachineError && (err.kind === "store_unreadable" || err.kind === "store_unwritable")) throw err;
    console.warn("[coding-machines] a machine test result could not be saved");
  }
}

export interface MachineTestOutcome {
  test: MachineTest;
  message: string;
}

/**
 * Test a machine: reachable, disk free, git, node, Claude Code — installing
 * Claude Code over SSH when it is missing, then checking again.
 */
export async function testMachine(idOrName: unknown): Promise<MachineTestOutcome> {
  const machine = await getMachine(idOrName);
  if (!machine) throw new MachineError("not_found", "There is no such machine.");
  let test: MachineTest;
  let message: string | undefined;
  if (machine.kind === "ec2") {
    const result = await ec2Test(machine);
    if (result.ok) {
      test = result.test;
      message = result.message;
    } else {
      test = failedTest((MACHINE_TEST_FAILURES as readonly string[]).includes(result.reason) ? (result.reason as MachineTestFailure) : "failed");
    }
  } else {
    test = await testSshMachine(machine);
  }
  await recordTest(machine.id, test);
  return { test, message: message ?? machineTestMessage(machine, test) };
}

// ── holders ────────────────────────────────────────────────────────────────

export type AcquireResult = { ok: true; target: SshTarget } | { ok: false; reason: string };

/**
 * Hand a machine to one holder (a run, a task). A second holder is refused
 * `busy` until the first releases it; the same holder asking again gets it again.
 * `heldOnly`: of an EC2 machine, the instance held or kept for this holder, or nothing.
 */
export async function acquireMachine(id: string, holder: string, heldOnly = false): Promise<AcquireResult> {
  const clean = machineIdFrom(id);
  if (!clean) return { ok: false, reason: "not_found" };
  if (typeof holder !== "string" || !holder.trim() || holder.length > MAX_HOLDER_CHARS) return { ok: false, reason: "invalid_holder" };
  let machine: Machine | undefined;
  try {
    machine = (await readMachines()).find((m) => m.id === clean);
  } catch {
    return { ok: false, reason: "store_unreadable" };
  }
  if (!machine) return { ok: false, reason: "not_found" };
  if (machine.kind === "ssh") {
    const names = await storedSecretNames();
    if (!names) return { ok: false, reason: "secret_store" };
    if (!names.has(sshKeySecretName(machine.id))) return { ok: false, reason: "no_key" };
  }
  // From here to the claim nothing awaits: two callers cannot both pass.
  if (state.removing.has(machine.id)) return { ok: false, reason: "not_found" };
  const current = state.holders.get(machine.id);
  if (current !== undefined && current.holder !== holder) return { ok: false, reason: "busy" };
  // The same holder asking again keeps its claim: a release of it under way still clears it.
  const claim: Claim = current ?? { holder, ec2: machine.kind === "ec2" ? machine : null };
  state.holders.set(machine.id, claim);
  if (machine.kind === "ssh") return { ok: true, target: sshTargetOf(machine) };
  const started = await ec2Acquire(machine, holder, heldOnly);
  if (!started.ok) {
    // Its own new claim only, and only while no acquire answered ok on it: a
    // holder asking again keeps the machine it held.
    if (current === undefined && state.holders.get(machine.id) === claim && !claim.held) state.holders.delete(machine.id);
    return { ok: false, reason: started.reason };
  }
  const now = state.holders.get(machine.id);
  if (now !== claim) {
    // Its claim was cleared while the instance was readied (a release of this
    // holder's own, under way when it asked again): the driver holds it for
    // this holder now, so the claim says so again — unless another holder
    // claimed the machine meanwhile, or it is being removed: then it is given back.
    if (now === undefined && !state.removing.has(machine.id)) {
      claim.held = true;
      state.holders.set(machine.id, claim);
      return { ok: true, target: started.target };
    }
    // A newer claim of this same holder, its own acquire after this one: the
    // driver's hold is that acquire's too, and a release here would end it.
    // The claim stands from here, whatever that newer acquire answers.
    if (now?.holder === holder && !state.removing.has(machine.id)) {
      now.held = true;
      return { ok: true, target: started.target };
    }
    await ec2Release(machine, holder).catch(() => undefined);
    return { ok: false, reason: "busy" };
  }
  claim.held = true;
  return { ok: true, target: started.target };
}

/**
 * Give a machine back. Answers false when `holder` was not holding it. An EC2
 * machine's release reaches its driver with the record it was acquired with —
 * never a re-read of the machines file, whose failure would leave the instance
 * held (never idle-stopped) while the box shows the machine free.
 */
export async function releaseMachine(id: string, holder: string): Promise<boolean> {
  const clean = machineIdFrom(id);
  const claim = clean ? state.holders.get(clean) : undefined;
  if (!clean || !claim || claim.holder !== holder) return false;
  if (claim.ec2) await ec2Release(claim.ec2, holder).catch(() => undefined);
  // The claim this release checked, and no other: one the same holder made since stays.
  if (state.holders.get(clean) === claim) state.holders.delete(clean);
  return true;
}

/** No one holds the machine (it may still be untested or unhealthy). `kind`: an SSH host is never held by what the EC2 driver knows. */
export function isMachineFree(id: string, kind?: Machine["kind"]): boolean {
  const clean = machineIdFrom(id);
  return clean !== null && !state.holders.has(clean) && !state.removing.has(clean) && (kind === "ssh" || !ec2LeftHeld(clean));
}
