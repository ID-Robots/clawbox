/**
 * One child-process wrapper for the coding agent's `git` and `gh` calls, and
 * one set of rules for reading what it gives back.
 *
 * WHY THIS FILE EXISTS
 *
 * `code === null` is ambiguous, and the ambiguity is expensive. A child killed
 * by SIGKILL closes with a null code; a child that never started resolves with
 * a null code too. Reading the second meaning into the first told owners to
 * install a `gh` that was already on the box (#518), and — in the git twin of
 * the same wrapper — turned "this folder belongs to another repository, refuse"
 * into `git init` inside somebody else's tracked tree.
 *
 * Two facts settle it, and neither can be recovered from the exit code:
 *
 *   - `spawn` fires only when the process really started. It is the only thing
 *     separating "never ran" from "ran and then something went wrong" — `error`
 *     also fires on a perfectly healthy child whose kill() could not deliver a
 *     signal.
 *   - the spawn errno separates ENOENT (genuinely missing) from EACCES (right
 *     there, wrong mode bits). Collapsing them offers the one remedy that
 *     cannot help.
 *
 * Both callers used to carry their own copy of this. coding-github.ts was
 * fixed; coding-git.ts kept the pre-fix copy. Sharing the wrapper is what stops
 * the next fix landing in one of two identical paths.
 */

import { spawn, type ChildProcess } from "child_process";
import { existsSync } from "fs";
import { StringDecoder } from "string_decoder";
import path from "./runtime-path";

export interface ChildResult {
  /** The exit code, or null when the process was killed or never started. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** The signal that killed it, when one did. */
  signal: NodeJS.Signals | null;
  /** True when OUR timer killed it: the command outlived its budget. */
  timedOut: boolean;
  /** True when the binary could not be started at all. Necessary evidence that
   *  the command is unusable, but NOT sufficient to call it absent — see
   *  startError. */
  startFailed: boolean;
  /** The errno of a failed spawn: ENOENT means genuinely missing, EACCES means
   *  present but not executable. */
  startError: string | null;
}

export interface RunChildOptions {
  cwd?: string;
  timeoutMs: number;
  /** The whole environment the child gets — deliberately built by the caller,
   *  because git and gh need different things and neither needs the server's. */
  env: Record<string, string>;
  /** What stderr reads when the binary never started. */
  notStarted?: string;
  /**
   * Keep only the last N characters of stdout.
   *
   * Absent, stdout is accumulated whole — which is right for every caller that
   * reads a JSON answer or a sha, and wrong for the one that asks GitHub for a
   * workflow log: `gh run view --log-failed` on a failing matrix prints
   * megabytes, and slicing the tail off AFTER the child resolves bounds what is
   * kept without ever bounding what was held. This box is a Jetson with one
   * long-lived web server on it.
   *
   * Characters rather than bytes because that is what is accumulated: the
   * chunks are decoded on arrival, so a byte cap here would be a cap on
   * something this function never holds.
   */
  maxStdoutChars?: number;
  /** Written to the child's stdin, which is then closed. Absent = stdin closed
   *  from the start, exactly as before this option existed. The one consumer
   *  is `gh auth login --with-token`, which reads the credential from stdin so
   *  it never appears in argv. */
  input?: string;
  /** Hand stdout back as the child wrote it, untrimmed: NUL-delimited paths keep their spaces. */
  rawStdout?: boolean;
}

const WORKTREE_SEGMENT = `${path.sep}.clawbox${path.sep}worktrees${path.sep}`;

/**
 * The folder a child actually starts in.
 *
 * A missing cwd makes spawn fail with ENOENT — indistinguishable from a missing
 * binary — and a run's worktree is cleaned up while its PR watcher keeps
 * polling. Every later `gh pr view` then "could not be read from GitHub" until
 * the watcher gives up an hour later. `gh` only needs a checkout with the same
 * remote, so a gone worktree falls back to the repository that owned it. git
 * does NOT get the fallback: `git push origin HEAD:…` from the owning repo
 * would push the wrong HEAD.
 */
export function resolveCwd(bin: string, cwd: string | undefined): string | undefined {
  if (!cwd || bin !== "gh" || existsSync(cwd)) return cwd;
  const at = cwd.indexOf(WORKTREE_SEGMENT);
  if (at > 0) {
    const owner = cwd.slice(0, at);
    if (existsSync(owner)) return owner;
  }
  return cwd;
}

/**
 * Run a command with a deliberate, minimal environment and a hard timeout.
 * Never rejects: every outcome is described in the result.
 */
/**
 * The bare command names runChild may start, resolved through the child's PATH.
 * Every value is a fixed literal, so what is spawned never comes from a caller's
 * data. Shells are deliberately absent: a shell turns an argument back into a
 * command line, which is exactly what runChild exists to avoid.
 */
const ALLOWED_COMMANDS: Readonly<Record<string, string>> = Object.freeze({
  git: "git",
  gh: "gh",
  ffmpeg: "ffmpeg",
  pdftotext: "pdftotext",
  libreoffice: "libreoffice",
  ss: "ss",
});

const SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "csh", "tcsh", "fish", "busybox", "env"]);

/**
 * The executable runChild will actually start for `bin`, or null when it is not
 * one runChild may start: an allowlisted bare command, or an absolute path to a
 * program that is not a shell (an installed helper, the Python interpreter, the
 * running node). Anything else — a relative path, an unknown bare name, a
 * shell, a control character — is refused.
 */
export function resolveBin(bin: string): string | null {
  if (typeof bin !== "string" || bin.length === 0 || /[\0-\x1f\x7f]/.test(bin)) return null;
  if (Object.prototype.hasOwnProperty.call(ALLOWED_COMMANDS, bin)) return ALLOWED_COMMANDS[bin];
  // Plain string checks, not path.*: Turbopack treats path calls on a dynamic
  // value as file references and traces the whole project tree.
  if (!bin.startsWith("/") || bin.split("/").some((seg, i) => i > 0 && (seg === "" || seg === "." || seg === ".."))) return null;
  if (SHELLS.has(bin.slice(bin.lastIndexOf("/") + 1))) return null;
  return bin;
}

/**
 * Run a shell script file (never a command string) under bash. The script must
 * be an absolute path; its arguments reach it as argv, not as shell text.
 */
// A constant, not an inline literal: Turbopack treats spawn("bash", [file]) as
// a reference to `file` and, for a dynamic path, traces the whole project tree.
const SCRIPT_RUNNER: string = "bash";

export function runScript(script: string, args: string[], opts: RunChildOptions): Promise<ChildResult> {
  if (!script.startsWith("/") || /[\0-\x1f\x7f]/.test(script)) {
    return Promise.resolve(refused(opts, "script path refused"));
  }
  // A separate spawn site from runChild's: bash is reachable ONLY from here,
  // with a fixed literal, never from runChild's allowlist.
  return collectChild((stdio) => spawn(/* turbopackIgnore: true */ SCRIPT_RUNNER, ["--", script, ...args], {
    shell: false,
    cwd: opts.cwd,
    env: opts.env as unknown as NodeJS.ProcessEnv,
    stdio,
  }), opts);
}

/** A refused start reads exactly like one that failed to start: EACCES, not ENOENT. */
function refused(opts: RunChildOptions, why: string): ChildResult {
  return { code: null, stdout: "", stderr: opts.notStarted ?? why, signal: null, timedOut: false, startFailed: true, startError: "EACCES" };
}

export function runChild(bin: string, args: string[], opts: RunChildOptions): Promise<ChildResult> {
  const exe = resolveBin(bin);
  if (exe === null) {
    return Promise.resolve(refused(opts, "command not permitted"));
  }
  return collectChild((stdio) => spawn(/* turbopackIgnore: true */ exe, args, {
    shell: false,
    cwd: resolveCwd(bin, opts.cwd),
    // Cast only because this repo's ProcessEnv augmentation insists on
    // NODE_ENV, which neither git nor gh has any use for.
    env: opts.env as unknown as NodeJS.ProcessEnv,
    stdio,
  }), opts);
}

type Stdio = ["ignore" | "pipe", "pipe", "pipe"];

function collectChild(start: (stdio: Stdio) => ChildProcess, opts: RunChildOptions): Promise<ChildResult> {
  return new Promise((resolve) => {
    const child = start([opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"]);
    if (opts.input !== undefined && child.stdin) {
      child.stdin.on("error", () => { /* a child that never read it is its exit code's problem */ });
      child.stdin.end(opts.input);
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs);
    timer.unref();
    // `?.` only because the computed stdio tuple widens the type — slots 1
    // and 2 are always "pipe", so the streams are always there.
    // The tail, when a cap is asked for: an error is at the END of a log, and
    // the slice happens only on the chunks that cross the cap, so a caller
    // with no cap and a caller with a generous one both pay nothing extra.
    const cap = opts.maxStdoutChars;
    // Decoded here, so a character split across two chunks arrives whole (a path in `rawStdout`).
    const decoder = new StringDecoder("utf8");
    child.stdout?.on("data", (c) => {
      stdout += typeof c === "string" ? c : decoder.write(c);
      if (cap !== undefined && stdout.length > cap) stdout = stdout.slice(-cap);
    });
    child.stderr?.on("data", (c) => { stderr += String(c); });
    // `error` is not proof the binary is missing. It also fires on a child that
    // spawned perfectly well and whose kill() could not deliver its signal — so
    // treating every error as "not installed" would reintroduce the exact
    // false-failure this module exists to prevent, on the timeout path of all
    // places.
    let spawned = false;
    child.on("spawn", () => { spawned = true; });
    // A failed spawn emits `error` and THEN `close` with a null code; the first
    // resolve wins, so this is the one place startFailed is set.
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({
        code: null,
        stdout,
        stderr: spawned ? stderr.trim() : (opts.notStarted ?? "could not start"),
        signal: null,
        timedOut,
        startFailed: !spawned,
        startError: spawned ? null : (err?.code ?? null),
      });
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      stdout += decoder.end();
      resolve({ code, stdout: opts.rawStdout ? stdout : stdout.trim(), stderr: stderr.trim(), signal, timedOut, startFailed: false, startError: null });
    });
  });
}

/** True when the command ran but produced no exit code — it was killed, by our
 *  own timer or by something else. It started, so the binary exists. */
export function wasKilled(r: ChildResult): boolean {
  return !r.startFailed && r.code === null;
}

/**
 * True when the result carries NO finding about the world: the command either
 * never started or was cut short. A non-zero exit code is a finding; this is
 * the absence of one, and acting on it is guessing.
 */
export function inconclusive(r: ChildResult): boolean {
  return r.startFailed || wasKilled(r);
}

/**
 * ENOENT is the only errno that means "there is no such file". Anything else —
 * EACCES above all — is a binary that EXISTS and would not run.
 *
 * A spawn error with NO errno is not evidence of absence either. It is the
 * absence of evidence, and this module's whole subject is not confusing the
 * two: the pre-#518 code guessed "missing" from a bare null exit code, and
 * folding `startError === null` in here would have kept that same guess alive
 * one layer down, with the same wrong remedy attached. So: ENOENT, or nothing.
 */
export function startedMissing(r: ChildResult): boolean {
  return r.startFailed && r.startError === "ENOENT";
}

/**
 * What to say about a binary that would not start, claiming exactly as much as
 * the errno supports and no more.
 *
 * Three cases, three different remedies, and the third one names both because
 * an unrecognised errno tells us only that the command did not run. Naming a
 * single remedy there would be a guess — and the guess this code used to make
 * was "go and install it".
 */
export function startFailureDetail(r: ChildResult, name: string): string {
  if (r.startError === "ENOENT") return `${name} is not installed on this ClawBox.`;
  if (r.startError === "EACCES" || r.startError === "EPERM") {
    return `${name} is on this ClawBox but would not start (${r.startError}). Check its permissions.`;
  }
  return `${name} would not start${r.startError ? ` (${r.startError})` : ""}. Check that it is installed and that it can be executed.`;
}

/**
 * What to tell the owner about a call that was cut short. Never mentions
 * installing anything: the binary demonstrably ran. Never blank either — a
 * SIGKILLed child writes no stderr, so a `(stderr || stdout)` detail for a
 * killed call was the empty string, and the surfaces that render
 * `detail ?? reason` showed the owner a failure with nothing in it.
 */
export function killedDetail(
  r: ChildResult,
  what: string,
  advice = "Check this ClawBox's network connection and try again.",
): string {
  const how = r.timedOut ? "timed out" : `was stopped before it finished${r.signal ? ` (${r.signal})` : ""}`;
  return `${what} ${how}. ${advice}`;
}

/**
 * The detail for ANY failed call, killed or not. The rule the residuals kept
 * breaking in one branch at a time: read the published evidence, never the
 * exit code alone, and never hand back an empty string.
 */
export function failureDetail(r: ChildResult, what: string, advice = "Try again."): string {
  // A failed spawn was never "stopped before it finished" — it never began.
  if (r.startFailed) return `${what} could not be started (${r.startError ?? "unknown error"}). ${advice}`;
  if (wasKilled(r)) return killedDetail(r, what, advice);
  return (r.stderr || r.stdout || `${what} failed.`).slice(0, 400);
}
