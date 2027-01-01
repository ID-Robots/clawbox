/**
 * The diagnostics bundle (TASK-3508): ONE zip the owner downloads from
 * Settings → About and attaches to a support ticket.
 *
 * What goes in:
 *   - system.json — the box's figures (system-info.ts), its edition and active
 *     harness, the versions the About screen shows and the build identity;
 *   - update-logs/<id>.log — the newest few update runs, each its last part;
 *   - services/<unit>.log — the recent journal of the web server, the active
 *     harness's service and the embedding service;
 *   - README.txt — what the file is and what was taken out of it.
 *
 * Nothing is sent anywhere: the route hands the zip to the owner's browser.
 *
 * EVERY text passes through `scrubDiagnosticsText` before it becomes an entry.
 * It is the box's own scrubbing — `sanitizeText` (credential shapes, emails,
 * addresses, host names, home paths, query strings) and, last,
 * `redactQuotedCredentialValues` — with the rules a whole log needs and those
 * two do not have: cookies, credentials in a URL, names that END in a
 * credential word (`CLAWAI_TOKEN=`, `DB_PASSWORD=`, `apiKey:`), PEM private
 * keys, the box's own host name, and the credential values the box itself
 * holds, matched literally. They live here rather than in incident-sanitize.ts
 * because its other callers clean one short sentence, where a rule this wide
 * would cut the sentence apart.
 *
 * A source that cannot be read becomes a one-line note in its entry and in the
 * README; it never fails the bundle. The readers are injectable so a test can
 * feed the bundle text without a device.
 */
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import {
  REDACTED,
  isSecretReference,
  quotedCredentialValueRule,
  redactQuotedCredentialValues,
  sanitizeText,
} from "@/lib/incident-sanitize";
import { UPDATE_LOG_ID_RE, latestUpdateLog, updateLogDir, updateLogFile, updateLogInfo } from "@/lib/update-raw-log";
import type { ZipSource } from "@/lib/zip-writer";

/** How many update runs go in, newest first (the box keeps five). */
export const DIAGNOSTICS_UPDATE_LOGS = 3;
/** The most of one update log that goes in: its end, where a failure is. */
export const DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES = 256 * 1024;
/** Lines of each service's journal. */
export const DIAGNOSTICS_JOURNAL_LINES = 400;

const JOURNALCTL = "/usr/bin/journalctl";
const JOURNAL_TIMEOUT_MS = 15_000;
const JOURNAL_MAX_BUFFER = 4 * 1024 * 1024;
/** A reader that has not answered by then is a note, not a hung download. */
const SOURCE_DEADLINE_MS = 20_000;
/** One line's cap after scrubbing; a longer line ends in "…". */
const LINE_MAX_CHARS = 4_000;

// ---------------------------------------------------------------------------
// Scrubbing

/** Colour and cursor codes from the installer's output, and other control characters. */
const ANSI_CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g;
const ANSI_OTHER_RE = /\u001b[@-_]?/g;
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** A PEM private key, armour and all; one with no END line runs to the end of the text. */
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
/**
 * The rest of one whose BEGIN line fell before the text: a log's tail can start
 * inside a key. An END line before any BEGIN means everything above it is key —
 * within 16 KiB, more than the largest key's armour; an END line further down
 * is not the end of a key this text started inside.
 */
const PRIVATE_KEY_TAIL_RE = /^(?:(?!-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)[\s\S]){0,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/;

/** The userinfo of a URL — `scheme://user:password@host` — user and password both. */
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@]+)@/gi;

/**
 * A cookie or authorization HEADER: everything after its name, to the end of
 * the line. A Cookie header carries several `name=value` pairs and a scheme
 * word (`Basic`, `Digest`) stands between Authorization and its secret, so no
 * single value rule covers them.
 */
const HEADER_RE = /\b((?:set-)?cookie|(?:proxy-)?authorization)(["']?[^\S\r\n]*[:=][^\S\r\n]*)(\S.*)$/gim;

/**
 * The names a credential travels under, bare or with a prefix: `token`,
 * `CLAWAI_TOKEN`, `apiKey`, `DB_PASSWORD`, `smtp-pwd`, `session_id`. The shared
 * rule knows the bare words only as whole words, and `\btoken\b` never matches
 * inside `CLAWAI_TOKEN`.
 */
const CREDENTIAL_NAME = String.raw`[\w.-]*(?:token|secret|passwd|password|[_.-]pwd|credentials?|key|cookie|auth|session(?:[_-]?id)?)`;

/** `<name>=value` / `<name>: value` / `"<name>": "value"`, the value up to a space or quote. */
const NAMED_VALUE_RE = new RegExp(
  String.raw`(?<![\w.-])(${CREDENTIAL_NAME})(["']?[^\S\r\n]*[:=][^\S\r\n]*)(["']?)([^\s"'\`&,;)\]}<>]{6,})`,
  "gi",
);

/** A command-line flag carrying one: `--token X`, `--api-key=X`, `--password X`. */
const FLAG_VALUE_RE = new RegExp(
  String.raw`(--${CREDENTIAL_NAME})([^\S\r\n]+|=)(["']?)([^\s"'\`]{6,})`,
  "gi",
);

/** The same names with a QUOTED value, read through its closing quote (the shared rule's shape). */
const NAMED_QUOTED_RE = quotedCredentialValueRule(String.raw`(?<![\w.-])${CREDENTIAL_NAME}(?![\w-])`);

/**
 * A whole placeholder and nothing after it: `[redacted]` or `<redacted>`, after
 * a scheme word or not, and trailing blanks. `[redacted` too — a value read up
 * to a `]` stops short of its closing bracket. Lower case only: the shared
 * rules read `[REDACTED` as a value, so it is rewritten here instead. Text
 * after a placeholder (`[redacted],suffix`, `[redacted] more words`) is what is
 * left of a secret a rule cut in half.
 */
const PLACEHOLDER_VALUE_RE = /^(?:\[redacted\]?|<redacted>)\s*$/;

/**
 * A value a rule already replaced, or one that only names a secret held
 * elsewhere — a plain reference, never one with a default or other literal in
 * it (`${P:-…}`, `{{ .pw | default "…" }}` carry the secret itself).
 */
function keepValue(value: string): boolean {
  return PLACEHOLDER_VALUE_RE.test(value.replace(/^(?:bearer|basic)\s+/i, ""))
    || isSecretReference(value);
}

/** A literal secret shorter than this is a word: matching it would cut ordinary text apart. */
const MIN_LITERAL_SECRET_CHARS = 10;
/** A host name shorter than this is a word, not a name worth hiding. */
const MIN_HOST_NAME_CHARS = 4;
/** Names a box may carry that identify nobody; replacing them would cut unit names apart. */
const GENERIC_HOST_NAMES = new Set([
  "clawbox", "localhost", "localdomain", "ubuntu", "debian", "linux", "raspberrypi",
  "jetson", "nano", "orin", "nvidia", "desktop", "laptop", "server", "computer",
  "device", "host", "redacted",
]);

function escapeLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function literalPattern(values: readonly string[], minChars: number): string | null {
  const kept = [...new Set(values.map((v) => (typeof v === "string" ? v.trim() : "")).filter((v) => v.length >= minChars))];
  if (kept.length === 0) return null;
  return kept.sort((a, b) => b.length - a.length).map(escapeLiteral).join("|");
}

/** The box's own names as whole words — not `acme-box.local`, which the host rule already takes. */
function hostNamePattern(names: readonly string[]): RegExp | null {
  const kept = names
    .map((n) => (typeof n === "string" ? n.trim().toLowerCase().replace(/\.$/, "") : ""))
    .filter((n) => n.length >= MIN_HOST_NAME_CHARS && !GENERIC_HOST_NAMES.has(n) && /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(n));
  const alternatives = literalPattern(kept, MIN_HOST_NAME_CHARS);
  return alternatives ? new RegExp(`(?<![\\w.-])(?:${alternatives})(?![\\w-]|\\.[\\w-])`, "gi") : null;
}

export interface ScrubContext {
  /** Credential values the box holds, taken out literally and FIRST: the one rule that covers a shape nobody listed. */
  secrets?: readonly string[];
  /** The names this box answers to (`os.hostname()`): usually its owner's name. */
  hostNames?: readonly string[];
}

/**
 * Put one text through every rule; the ONE function between a source and the
 * zip. Line by line, so a rule that runs to the end of its line stops there.
 * Safe on any input; never throws.
 */
export function scrubDiagnosticsText(input: string, context: ScrubContext = {}): string {
  if (typeof input !== "string" || input === "") return "";
  let text = input
    .replace(/\r\n?/g, "\n")
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(ANSI_OTHER_RE, "")
    .replace(CONTROL_RE, "");

  const literal = literalPattern(context.secrets ?? [], MIN_LITERAL_SECRET_CHARS);
  if (literal) text = text.replace(new RegExp(literal, "g"), REDACTED);
  text = text.replace(PRIVATE_KEY_TAIL_RE, REDACTED).replace(PRIVATE_KEY_RE, REDACTED);
  const ownHost = hostNamePattern(context.hostNames ?? []);

  return text.split("\n").map((line) => {
    if (!line) return line;
    let out = line
      .replace(URL_USERINFO_RE, (m, scheme: string, userinfo: string) =>
        (userinfo.startsWith("[redacted") ? m : `${scheme}${REDACTED}@`))
      .replace(HEADER_RE, (m, name: string, sep: string, value: string) =>
        (keepValue(value) ? m : `${name}${sep}${REDACTED}`))
      .replace(FLAG_VALUE_RE, (m, flag: string, sep: string, quote: string, value: string) =>
        (keepValue(value) ? m : `${flag}${sep}${quote}${REDACTED}`))
      .replace(NAMED_VALUE_RE, (m, name: string, sep: string, quote: string, value: string) =>
        (keepValue(value) ? m : `${name}${sep}${quote}${REDACTED}`));
    // The box's shared rules, without their quoted-value pass: that runs last, below.
    out = sanitizeText(out, { maxChars: LINE_MAX_CHARS, quotedValues: false });
    if (ownHost) out = out.replace(ownHost, REDACTED);
    out = out.replace(NAMED_QUOTED_RE, (m, key: string, esc: string, quote: string, value: string, close: string) =>
      (value.length < 6 || keepValue(value) ? m : `${key}${esc}${quote}${REDACTED}${close}`));
    return redactQuotedCredentialValues(out);
  }).join("\n");
}

// ---------------------------------------------------------------------------
// Sources

export interface DiagnosticsUpdateLog {
  id: string;
  /** The log's end, as read; absent when it could not be read. */
  text?: string;
  /** Lines before `text` were left out. */
  cut?: boolean;
  startedAt?: string;
  finished?: boolean;
  outcome?: string;
  /** Why it could not be read. */
  error?: string;
}

export type DiagnosticsExec = (
  command: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string }>;

/** Every reader the bundle uses. Tests replace any of them. */
export interface DiagnosticsDeps {
  system: () => Promise<unknown>;
  edition: () => unknown;
  harness: () => Promise<string>;
  versions: () => Promise<unknown>;
  build: () => Promise<unknown>;
  updateLogs: () => Promise<DiagnosticsUpdateLog[]>;
  /** Runs journalctl; never through a shell. */
  exec: DiagnosticsExec;
  secrets: () => Promise<string[]>;
  hostNames: () => string[];
  now: () => number;
}

function execJournal(command: string, args: readonly string[], options: { timeout: number; maxBuffer: number }): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { ...options, encoding: "utf8" }, (err, stdout) => {
      if (err) reject(err);
      else resolve({ stdout: String(stdout ?? "") });
    });
  });
}

/** The last `maxBytes` of a file, from its first whole line. */
async function readTail(file: string, maxBytes: number): Promise<{ text: string; cut: boolean }> {
  const handle = await fs.promises.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, cut: start > 0 };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The newest update runs' logs: the run started last first, then the others by id. */
async function newestUpdateLogs(): Promise<DiagnosticsUpdateLog[]> {
  let names: string[];
  try {
    names = await fs.promises.readdir(updateLogDir());
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return [];
    throw err;
  }
  const ids = names
    .filter((n) => n.endsWith(".log"))
    .map((n) => n.slice(0, -4))
    .filter((id) => UPDATE_LOG_ID_RE.test(id))
    .sort()
    .reverse();
  const latest = (await latestUpdateLog().catch(() => null))?.id ?? null;
  const ordered = latest && ids.includes(latest) ? [latest, ...ids.filter((id) => id !== latest)] : ids;
  return Promise.all(ordered.slice(0, DIAGNOSTICS_UPDATE_LOGS).map(async (id): Promise<DiagnosticsUpdateLog> => {
    try {
      const file = updateLogFile(id);
      if (!file) throw new Error("not an update log id");
      const [info, tail] = await Promise.all([updateLogInfo(id), readTail(file, DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES)]);
      return { id, text: tail.text, cut: tail.cut, startedAt: info?.startedAt, finished: info?.finished, outcome: info?.outcome };
    } catch (err) {
      return { id, error: errorLine(err) };
    }
  }));
}

/** Names a credential is kept under in data/config.json and the environment. `pwd` only after a separator: `PWD` is the working directory. */
const SECRET_KEY_NAME_RE = /token|secret|passw|[_-]pwd|key|cookie|credential|auth/i;
/** The names among them that hold a password and nothing else: whatever is under one is the secret. */
const PASSWORD_KEY_NAME_RE = /passw|[_-]pwd/i;

/** No secret is a name: 0 none, 1 a credential name, 2 a password name. */
type SecretName = 0 | 1 | 2;
const secretNameOf = (name: string): SecretName =>
  (PASSWORD_KEY_NAME_RE.test(name) ? 2 : SECRET_KEY_NAME_RE.test(name) ? 1 : 0);

/**
 * Credential values this box holds, for the literal pass: string values under
 * a credential-shaped name in data/config.json (nested too) and in the
 * environment. Only values that look like one — no space, a letter and a
 * digit, or 20 letters and more in one piece — so a setting such as `"auth_mode": "password"` never turns a word
 * into a hole in every line. Under a PASSWORD name any value of that length
 * goes in, spaces and all, and once more without them: an email app password
 * is `abcd efgh ijkl mnop`, letters only, and is sent either way.
 */
export async function boxSecrets(): Promise<string[]> {
  const out = new Set<string>();
  const take = (value: unknown, name: SecretName) => {
    if (typeof value !== "string") return;
    const v = value.trim();
    if (name === 2 && v.length >= 10 && v.length <= 4096) {
      out.add(v);
      const joined = v.replace(/\s+/g, "");
      if (joined.length >= 10) out.add(joined);
    } else if (/^\S{10,4096}$/.test(v) && ((/\d/.test(v) && /[A-Za-z]/.test(v)) || /^[A-Za-z]{20,}$/.test(v))) {
      out.add(v);
    }
  };
  const walk = (value: unknown, name: SecretName, depth: number) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item, name, depth + 1);
    } else if (typeof value === "object") {
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        walk(inner, Math.max(name, secretNameOf(key)) as SecretName, depth + 1);
      }
    } else if (name) {
      take(value, name);
    }
  };
  try {
    const { getAll } = await import("@/lib/config-store");
    // Uploads to the Store by the skill's id, which may say "password": what is under it is an address, no secret.
    walk({ ...(await getAll()), skill_uploads: null }, 0, 0);
  } catch {
    // An unreadable config holds nothing to match; the pattern rules still run.
  }
  for (const [name, value] of Object.entries(process.env)) {
    const kind = secretNameOf(name);
    if (kind) take(value, kind);
  }
  return [...out];
}

const defaultDeps: DiagnosticsDeps = {
  system: async () => (await import("@/lib/system-info")).gather(),
  edition: () => import("@/lib/edition-source").then((m) => m.readEdition()),
  harness: async () => (await import("@/lib/harness")).getActiveHarness(),
  versions: async () => (await import("@/lib/updater")).getVersionInfo(),
  build: async () => (await import("@/lib/build-identity")).collectBuildIdentity(),
  updateLogs: newestUpdateLogs,
  exec: execJournal,
  secrets: boxSecrets,
  hostNames: () => {
    const name = os.hostname();
    return [name, name.split(".")[0]];
  },
  now: () => Date.now(),
};

/**
 * The units whose journal goes in. The web server and the embedding service
 * on every box; the gateway on OpenClaw (it is masked on Hermes) and the
 * Hermes dashboard on Hermes. An unknown harness gets both.
 */
export function diagnosticsUnits(harness: string | null): string[] {
  const agent = harness === "openclaw"
    ? ["clawbox-gateway"]
    : harness === "hermes"
      ? ["clawbox-hermes-dashboard"]
      : ["clawbox-gateway", "clawbox-hermes-dashboard"];
  return ["clawbox-setup", ...agent, "clawbox-embed"];
}

/** `clawbox-diagnostics-20261215T101500Z.zip`: a fixed prefix and a UTC stamp, nothing to escape. */
export function diagnosticsFileName(nowMs: number): string {
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return `clawbox-diagnostics-${stamp}.zip`;
}

function errorLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return (message.split("\n")[0] || "unknown error").slice(0, 300);
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: string };

/** One reader, held to a deadline; its failure is a value, never a throw. */
function settle<T>(work: () => Promise<T> | T, label: string): Promise<Settled<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, error: `${label} did not answer within ${SOURCE_DEADLINE_MS / 1000} s` }),
      SOURCE_DEADLINE_MS,
    );
    timer.unref?.();
    Promise.resolve()
      .then(work)
      .then(
        (value) => resolve({ ok: true, value }),
        (err) => resolve({ ok: false, error: `${label} could not be read: ${errorLine(err)}` }),
      )
      .finally(() => clearTimeout(timer));
  });
}

/** A JSON key that names a credential: its value goes whole. */
const CREDENTIAL_KEY_RE = new RegExp(`^(?:${CREDENTIAL_NAME}|(?:proxy-)?authorization)$`, "i");

/**
 * Scrub a value for JSON BEFORE it is written: every key and string on its
 * own, and the whole value under a credential-named key. A rule that runs to
 * the end of its line would otherwise take a string's closing quote with it,
 * and system.json would no longer be JSON. The written text is NOT scrubbed
 * again: a line's cap would cut a long string's closing quote off just the same.
 */
function scrubValue(value: unknown, scrub: (text: string) => string, depth = 0): unknown {
  if (typeof value === "string") return scrub(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 12) return REDACTED;
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, scrub, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    out[scrub(key)] = CREDENTIAL_KEY_RE.test(key) && (typeof inner === "string" || typeof inner === "number")
      ? REDACTED
      : scrubValue(inner, scrub, depth + 1);
  }
  return out;
}

function json(value: unknown, scrub: (text: string) => string): string {
  try {
    return JSON.stringify(scrubValue(value, scrub), null, 2) ?? "null";
  } catch (err) {
    return JSON.stringify({ error: `could not be written: ${errorLine(err)}` });
  }
}

function readme(generatedAt: string, notes: readonly string[]): string {
  const lines = [
    "ClawBox diagnostics",
    "",
    `Made on the box at ${generatedAt} for a support ticket. The box's owner`,
    "downloaded it; nothing was sent anywhere.",
    "",
    "Every file in it was scrubbed before it was written: tokens, API keys,",
    "passwords, cookies, credentials in links, private keys, email addresses,",
    "IP addresses (except loopback), host names, home folder names and query",
    `strings are replaced with ${REDACTED}. Look it over before you attach it.`,
    "",
    "Contents",
    "  system.json            the box's figures, edition, harness, versions and build",
    `  update-logs/<id>.log   the newest update runs (up to ${DIAGNOSTICS_UPDATE_LOGS}, the end of each)`,
    `  services/<unit>.log    the last ${DIAGNOSTICS_JOURNAL_LINES} journal lines of each service`,
  ];
  if (notes.length) lines.push("", "Notes", ...notes.map((n) => `  - ${n}`));
  return `${lines.join("\n")}\n`;
}

/**
 * The zip's entries, every text scrubbed. All readers run at once, each held
 * to a deadline, so the bundle takes as long as its slowest source.
 */
export async function* diagnosticsSources(overrides: Partial<DiagnosticsDeps> = {}): AsyncGenerator<ZipSource> {
  const deps: DiagnosticsDeps = { ...defaultDeps, ...overrides };
  const nowMs = deps.now();
  const generatedAt = new Date(nowMs).toISOString();
  const notes: string[] = [];

  const [secrets, hostNames, harness] = await Promise.all([
    settle(deps.secrets, "The box's credential list"),
    settle(deps.hostNames, "The host name"),
    settle(deps.harness, "The active harness"),
  ]);
  const context: ScrubContext = {
    secrets: secrets.ok ? secrets.value : [],
    hostNames: hostNames.ok ? hostNames.value : [],
  };
  const scrub = (text: string) => scrubDiagnosticsText(text, context);
  const units = diagnosticsUnits(harness.ok ? harness.value : null);

  const [system, edition, versions, build, updateLogs, journals] = await Promise.all([
    settle(deps.system, "System info"),
    settle(deps.edition, "The edition"),
    settle(deps.versions, "Versions"),
    settle(deps.build, "Build identity"),
    settle(deps.updateLogs, "The update logs"),
    Promise.all(units.map((unit) => settle(
      () => deps.exec(JOURNALCTL, ["-u", unit, "-n", String(DIAGNOSTICS_JOURNAL_LINES), "--no-pager", "-o", "short-iso"], {
        timeout: JOURNAL_TIMEOUT_MS,
        maxBuffer: JOURNAL_MAX_BUFFER,
      }),
      `The journal of ${unit}`,
    ))),
  ]);

  const part = (result: Settled<unknown>) => {
    if (result.ok) return result.value;
    notes.push(result.error);
    return { unavailable: result.error };
  };
  for (const failed of [secrets, hostNames]) if (!failed.ok) notes.push(failed.error);
  const systemJson = json({
    generatedAt,
    edition: part(edition),
    activeHarness: part(harness),
    system: part(system),
    versions: part(versions),
    build: part(build),
  }, scrub);

  // A head is scrubbed apart from its text: a rule for the text's start (a
  // key cut by the tail) must not reach above it.
  const entries: { name: string; head?: string; text: string }[] = [];

  if (!updateLogs.ok) {
    notes.push(updateLogs.error);
  } else if (updateLogs.value.length === 0) {
    notes.push("This box has no update logs yet.");
  } else {
    for (const log of updateLogs.value) {
      if (!UPDATE_LOG_ID_RE.test(log.id)) continue;
      if (log.error !== undefined || log.text === undefined) {
        const note = `Update log ${log.id} could not be read: ${log.error ?? "no text"}`;
        notes.push(note);
        entries.push({ name: `update-logs/${log.id}.log`, text: `${note}\n` });
        continue;
      }
      const state = log.finished === false ? "still running" : log.outcome ?? "finished";
      const head = [`# Update run ${log.id}, started ${log.startedAt || "at an unknown time"}, ${state}`];
      if (log.cut) head.push(`# Only the last ${DIAGNOSTICS_UPDATE_LOG_TAIL_BYTES / 1024} KiB of this log; earlier lines were left out.`);
      entries.push({ name: `update-logs/${log.id}.log`, head: `${head.join("\n")}\n`, text: log.text });
    }
  }

  units.forEach((unit, i) => {
    const result = journals[i];
    const head = `# journalctl -u ${unit} -n ${DIAGNOSTICS_JOURNAL_LINES} -o short-iso\n`;
    if (result.ok) {
      entries.push({ name: `services/${unit}.log`, head, text: result.value.stdout });
    } else {
      notes.push(result.error);
      entries.push({ name: `services/${unit}.log`, text: `${head}${result.error}\n` });
    }
  });

  yield { name: "README.txt", data: Buffer.from(scrub(readme(generatedAt, notes)), "utf8"), mtimeMs: nowMs };
  // Scrubbed value by value as it was written (`json`).
  yield { name: "system.json", data: Buffer.from(systemJson, "utf8"), mtimeMs: nowMs };
  for (const entry of entries) {
    yield { name: entry.name, data: Buffer.from(scrub(entry.head ?? "") + scrub(entry.text), "utf8"), mtimeMs: nowMs };
  }
}
