import fs from "fs/promises";
import path from "./runtime-path";
import { execFile } from "child_process";
import { promisify } from "util";
import { DATA_DIR } from "./config-store";

const execFileAsync = promisify(execFile);

export const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || "/usr/local/bin/cloudflared";
export const CLOUDFLARED_DIR = path.join(DATA_DIR, "cloudflared");
export const TUNNEL_URL_FILE = path.join(CLOUDFLARED_DIR, "tunnel.url");
/**
 * Append-only record of every URL the tunnel has published, written by
 * scripts/run-tunnel.sh as `<iso8601> <url>` lines, newest last.
 *
 * `tunnel.url` is erased on every stop, so it can only ever answer "what is the
 * URL right now". When a retired *.trycloudflare.com hostname was still serving
 * this box, nobody could say which URLs it had ever published — the journal was
 * volatile and there was no HTTP access log. This file is that record.
 */
export const TUNNEL_URL_LOG_FILE = path.join(CLOUDFLARED_DIR, "tunnel-url.log");
/**
 * The local origin the running unit forwards to, as scripts/run-tunnel.sh
 * resolved it: the unit's LOCAL_SERVICE_URL, else the web UI's port. Written on
 * every start and erased on every stop, like `tunnel.url`. A tunnel aimed at a
 * port the UI does not serve on publishes a URL that answers 502 (TASK-2359),
 * and before this file nothing short of the journal said where it pointed.
 */
export const TUNNEL_TARGET_FILE = path.join(CLOUDFLARED_DIR, "tunnel.target");
/**
 * `127.0.0.1:<port>` of the named tunnel's cloudflared metrics server, as
 * scripts/run-tunnel.sh copied it from cloudflared's log; erased on every stop.
 */
export const TUNNEL_METRICS_FILE = path.join(CLOUDFLARED_DIR, "tunnel.metrics");
export const TUNNEL_SERVICE = "clawbox-tunnel.service";

/**
 * The two shapes a published URL can have — nothing else is ever returned: a
 * Cloudflare Quick Tunnel hostname, or this box's own named-tunnel hostname
 * (`<boxHandle>.clawbox.tech`, one label, see src/lib/named-tunnel.ts), which
 * scripts/run-tunnel.sh writes when it runs the named tunnel.
 *
 * `api.trycloudflare.com` is never one: it is the endpoint cloudflared asks
 * for a quick tunnel, and it names it in the error it logs when that fails —
 * `failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel"`,
 * which is what a box logs at boot before its DNS answers (TASK-2359).
 */
const TUNNEL_URL_PATTERN =
  /^https:\/\/(?:(?!api\.trycloudflare\.com)[a-z0-9-]+\.trycloudflare\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.clawbox\.tech)\/?$/i;
/** The same two shapes, unanchored, for the journal. */
const TUNNEL_URL_IN_TEXT =
  /https:\/\/(?:(?!api\.trycloudflare\.com)[a-z0-9-]+\.trycloudflare\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.clawbox\.tech)(?![a-z0-9.-])/gi;

export async function isInstalled(): Promise<boolean> {
  try {
    await fs.access(CLOUDFLARED_BIN, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Read the currently-published tunnel URL (quick or named), if any. */
export async function readTunnelUrl(): Promise<string | null> {
  try {
    const raw = (await fs.readFile(TUNNEL_URL_FILE, "utf-8")).trim();
    if (!raw) return null;
    // Sanity-check the shape so we never return garbage.
    if (!TUNNEL_URL_PATTERN.test(raw)) return null;
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/** Where the running unit forwards to (`http://localhost:<port>`), if it said. */
export async function readTunnelTarget(): Promise<string | null> {
  try {
    const raw = (await fs.readFile(TUNNEL_TARGET_FILE, "utf-8")).trim();
    if (!raw) return null;
    const { protocol } = new URL(raw);
    return protocol === "http:" || protocol === "https:" ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Whether the named tunnel's cloudflared holds a connection to Cloudflare right
 * now: its own /ready answers 200 only then (503 while every connection is
 * down and being retried). `tunnel.url` cannot say: it is written at the first
 * connection and stays while the process lives, connected or not (TASK-2278).
 * No address on file, or no answer within `timeoutMs`, is no.
 */
export async function namedTunnelConnected(timeoutMs = 2_000): Promise<boolean> {
  try {
    const addr = (await fs.readFile(TUNNEL_METRICS_FILE, "utf-8")).trim();
    if (!/^127\.0\.0\.1:\d{1,5}$/.test(addr)) return false;
    const res = await fetch(`http://${addr}/ready`, { signal: AbortSignal.timeout(timeoutMs), cache: "no-store", redirect: "manual" });
    await res.body?.cancel();
    return res.status === 200;
  } catch {
    return false;
  }
}

export interface TunnelUrlRecord {
  /** ISO-8601 UTC timestamp of when the URL was published. */
  at: string;
  url: string;
}

/**
 * Recent tunnel URLs, newest first. Missing or unparsable lines are skipped
 * rather than thrown — this is a diagnostic, and a half-written line must never
 * take the status endpoint down.
 */
export async function readTunnelUrlHistory(limit = 10): Promise<TunnelUrlRecord[]> {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  let raw: string;
  try {
    raw = await fs.readFile(TUNNEL_URL_LOG_FILE, "utf-8");
  } catch {
    return [];
  }

  const records: TunnelUrlRecord[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [at, url] = trimmed.split(/\s+/, 2);
    if (!at || !url) continue;
    if (!TUNNEL_URL_PATTERN.test(url)) continue;
    if (Number.isNaN(Date.parse(at))) continue;
    records.push({ at, url: url.replace(/\/+$/, "") });
  }

  return records.reverse().slice(0, limit);
}

/**
 * The URL the running tunnel published, recovered from the unit's journal.
 *
 * LAST RESORT, behind `tunnel.url` and `tunnel-url.log`. cloudflared announces
 * its quick-tunnel hostname once, on startup ("Your quick Tunnel has been
 * created! Visit it at ... https://<x>.trycloudflare.com"), and
 * scripts/run-tunnel.sh copies that into `tunnel.url`. If that file was never
 * written, or was truncated, or the unit was started by hand outside the
 * script, the journal is the only remaining record of a hostname that is at
 * that moment serving the whole device to the public internet — and answering
 * "remote access is off" in that state is the worst thing this API can do.
 *
 * Newest line wins: the unit restarts on failure and every restart publishes a
 * new hostname. And only within the current attempt: scripts/run-tunnel.sh
 * opens every attempt with a `[run-tunnel] … tunnel ->` line, and a hostname
 * printed before the newest one belongs to a cloudflared that has exited — when
 * the newest request failed (no DNS yet at boot), that is no URL at all. A
 * journal without those lines (a unit started by hand) is read whole.
 */
const ATTEMPT_START = /^\[run-tunnel\] (?:forwarding tunnel|named tunnel) ->/;

export async function readTunnelUrlFromJournal(lines = 200): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "journalctl",
      ["-u", TUNNEL_SERVICE, "-n", String(lines), "--no-pager", "-o", "cat"],
      { maxBuffer: 4 * 1024 * 1024 },
    );
    const journal = stdout.split("\n");
    const attempt = journal.findLastIndex((line) => ATTEMPT_START.test(line));
    const found = journal.slice(Math.max(attempt, 0)).join("\n").match(TUNNEL_URL_IN_TEXT);
    return found?.length ? found[found.length - 1].replace(/\/+$/, "") : null;
  } catch {
    return null;
  }
}

/**
 * What a start/stop actually achieved.
 *
 * Turning Remote Access on or off is TWO facts, not one: the unit's state right
 * now (`restart`/`stop`) and the same intent recorded for the next boot
 * (`enable`/`disable`). They are two systemctl calls because
 * config/clawbox-sudoers grants the plain verbs and no `--now` variant, so they
 * can and do fail independently.
 *
 * The second one used to be swallowed into a `console.warn` behind a `void`
 * return, which made "stopped" and "stopped until the next reboot puts it back"
 * the same answer to the caller — and the second is the one where the box keeps
 * serving itself to the public internet after the owner switched it off. The
 * first call still throws (nothing happened at all); the second is reported.
 */
export interface TunnelServiceResult {
  /** True when the change was also recorded for the next boot. */
  bootPersisted: boolean;
  /** Why it was not, in the owner's words — null when it was. */
  bootPersistWarning: string | null;
}

const START_PERSIST_WARNING =
  "Remote access is running, but this ClawBox could not be told to start it "
  + "again automatically — it will be off after the next reboot.";

const STOP_PERSIST_WARNING =
  "Remote access is stopped, but this ClawBox could not be told to keep it off "
  + "— it will start serving a public address again after the next reboot.";

/**
 * Run the boot-persistence call and say whether it worked.
 *
 * Never throws: the unit is already in the state the caller asked for by the
 * time this runs, and the caller decides what a failed persist means. It
 * REPORTS, though — that is the whole difference from the `.catch(warn)` this
 * replaces.
 *
 * Takes a THUNK rather than the verb, so the argv stays a literal at the call
 * site. sudo matches the argument list exactly and
 * scripts/check-sudoers-coverage.sh reads these statically; a `verb` parameter
 * makes both the grant and the check unresolvable.
 */
async function persistTunnelIntent(
  label: "enable" | "disable",
  run: () => Promise<unknown>,
  warning: string,
): Promise<TunnelServiceResult> {
  try {
    await run();
    return { bootPersisted: true, bootPersistWarning: null };
  } catch (err) {
    console.warn(`[cloudflared] ${label} failed:`, err instanceof Error ? err.message : err);
    return { bootPersisted: false, bootPersistWarning: warning };
  }
}

export async function startTunnelService(): Promise<TunnelServiceResult> {
  await execFileAsync("sudo", ["-n", "/usr/bin/systemctl", "restart", TUNNEL_SERVICE]);
  // Persist the user's intent across reboots — without `enable`, the next
  // power cycle would leave the box unreachable until they SSH in again,
  // which defeats the whole point of Remote Access.
  return persistTunnelIntent(
    "enable",
    () => execFileAsync("sudo", ["-n", "/usr/bin/systemctl", "enable", TUNNEL_SERVICE]),
    START_PERSIST_WARNING,
  );
}

export async function stopTunnelService(): Promise<TunnelServiceResult> {
  await execFileAsync("sudo", ["-n", "/usr/bin/systemctl", "stop", TUNNEL_SERVICE]);
  // Mirror image of startTunnelService — without `disable` the unit comes
  // back on the next reboot, silently overriding the user's stop intent.
  return persistTunnelIntent(
    "disable",
    () => execFileAsync("sudo", ["-n", "/usr/bin/systemctl", "disable", TUNNEL_SERVICE]),
    STOP_PERSIST_WARNING,
  );
}

export type TunnelUnitState = "active" | "inactive" | "failed" | "activating" | "unknown";

export async function getTunnelServiceState(): Promise<TunnelUnitState> {
  try {
    const { stdout } = await execFileAsync("systemctl", ["is-active", TUNNEL_SERVICE]);
    const state = stdout.trim();
    if (state === "active" || state === "inactive" || state === "failed" || state === "activating") {
      return state;
    }
    return "unknown";
  } catch (err) {
    const stdout = (err as { stdout?: string }).stdout?.trim();
    if (stdout === "inactive" || stdout === "failed" || stdout === "activating") {
      return stdout;
    }
    return "unknown";
  }
}

/** What a post-restore tunnel re-arm did (TASK-1754). */
export interface TunnelRestoreResult {
  /** `systemctl enable` succeeded, so the tunnel comes back on the next boot. */
  enabled: boolean;
  /** The unit was (re)started by this call. */
  started: boolean;
  /** The unit is active (or still activating) when this call returns. */
  running: boolean;
  /** Human-readable problems; empty when everything that was asked worked. */
  warnings: string[];
}

export const TUNNEL_MODE_FILE = path.join(CLOUDFLARED_DIR, "tunnel.mode");

async function readTunnelMode(): Promise<string | null> {
  try {
    return (await fs.readFile(TUNNEL_MODE_FILE, "utf-8")).trim() || null;
  } catch {
    return null;
  }
}

/**
 * Re-arm clawbox-tunnel.service after a ClawKeep restore.
 *
 * A restored box must ALWAYS come back reachable, whatever the unit's state
 * was before the backup or the restore: the enablement is not part of any
 * backup, and a restore often lands on a freshly flashed box. A Quick Tunnel
 * needs no credential at all, so whenever cloudflared is installed the tunnel
 * can run; a restored named-tunnel credential is used when present.
 *
 * So: always `enable`; then `restart` (sudoers grants `restart`, never
 * `start`) when the unit is not running, or when it runs a quick tunnel while
 * a named credential is now on disk (the restore brought the box's own
 * hostname back). A tunnel already serving the right mode is not bounced.
 * Afterwards wait briefly for the unit to settle and report whether it runs.
 * Never throws: the restore already succeeded; problems are reported.
 */
export async function reenableTunnelAfterRestore(opts: {
  hasNamedCredential: boolean;
  /** How long to wait for the unit to become active after a restart. */
  settleMs?: number;
  pollMs?: number;
}): Promise<TunnelRestoreResult> {
  const warnings: string[] = [];
  const settleMs = opts.settleMs ?? 15_000;
  const pollMs = opts.pollMs ?? 500;
  if (!(await isInstalled())) {
    warnings.push(`cloudflared is not installed at ${CLOUDFLARED_BIN}; remote access cannot start`);
    for (const w of warnings) console.warn(`[cloudflared] post-restore ${w}`);
    return { enabled: false, started: false, running: false, warnings };
  }
  let enabled = false;
  try {
    await execFileAsync("sudo", ["-n", "/usr/bin/systemctl", "enable", TUNNEL_SERVICE]);
    enabled = true;
  } catch (err) {
    warnings.push(`${TUNNEL_SERVICE}: enable failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  let state = await getTunnelServiceState();
  const isUp = (st: TunnelUnitState) => st === "active" || st === "activating";
  const wrongMode = isUp(state) && opts.hasNamedCredential && (await readTunnelMode()) === "quick";
  let started = false;
  if (!isUp(state) || wrongMode) {
    try {
      await execFileAsync("sudo", ["-n", "/usr/bin/systemctl", "restart", TUNNEL_SERVICE]);
      started = true;
    } catch (err) {
      warnings.push(`${TUNNEL_SERVICE}: start failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (started) {
      const deadline = Date.now() + settleMs;
      state = await getTunnelServiceState();
      while (state !== "active" && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, pollMs));
        state = await getTunnelServiceState();
      }
    }
  }
  const running = isUp(state);
  if (started && !running) warnings.push(`${TUNNEL_SERVICE}: not running after restart (state: ${state})`);
  for (const w of warnings) console.warn(`[cloudflared] post-restore ${w}`);
  return { enabled, started, running, warnings };
}
