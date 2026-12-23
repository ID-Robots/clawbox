/**
 * Coding Agent "Machines" (TASK-3655): the SHAPE of a machine a coding run may
 * be placed on — an SSH host the owner already has, or an AWS EC2 instance the
 * box starts on demand.
 *
 * PURE: no fs, no child_process, no `@/` imports. Client components and the MCP
 * server (mcp/) import this file; the store, the secrets and every connection
 * live in src/lib/coding-machines.ts.
 *
 * NOTHING SECRET IS PART OF A MACHINE. The SSH private key and the AWS keys are
 * rows of the box's coding secret store (device scope `@coding-machines`,
 * src/lib/project-secrets-shape.ts); a `Machine` and a `MachineView` carry at
 * most `hasKey`. The host key and its fingerprint are PUBLIC — they are what the
 * owner compares against their own machine before anything is saved.
 */

/** The store, in the box's data folder: denied to every run by name. */
export const MACHINES_FILE_NAME = "coding-machines.json";

export const MACHINE_KINDS = ["ssh", "ec2"] as const;
export type MachineKind = (typeof MACHINE_KINDS)[number];

/**
 * How many machines one box keeps. A device secret scope holds 32 rows
 * (MAX_DEVICE_SECRETS) and an EC2 machine may file three: its AWS key pair and
 * the key of the instance it runs.
 */
export const MAX_MACHINES = 10;

/** `m-` and eight of the id alphabet. */
export const MACHINE_ID_RE = /^m-[a-z0-9]{8}$/;
export const MACHINE_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** What the owner calls a machine: placement names it, so it is short, lowercase and unique. */
export const MACHINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Placement words (local, auto) that a machine may never be called. */
export const RESERVED_MACHINE_NAMES: readonly string[] = ["local", "auto"];

export const DEFAULT_SSH_PORT = 22;
export const DEFAULT_EC2_USER = "ubuntu";
export const EC2_DEFAULTS = { volumeGb: 30, idleMinutes: 20, ttlHours: 8 } as const;
export const EC2_LIMITS = {
  volumeGb: [8, 2000],
  idleMinutes: [5, 1440],
  ttlHours: [1, 72],
} as const satisfies Record<string, readonly [number, number]>;
export const MAX_INSTANCE_TYPES = 8;

/** A machine test passes only with this much free space in the login user's home. */
export const MIN_FREE_DISK_MB = 2048;

/** Why a machine test did not pass — a word, never what a remote program printed. */
export const MACHINE_TEST_FAILURES = [
  "host_key_changed",
  "auth",
  "unreachable",
  "timeout",
  "no_key",
  "missing_tools",
  "low_disk",
  "install_failed",
  "ec2_not_ready",
  "no_proc",
  "failed",
] as const;
export type MachineTestFailure = (typeof MACHINE_TEST_FAILURES)[number];

/** The last test of a machine, as stored: what was found, never what was printed. */
export interface MachineTest {
  at: number;
  ok: boolean;
  reachable: boolean;
  /** Free space in the login user's home, in MiB; null when not read. */
  diskFreeMb: number | null;
  /** The first line each tool printed for its version; null when it is missing. */
  git: string | null;
  node: string | null;
  claude: string | null;
  /** This test installed Claude Code (the box's harness-repair path, over SSH). */
  installedClaude: boolean;
  failure: MachineTestFailure | null;
}

interface MachineBase {
  id: string;
  name: string;
  kind: MachineKind;
  /** The login user on the machine. */
  user: string;
  createdAt: number;
  lastTest?: MachineTest;
}

export interface SshMachine extends MachineBase {
  kind: "ssh";
  host: string;
  port: number;
  /** The pinned host key, as known_hosts lines (`<host> <type> <base64>`). */
  hostKey: string;
  /** Its OpenSSH fingerprint, `SHA256:…`, as the owner was shown it. */
  fingerprint: string;
}

export interface Ec2Machine extends MachineBase {
  kind: "ec2";
  region: string;
  instanceTypes: string[];
  ami?: string;
  launchTemplate?: string;
  subnetId?: string;
  securityGroupId?: string;
  volumeGb: number;
  idleMinutes: number;
  ttlHours: number;
}

export type Machine = SshMachine | Ec2Machine;

/** A machine as every surface shows it: never a secret, only whether there is one. */
export type MachineView = Machine & {
  hasKey: boolean;
  /** A run holds it right now (one holder per machine). */
  busy: boolean;
  /** The last test passed; null when it was never tested. */
  healthy: boolean | null;
};

/** Where one connection goes: what `sshCommand` needs besides the stored key. */
export interface SshTarget {
  machineId: string;
  name: string;
  host: string;
  port: number;
  user: string;
  hostKey: string;
}

// ── field checks ───────────────────────────────────────────────────────────

const HOST_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
const HOSTNAME_RE = new RegExp(`^(?=.{1,253}$)${HOST_LABEL}(?:\\.${HOST_LABEL})*$`);
const IPV6_RE = /^[0-9A-Fa-f:.]{2,45}$/;
const USER_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;
/** An AWS region code — at most 32 characters, as every surface shows it whole. */
const REGION_RE = /^(?=.{1,32}$)[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const INSTANCE_TYPE_RE = /^[a-z][a-z0-9-]{0,15}\.[a-z0-9]{1,15}$/;
const AMI_RE = /^ami-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
const LAUNCH_TEMPLATE_RE = /^(?:lt-(?:[0-9a-f]{8}|[0-9a-f]{17})|[A-Za-z0-9().\/_-]{3,128})$/;
const SUBNET_RE = /^subnet-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
const SECURITY_GROUP_RE = /^sg-(?:[0-9a-f]{8}|[0-9a-f]{17})$/;
/** A long-term key only: a temporary ASIA… key needs a session token a machine does not store. */
export const AWS_ACCESS_KEY_ID_RE = /^AKIA[A-Z0-9]{16}$/;
export const AWS_SECRET_ACCESS_KEY_RE = /^[A-Za-z0-9/+=]{40}$/;
/** The host key types the box pins, best first (known_hosts names an RSA key `ssh-rsa`). */
export const HOST_KEY_TYPES = [
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
] as const;
const KEY_TYPE_SET = new Set<string>(HOST_KEY_TYPES);
const HOST_KEY_LINE_RE = /^(\S{1,300}) (\S{1,40}) ([A-Za-z0-9+/]{16,4096}={0,2})$/;
export const FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/;
const MAX_HOST_KEY_LINES = 4;
/** A tool's version line as a test keeps it, at most. */
export const MAX_TEXT = 80;

export type Checked<T> = { ok: true; value: T } | { ok: false; field: string; error: string };

const bad = (field: string, error: string): { ok: false; field: string; error: string } => ({ ok: false, field, error });

/**
 * The id, REBUILT from the alphabet — the only form that may reach a path or a
 * secret's name. Null when it is not a machine id at all.
 */
export function machineIdFrom(raw: unknown): string | null {
  if (typeof raw !== "string" || !MACHINE_ID_RE.test(raw)) return null;
  let rebuilt = "m-";
  for (const ch of raw.slice(2)) {
    const at = MACHINE_ID_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    rebuilt += MACHINE_ID_ALPHABET[at];
  }
  return rebuilt;
}

/** Why `raw` cannot be a machine's name; null when it can. */
export function machineNameError(raw: unknown): string | null {
  if (typeof raw !== "string" || !MACHINE_NAME_RE.test(raw)) {
    return "A machine's name is 1–32 lowercase letters, digits and dashes, starting with a letter or digit.";
  }
  if (RESERVED_MACHINE_NAMES.includes(raw)) return `"${raw}" is a placement word; give the machine another name.`;
  // A name is looked up beside an id: one that reads as an id could name two machines.
  if (MACHINE_ID_RE.test(raw)) return `"${raw}" reads as a machine id; give the machine another name.`;
  return null;
}

/** A host name, an IPv4 address or a bare IPv6 address — never anything that reads as an option. */
export function isMachineHost(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (HOSTNAME_RE.test(raw)) return true;
  return IPV6_RE.test(raw) && isIpv6(raw);
}

/** Eight hex groups, one `::` standing for the missing ones, an IPv4 tail counting as two. */
function isIpv6(raw: string): boolean {
  const halves = raw.split("::");
  if (halves.length > 2) return false;
  const parts = halves.flatMap((half) => (half === "" ? [] : half.split(":")));
  let groups = 0;
  for (const [i, part] of parts.entries()) {
    if (/^[0-9A-Fa-f]{1,4}$/.test(part)) groups += 1;
    // An IPv4 tail only as the address's very last part: never before a closing `::`.
    // Each octet without a leading zero (`192.00.2.1` is no address).
    else if (i === parts.length - 1 && halves[halves.length - 1] !== "" && /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(part)) groups += 2;
    else return false;
  }
  return halves.length === 2 ? groups <= 7 : groups === 8;
}

export function isMachinePort(raw: unknown): raw is number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= 65_535;
}

export function isMachineUser(raw: unknown): raw is string {
  return typeof raw === "string" && USER_RE.test(raw);
}

export function isFingerprint(raw: unknown): raw is string {
  return typeof raw === "string" && FINGERPRINT_RE.test(raw);
}

export interface HostKeyLine {
  hosts: string;
  type: string;
  key: string;
}

/** known_hosts lines of a type the box pins; null when any line is not one. */
export function parseHostKeyLines(raw: unknown): HostKeyLine[] | null {
  if (typeof raw !== "string") return null;
  const lines = raw.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > MAX_HOST_KEY_LINES) return null;
  const out: HostKeyLine[] = [];
  for (const line of lines) {
    const m = HOST_KEY_LINE_RE.exec(line);
    if (!m || !KEY_TYPE_SET.has(m[2]) || m[1].startsWith("@") || m[1].startsWith("|")) return null;
    out.push({ hosts: m[1], type: m[2], key: m[3] });
  }
  return out;
}

/** The known_hosts host field for a machine, as ssh-keyscan writes it. */
export function knownHostsPattern(host: string, port: number): string {
  return port === DEFAULT_SSH_PORT ? host : `[${host}]:${port}`;
}

const intIn = (raw: unknown, [min, max]: readonly [number, number]): raw is number =>
  typeof raw === "number" && Number.isInteger(raw) && raw >= min && raw <= max;

export interface SshFields {
  name: string;
  host: string;
  port: number;
  user: string;
}

/** The public half of an SSH machine, as the owner typed it. */
export function checkSshFields(input: Record<string, unknown>): Checked<SshFields> {
  const nameError = machineNameError(input.name);
  if (nameError) return bad("name", nameError);
  if (!isMachineHost(input.host)) return bad("host", "The host is a host name or an IP address.");
  const port = input.port === undefined || input.port === null ? DEFAULT_SSH_PORT : input.port;
  if (!isMachinePort(port)) return bad("port", "The SSH port is a number from 1 to 65535.");
  if (!isMachineUser(input.user)) return bad("user", "The user is a login name on that machine (letters, digits, _ . -).");
  return { ok: true, value: { name: input.name as string, host: input.host, port, user: input.user } };
}

export interface Ec2Fields {
  name: string;
  user: string;
  region: string;
  instanceTypes: string[];
  ami?: string;
  launchTemplate?: string;
  subnetId?: string;
  securityGroupId?: string;
  volumeGb: number;
  idleMinutes: number;
  ttlHours: number;
}

function optionalId(raw: unknown, re: RegExp): string | undefined | false {
  if (raw === undefined || raw === null || raw === "") return undefined;
  return typeof raw === "string" && re.test(raw) ? raw : false;
}

/** The public half of an EC2 machine: everything but the AWS keys. */
export function checkEc2Fields(input: Record<string, unknown>): Checked<Ec2Fields> {
  const nameError = machineNameError(input.name);
  if (nameError) return bad("name", nameError);
  const user = input.user === undefined || input.user === null || input.user === "" ? DEFAULT_EC2_USER : input.user;
  if (!isMachineUser(user)) return bad("user", "The user is the image's login name (ubuntu, ec2-user, …).");
  if (typeof input.region !== "string" || !REGION_RE.test(input.region)) return bad("region", "The region is an AWS region code, such as eu-central-1.");
  const types = Array.isArray(input.instanceTypes) ? input.instanceTypes : null;
  if (!types || types.length === 0 || types.length > MAX_INSTANCE_TYPES || !types.every((t) => typeof t === "string" && INSTANCE_TYPE_RE.test(t))) {
    return bad("instanceTypes", `Name 1–${MAX_INSTANCE_TYPES} instance types, such as t3.large.`);
  }
  const ami = optionalId(input.ami, AMI_RE);
  if (ami === false) return bad("ami", "The image is an AMI id, ami-…");
  const launchTemplate = optionalId(input.launchTemplate, LAUNCH_TEMPLATE_RE);
  if (launchTemplate === false) return bad("launchTemplate", "The launch template is an id (lt-…) or its name.");
  if (!ami && !launchTemplate) return bad("ami", "Give an AMI or a launch template.");
  const subnetId = optionalId(input.subnetId, SUBNET_RE);
  if (subnetId === false) return bad("subnetId", "The subnet is an id, subnet-…");
  const securityGroupId = optionalId(input.securityGroupId, SECURITY_GROUP_RE);
  if (securityGroupId === false) return bad("securityGroupId", "The security group is an id, sg-…");
  const volumeGb = input.volumeGb ?? EC2_DEFAULTS.volumeGb;
  if (!intIn(volumeGb, EC2_LIMITS.volumeGb)) return bad("volumeGb", `The disk is ${EC2_LIMITS.volumeGb[0]}–${EC2_LIMITS.volumeGb[1]} GB.`);
  const idleMinutes = input.idleMinutes ?? EC2_DEFAULTS.idleMinutes;
  if (!intIn(idleMinutes, EC2_LIMITS.idleMinutes)) return bad("idleMinutes", `The idle stop is ${EC2_LIMITS.idleMinutes[0]}–${EC2_LIMITS.idleMinutes[1]} minutes.`);
  const ttlHours = input.ttlHours ?? EC2_DEFAULTS.ttlHours;
  if (!intIn(ttlHours, EC2_LIMITS.ttlHours)) return bad("ttlHours", `The lifetime is ${EC2_LIMITS.ttlHours[0]}–${EC2_LIMITS.ttlHours[1]} hours.`);
  return {
    ok: true,
    value: {
      name: input.name as string,
      user,
      region: input.region,
      instanceTypes: [...new Set(types as string[])],
      ...(ami ? { ami } : {}),
      ...(launchTemplate ? { launchTemplate } : {}),
      ...(subnetId ? { subnetId } : {}),
      ...(securityGroupId ? { securityGroupId } : {}),
      volumeGb,
      idleMinutes,
      ttlHours,
    },
  };
}

/** A tool's version line as stored: printable, short — it came from a remote program. */
export function cleanVersionText(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const line = raw.replace(/[^\x20-\x7e]/g, "").trim().slice(0, MAX_TEXT);
  return line || null;
}

function normalizeTest(raw: unknown): MachineTest | null {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as Record<string, unknown>;
  // A time a Date can hold: the list's readers format it.
  if (typeof t.at !== "number" || Number.isNaN(new Date(t.at).getTime()) || typeof t.ok !== "boolean" || typeof t.reachable !== "boolean") return null;
  const failure = typeof t.failure === "string" && (MACHINE_TEST_FAILURES as readonly string[]).includes(t.failure)
    ? (t.failure as MachineTestFailure)
    : null;
  return {
    at: t.at,
    ok: t.ok,
    reachable: t.reachable,
    diskFreeMb: typeof t.diskFreeMb === "number" && Number.isFinite(t.diskFreeMb) && t.diskFreeMb >= 0 ? Math.floor(t.diskFreeMb) : null,
    git: cleanVersionText(t.git),
    node: cleanVersionText(t.node),
    claude: cleanVersionText(t.claude),
    installedClaude: t.installedClaude === true,
    failure: t.ok ? null : failure ?? "failed",
  };
}

/** One stored row, checked field by field; null when any field is not what it should be. */
export function normalizeMachine(raw: unknown): Machine | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = machineIdFrom(r.id);
  if (!id || typeof r.createdAt !== "number" || !Number.isFinite(r.createdAt)) return null;
  const lastTest = normalizeTest(r.lastTest);
  const common = { id, createdAt: r.createdAt, ...(lastTest ? { lastTest } : {}) };
  if (r.kind === "ssh") {
    const fields = checkSshFields(r);
    if (!fields.ok || !parseHostKeyLines(r.hostKey) || !isFingerprint(r.fingerprint)) return null;
    return { ...common, kind: "ssh", ...fields.value, hostKey: r.hostKey as string, fingerprint: r.fingerprint };
  }
  if (r.kind === "ec2") {
    const fields = checkEc2Fields(r);
    if (!fields.ok) return null;
    return { ...common, kind: "ec2", ...fields.value };
  }
  return null;
}

/** Healthy when the last test passed; null when there was none. */
export function machineHealthy(machine: Machine): boolean | null {
  return machine.lastTest ? machine.lastTest.ok : null;
}

/** Where an SSH machine's connections go. */
export function sshTargetOf(machine: SshMachine): SshTarget {
  return { machineId: machine.id, name: machine.name, host: machine.host, port: machine.port, user: machine.user, hostKey: machine.hostKey };
}
