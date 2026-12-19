/**
 * A ClawBox with no `claude` executable installs it again by itself (TASK-3412).
 *
 * Seen on a trial ClawBox built from an old image: the `claude-ds` wrapper was
 * there and `claude` was not. install.sh calls `ensure_claude_code || true`, so
 * a failed download at install time is never tried again, and the Coding Agent
 * answered every run with "cannot find the claude executable" for the life of
 * the box.
 *
 * What runs is the SAME install install.sh's `ensure_claude_code` runs:
 * Anthropic's native installer from https://claude.ai/install.sh, https only
 * (redirects too), saved to a file, refused when it is empty or an HTML /
 * "unavailable in region" page, and run with stdin closed AS the clawbox
 * account — which is what the web server already is. It needs no root and asks
 * for none: no root step, no sudoers line.
 *
 * When it runs: only when something READS the box's readiness and `claude` is
 * missing — the Coding Agent's status (the app's poll, the MCP server's probe
 * at start) and a run that is about to start. Never on a timer, so a box that
 * nobody asks never downloads anything, and:
 *
 *  - ONE attempt at a time, across every copy of this module Next loads (a
 *    `globalThis` slot under a `Symbol.for` key);
 *  - after a failure, the next one waits out an exponential backoff
 *    (`claudeRepairBackoffMs`, capped), whose count and time are in the config
 *    store and so survive a restart of the web server;
 *  - the owner's Retry skips the backoff, never the one-at-a-time rule;
 *  - nothing starts under `CLAWBOX_TEST_MODE=1` (install.sh skips the CLI
 *    there too), nor under vitest unless a test hands in its own installer.
 */
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import os from "os";
import path from "@/lib/runtime-path";
import { get as configGet, set as configSet } from "@/lib/config-store";
import { logSafe } from "@/lib/log-safe";
import { CAPABILITY_DROP_ARGS } from "@/lib/capability-drop";

/** The failure record in data/config.json: `{ failures, at, reason }`. Deleted on success. */
export const CLAUDE_REPAIR_CONFIG_KEY = "coding_agent_claude_repair";

/** Where install.sh's `ensure_claude_code` fetches Anthropic's native installer. */
export const CLAUDE_INSTALLER_URL = "https://claude.ai/install.sh";

/** The wait after the first failure; each further one doubles it. */
export const CLAUDE_REPAIR_BACKOFF_BASE_MS = 5 * 60_000;
/** The longest wait between two attempts. */
export const CLAUDE_REPAIR_BACKOFF_MAX_MS = 6 * 60 * 60_000;

/** The download alone may take this long before it is given up on. */
const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
/** Anthropic's installer fetches the CLI itself; about a minute on a good link. */
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Why an attempt failed, as the app words it (codingAgent.claudeInstallReason*). */
export type ClaudeRepairReason = "download" | "refused" | "installer" | "missing";
const REASONS: readonly ClaudeRepairReason[] = ["download", "refused", "installer", "missing"];

/** What the readiness payload says while `claude` is missing. */
export type ClaudeRepair =
  | { state: "installing" }
  | { state: "failed"; reason: ClaudeRepairReason; retryAt: number };

/** The persisted failure record. */
export interface ClaudeRepairFailure {
  failures: number;
  at: number;
  reason: ClaudeRepairReason;
}

export type ClaudeInstallOutcome = { ok: true } | { ok: false; reason: ClaudeRepairReason; detail: string };

/** One install, given the PATH it runs with and the `setpriv` it runs through. */
export type ClaudeInstaller = (runnerPath: string, setprivPath: string) => Promise<ClaudeInstallOutcome>;

export interface ClaudeRepairRequest {
  /** The stored failure record, as the caller read it from the config store. */
  raw: unknown;
  /** The owner's Retry: skips the backoff, never the one-at-a-time rule. */
  force?: boolean;
  /** The login-shell PATH a run gets (coding-agent.ts `runnerPath`). */
  runnerPath: string;
  /**
   * The `setpriv` a run is spawned through: the download and the installer run
   * under the same capability drop, never with the web server's ambient
   * network capabilities. The caller starts nothing where it is missing.
   */
  setprivPath: string;
  /** Is `claude` on that PATH now? Asked after the installer says it is done. */
  installed: () => Promise<boolean>;
  /** After a successful install: tell whoever registered tools on the old answer. */
  onInstalled?: () => Promise<void>;
}

interface RepairState {
  /** The attempt in flight, if any: the one-at-a-time lock. */
  running: Promise<void> | null;
  /** The newest failure this process wrote — ahead of a config snapshot read before the write. */
  failure: ClaudeRepairFailure | null;
  /** A test's own installer; the only way anything starts under vitest. */
  installer: ClaudeInstaller | null;
}

const STATE_KEY = Symbol.for("clawbox.coding-agent.claude-repair");

function repairState(): RepairState {
  const g = globalThis as typeof globalThis & { [STATE_KEY]?: RepairState };
  if (!g[STATE_KEY]) g[STATE_KEY] = { running: null, failure: null, installer: null };
  return g[STATE_KEY];
}

/** How long to wait after the `failures`-th failure in a row. */
export function claudeRepairBackoffMs(failures: number): number {
  const n = Math.max(1, Math.floor(failures));
  return Math.min(CLAUDE_REPAIR_BACKOFF_BASE_MS * 2 ** Math.min(n - 1, 30), CLAUDE_REPAIR_BACKOFF_MAX_MS);
}

/** The stored record, or null for anything that is not one. */
export function parseClaudeRepairFailure(raw: unknown): ClaudeRepairFailure | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { failures, at, reason } = raw as Record<string, unknown>;
  if (typeof failures !== "number" || !Number.isFinite(failures) || failures < 1) return null;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  return { failures: Math.floor(failures), at, reason: REASONS.includes(reason as ClaudeRepairReason) ? reason as ClaudeRepairReason : "installer" };
}

function newer(a: ClaudeRepairFailure | null, b: ClaudeRepairFailure | null): ClaudeRepairFailure | null {
  if (!a) return b;
  if (!b) return a;
  return b.at > a.at ? b : a;
}

function repairEnabled(): boolean {
  if (process.env.CLAWBOX_TEST_MODE === "1") return false;
  // The readiness suites read a box with no `claude` all the time; a real
  // download from there would be a test reaching the internet.
  if (process.env.VITEST && !repairState().installer) return false;
  return true;
}

/**
 * Where the box stands on putting `claude` back — and the start of an attempt
 * when one is due. Called only for a box whose `claude` is missing; never
 * awaits the attempt it starts.
 *
 * @returns null where nothing is ever started (test mode), so the caller keeps
 *          its old sentence
 */
export function claudeRepair(request: ClaudeRepairRequest): ClaudeRepair | null {
  if (!repairEnabled()) return null;
  const state = repairState();
  if (state.running) return { state: "installing" };
  const failure = newer(parseClaudeRepairFailure(request.raw), state.failure);
  if (failure && !request.force) {
    const retryAt = failure.at + claudeRepairBackoffMs(failure.failures);
    if (Date.now() < retryAt) return { state: "failed", reason: failure.reason, retryAt };
  }
  // Taken synchronously, before the first await, so a second reader in the
  // same tick finds it held.
  state.running = attempt(state, request, failure).finally(() => { state.running = null; });
  return { state: "installing" };
}

async function attempt(state: RepairState, request: ClaudeRepairRequest, previous: ClaudeRepairFailure | null): Promise<void> {
  const installer = state.installer ?? installClaudeCode;
  console.error("[coding-agent] Claude Code is missing; installing it again with Anthropic's installer");
  let outcome: ClaudeInstallOutcome;
  try {
    outcome = await installer(request.runnerPath, request.setprivPath);
    if (outcome.ok && !(await request.installed())) {
      outcome = { ok: false, reason: "missing", detail: "the installer finished but claude is not on the PATH" };
    }
  } catch (err) {
    outcome = { ok: false, reason: "installer", detail: err instanceof Error ? err.message : String(err) };
  }
  if (outcome.ok) {
    state.failure = null;
    // Deleted rather than written false, and only when there is one, as
    // `clearHarnessFault` does: a first-time success writes nothing.
    if ((await configGet(CLAUDE_REPAIR_CONFIG_KEY).catch(() => undefined)) !== undefined) {
      await configSet(CLAUDE_REPAIR_CONFIG_KEY, undefined).catch(() => undefined);
    }
    console.error("[coding-agent] Claude Code installed again");
    if (request.onInstalled) await request.onInstalled().catch(() => undefined);
    return;
  }
  const failure: ClaudeRepairFailure = { failures: (previous?.failures ?? 0) + 1, at: Date.now(), reason: outcome.reason };
  // In memory first, so a reader whose config snapshot predates the write
  // below still waits; the lock is released only once both are set.
  state.failure = failure;
  await configSet(CLAUDE_REPAIR_CONFIG_KEY, failure).catch(() => undefined);
  // The detail can carry the installer's own last line: one line, bounded.
  console.error(`[coding-agent] installing Claude Code failed (${outcome.reason}: ${logSafe(outcome.detail, 300)}); next try in ${Math.round(claudeRepairBackoffMs(failure.failures) / 60_000)} min`);
}

/** The readiness sentence for a box whose `claude` is being put back. */
export function claudeRepairProblem(repair: ClaudeRepair): string {
  if (repair.state === "installing") {
    return "Installing the coding tool (Claude Code) on this ClawBox, about a minute. Try again once it is done.";
  }
  const why: Record<ClaudeRepairReason, string> = {
    download: "the installer could not be downloaded (no internet connection, or Anthropic's server did not answer).",
    refused: "the download was not the installer (Anthropic may not offer it in this region).",
    installer: "the installer stopped with an error.",
    missing: "the installer finished, but claude is still not there.",
  };
  return `The coding tool (Claude Code) could not be installed on this ClawBox: ${why[repair.reason]} The ClawBox tries again by itself later, or the owner can press Retry in the Coding Agent app.`;
}

/** Test seam: the installer an attempt runs, and a clean slate. Null restores the real one. */
export function setClaudeInstallerForTests(installer: ClaudeInstaller | null): void {
  const state = repairState();
  state.installer = installer;
  state.failure = null;
  state.running = null;
}

/** Test seam: the attempt in flight, to wait for. */
export function claudeRepairInFlight(): Promise<void> | null {
  return repairState().running;
}

interface Exit {
  code: number | null;
  timedOut: boolean;
  /** The last line the command printed, for the journal; "" when none. */
  lastLine: string;
}

/** Run a command in its own process group, stdin closed, killed whole past `timeoutMs`. */
function runBounded(command: string, args: string[], env: Record<string, string>, cwd: string, timeoutMs: number): Promise<Exit> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      // Cast as coding-agent.ts casts a run's: Next's typing wants NODE_ENV,
      // which an installer has no business being handed.
      child = spawn(command, args, { env: env as NodeJS.ProcessEnv, cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch {
      resolve({ code: null, timedOut: false, lastLine: "" });
      return;
    }
    let tail = "";
    const keep = (chunk: Buffer) => { tail = (tail + chunk.toString("utf-8")).slice(-1000); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    const lastLine = () => tail.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }, timeoutMs);
    const done = (code: number | null) => {
      clearTimeout(timer);
      // Whatever it left running in the background must not hold the pipes.
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ code, timedOut, lastLine: lastLine() });
    };
    child.once("error", () => done(null));
    child.once("exit", (code) => done(code));
  });
}

/**
 * install.sh's `ensure_claude_code`, as the account the web server already
 * runs as: download to a file, refuse what is not a shell script, run it.
 * Both steps go through `setpriv` with the prefix a run gets
 * (CAPABILITY_DROP_ARGS), so neither keeps the web server's ambient
 * CAP_NET_* capabilities — install.sh's `sudo -u clawbox` never had them.
 */
export async function installClaudeCode(runnerPath: string, setprivPath: string): Promise<ClaudeInstallOutcome> {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    return { ok: false, reason: "installer", detail: "refusing to run Anthropic's installer as root" };
  }
  const home = os.homedir();
  const user = os.userInfo().username;
  // What `sudo -u clawbox` hands the installer in install.sh, with the login
  // PATH a run gets: no secret of the web server's environment goes along.
  const env: Record<string, string> = {
    HOME: home,
    USER: user,
    LOGNAME: user,
    SHELL: "/bin/bash",
    PATH: runnerPath,
    LANG: process.env.LANG || "C.UTF-8",
  };
  let dir: string;
  try {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "clawbox-claude-install-"));
  } catch (err) {
    return { ok: false, reason: "installer", detail: `no temporary folder: ${err instanceof Error ? err.message : String(err)}` };
  }
  const file = path.join(dir, "install.sh");
  try {
    // install.sh's flags exactly: https only, redirects too, a bounded
    // connect, retries — and here a deadline on the whole, since nothing
    // else would ever release the one-at-a-time lock.
    const fetched = await runBounded(setprivPath, [
      ...CAPABILITY_DROP_ARGS, "curl",
      "-fsSL", "--proto", "=https", "--proto-redir", "=https",
      "--connect-timeout", "15", "--retry", "3", "--retry-connrefused",
      CLAUDE_INSTALLER_URL, "-o", file,
    ], env, dir, DOWNLOAD_TIMEOUT_MS);
    if (fetched.code !== 0) {
      return { ok: false, reason: "download", detail: fetched.timedOut ? "the download timed out" : `curl exited ${fetched.code ?? "without a status"}` };
    }
    let head = "";
    try {
      const fh = await fs.promises.open(file, "r");
      try {
        const buf = Buffer.alloc(512);
        const { bytesRead } = await fh.read(buf, 0, 512, 0);
        head = buf.subarray(0, bytesRead).toString("utf-8");
      } finally {
        await fh.close();
      }
    } catch {
      head = "";
    }
    if (head === "") return { ok: false, reason: "refused", detail: "the download was empty" };
    if (/<!doctype|<html|unavailable in region/i.test(head)) {
      return { ok: false, reason: "refused", detail: "the download was a web page, not the installer" };
    }
    const ran = await runBounded(setprivPath, [...CAPABILITY_DROP_ARGS, "bash", file], env, home, INSTALL_TIMEOUT_MS);
    if (ran.code !== 0) {
      const detail = ran.timedOut
        ? `the installer took longer than ${INSTALL_TIMEOUT_MS / 60_000} minutes`
        : `the installer exited ${ran.code ?? "without a status"}${ran.code === 137 ? " (out of memory?)" : ""}`;
      return { ok: false, reason: "installer", detail: ran.lastLine ? `${detail}: ${ran.lastLine}` : detail };
    }
    return { ok: true };
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
