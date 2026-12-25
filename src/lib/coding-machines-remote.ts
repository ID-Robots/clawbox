/**
 * Coding Agent "Machines" (TASK-3655): REMOTE EXECUTION — a coding team's
 * worker or reviewer run on the machine its placement chose
 * (coding-machines-placement.ts), the box staying the coordinator.
 *
 * THE SHAPE. The local worktree is still made: the runner's own checks and
 * the team's reads of it need it, and it is where the work lands. Before the
 * start (`sendCheckout`) the machine is acquired (coding-machines.ts), the
 * checkout's branch is bundled, sent over SSH's stdin and cloned into a fresh
 * workspace under the SSH user's home — `~/clawbox-work/<name>`, the name
 * built from the team and the checkout and REBUILT from an alphabet. The run's
 * process on the box is `ssh` (`prepareRemoteSpawn` on the async path, the
 * spawn itself in coding-agent.ts) with the run's own stdio, so the log tail,
 * the progress, the idle watchdog and the exit handling are the local run's.
 * After its exit (`closeCheckout`) the box kills what is left of it there,
 * commits its leftovers as the box, bundles base..HEAD back, fetches it into
 * the LOCAL worker branch and fast-forwards the worktree — the team's merge
 * follows unchanged — then wipes that one workspace and releases the machine.
 *
 * CREDENTIALS travel for one run only, by environment over SSH: the first
 * lines on the remote command's stdin are `NAME=value` lines, read and
 * exported by a fixed `sh -c` bootstrap, which then execs `claude` — and
 * claude reads the rest of stdin, the task. Never in argv (ps shows it), never
 * on the remote disk, never in a log: the box registers each value for
 * redaction (secret-redact.ts) before the child exists.
 *
 * WHAT IS NEVER TRUSTED: a path the remote printed. Every path this module
 * deletes is one it built — `$HOME/clawbox-work/<name>` with `<name>` checked
 * on both ends — and the one process it kills is the PID its own bootstrap
 * saved, checked through /proc to be the run's (never signalled without /proc).
 */
import crypto from "crypto";
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import path, { untraced } from "@/lib/runtime-path";
import { get as configGet } from "@/lib/config-store";
import { processStore } from "@/lib/process-store";
import { acquireMachine, getMachine, releaseMachine, sshCommand, shellQuote, type SshCommand } from "@/lib/coding-machines";
import { ec2Holds, ec2KeepWork } from "@/lib/coding-machines-ec2";
import { placedMachineFrom, type PlacedMachine, type PlacementNote } from "@/lib/coding-machines-placement";
import type { SshTarget } from "@/lib/coding-machines-shape";
import { GENERATED_ARTIFACT_EXCLUDES, gitIn } from "@/lib/coding-team-worktree";
import { resolveCodingGitIdentity } from "@/lib/coding-git-identity";

/** The folder under the SSH user's home that holds every workspace. */
export const REMOTE_WORK_DIR = "clawbox-work";

/**
 * The exit that says the MACHINE was lost, not the work: ssh's own failure
 * (connection refused, keep-alive gone), and the bootstrap's when the
 * workspace or Claude Code is not there.
 */
export const REMOTE_LOST_EXIT = 255;

/** Said by a remote run whose connection could not be prepared — what `remoteRunLost` reads off a record that never started. */
export const REMOTE_NOT_READY = "its coding machine could not be reached";

/** The ClawBox AI proxy scripts/claude-ds uses when CLAWBOX_AI_PROXY_URL is not set. */
const CLAWBOX_AI_DEFAULT_PROXY_URL = "https://clawbox.com/api/ai";

/** A machine loss re-offers the task at most this many times: one more machine, then the box. */
export const MAX_MACHINE_LOSSES = 2;

const SEND_TIMEOUT_MS = 10 * 60_000;
const HARVEST_TIMEOUT_MS = 5 * 60_000;
const WIPE_TIMEOUT_MS = 2 * 60_000;
const MAX_OUTPUT_CHARS = 16 * 1024;

const NAME_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-";
const WORKSPACE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,94}[a-z0-9])?$/;
const BRANCH_RE = /^clawbox\/[a-z0-9][a-z0-9-]{0,120}$/;
const COMMIT_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// ── names ──────────────────────────────────────────────────────────────────

function rebuilt(raw: string): string | null {
  let out = "";
  for (const ch of raw) {
    const at = NAME_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    out += NAME_ALPHABET[at];
  }
  return out;
}

/**
 * The workspace a team's checkout gets on a machine: `<team>-<checkout folder>`
 * (`team-ab12cd34-t3-1`, `team-ab12cd34-review-t3-1`), each half rebuilt from
 * the alphabet. Derived from the run record alone (its team and its folder),
 * so a web server that restarted mid-run finds the same one. Null for anything
 * that is not such a pair.
 */
export function remoteWorkspaceName(teamId: unknown, checkoutPath: unknown): string | null {
  if (typeof teamId !== "string" || typeof checkoutPath !== "string" || !checkoutPath) return null;
  const team = rebuilt(teamId);
  const folder = rebuilt(path.basename(checkoutPath));
  if (!team || !folder) return null;
  const name = `${team}-${folder}`;
  return WORKSPACE_NAME_RE.test(name) ? name : null;
}

/** Who holds the machine while a workspace is on it (`acquireMachine`). */
export function remoteHolder(name: string): string {
  return `coding-team:${name}`;
}

// ── what a remote run gets ─────────────────────────────────────────────────

/** The credential a run's provider needs, as it travels: an Anthropic key or OAuth token, or the ClawBox AI proxy and its token. */
export type RemoteCredential =
  | { kind: "api_key"; secret: string }
  | { kind: "oauth"; secret: string }
  | { kind: "proxy"; baseUrl: string; token: string };

/**
 * The environment block of one remote run — what scripts/claude-ds exports for
 * the same provider: `ANTHROPIC_API_KEY` | `CLAUDE_CODE_OAUTH_TOKEN` | the proxy
 * base and `ANTHROPIC_AUTH_TOKEN`, the model slots, the effort pin (ultracode
 * travels as the `--effort` flag), and `pass` — the run's commit identity and
 * the owner's injected secrets, as the box's own environment carried them. The
 * box's values are set last, so nothing in `pass` stands in for them.
 */
export function remoteRunEnv(input: {
  credential: RemoteCredential;
  model: string;
  smallModel?: string | null;
  effort?: string | null;
  pass?: Record<string, string> | null;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.pass ?? {})) env[name] = value;
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  env.NO_COLOR = "1";
  env.TERM = "dumb";
  if (input.effort && input.effort !== "ultracode") env.CLAUDE_CODE_EFFORT_LEVEL = input.effort;
  env.ANTHROPIC_MODEL = input.model;
  const c = input.credential;
  if (c.kind === "api_key") env.ANTHROPIC_API_KEY = c.secret;
  else if (c.kind === "oauth") env.CLAUDE_CODE_OAUTH_TOKEN = c.secret;
  else {
    const base = `${c.baseUrl.replace(/\/+$/, "")}/anthropic`;
    env.ANTHROPIC_BASE_URL = base;
    env.CLAUDE_CODE_API_BASE_URL = base;
    env.ANTHROPIC_AUTH_TOKEN = c.token;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = input.model;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = input.model;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = input.smallModel || input.model;
  }
  return env;
}

/**
 * The block as the bootstrap reads it: one `NAME=value` line each, then an
 * empty line. A value with a line end in it (a PEM key the owner stored) goes
 * as `\NAME=` and the value with `\` written `\\`, LF `\n` and CR `\r`, which
 * the bootstrap turns back with printf's %b — whole, still never in argv or a
 * file. A name that is not one, or a value with a NUL (no environment can hold
 * one), is left out rather than mangled.
 */
export function envBlock(env: Record<string, string>): string {
  const lines: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (!ENV_NAME_RE.test(name) || typeof value !== "string" || value.includes("\0")) continue;
    if (/[\r\n]/.test(value)) lines.push(`\\${name}=${value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}`);
    else lines.push(`${name}=${value}`);
  }
  return `${lines.join("\n")}${lines.length ? "\n" : ""}\n`;
}

// ── the remote scripts (fixed text: every variable part is an argument) ────

/** Reads the env block off stdin and exports it; an inherited credential is dropped first (the wrapper's rule). */
const ENV_PROLOGUE = [
  "unset ANTHROPIC_API_KEY ANTHROPIC_OAUTH_TOKEN ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN ANTHROPIC_BASE_URL CLAUDE_CODE_API_BASE_URL CLAUDE_CODE_EFFORT_LEVEL",
  "while IFS= read -r l; do",
  "  [ -n \"$l\" ] || break",
  // `\NAME=…`: a value with line ends, escaped (envBlock). The x keeps a trailing line end from $(…).
  "  case \"$l\" in",
  "    '\\'[A-Za-z_]*=*) l=${l#?}; v=$(printf '%bx' \"${l#*=}\"); export \"${l%%=*}=${v%x}\" ;;",
  "    [A-Za-z_]*=*) export \"$l\" ;;",
  "  esac",
  "done",
].join("\n");

const NAME_CHECK = "case \"$1\" in ''|-*|*[!a-z0-9-]*) exit 2 ;; esac";

/**
 * Ends the run's processes there: each carries `CBM_RUN=<workspace>` in its
 * environment (RUN_SCRIPT exports it for the harness; every process it starts
 * inherits it) — never a name, never a PID the remote printed, and a process
 * without the marker is never signalled, wherever it works. The PID the
 * bootstrap saved first, and its group (the SSH session's) when it leads one;
 * then every other marked process of this user, wherever it works now — a
 * build or a dev server the harness left running, one that moved to /tmp —
 * looked for again after each round, so one started while the others were
 * ended is ended too.
 *
 * Returns non-zero, and keeps the saved PID for the next try, when a process is
 * still there after the KILL — or when the saved one is still there and /proc
 * will not say whose it is (or there is no /proc): it may be the run's, so
 * nothing goes on — and it may be another's, so it is never signalled.
 */
const STOP_RUN = [
  "stop_run() {",
  "  f=\"$ws/pid\"; m=\"CBM_RUN=${ws##*/}\"",
  "  p=$(cat \"$f\" 2>/dev/null) || p=",
  "  case \"$p\" in *[!0-9]*) p= ;; esac",
  "  if [ -n \"$p\" ] && [ -d /proc/self ]; then",
  "    if run_alive \"$p\"; then",
  "      run_ours \"/proc/$p\"; o=$?",
  "      if [ \"$o\" = 2 ]; then run_alive \"$p\" && return 1; p=",
  "      elif [ \"$o\" != 0 ]; then p=; fi",
  "    else",
  "      p=",
  "    fi",
  // No /proc (a BSD or macOS host): whose the saved PID is cannot be told, so it is never signalled.
  "  elif [ -n \"$p\" ]; then",
  "    run_alive \"$p\" && return 1; p=",
  "  fi",
  "  if [ -n \"$p\" ]; then",
  "    kill -TERM -- \"-$p\" 2>/dev/null || kill -TERM \"$p\" 2>/dev/null",
  "    run_gone 10 \"$p\" || { kill -KILL -- \"-$p\" 2>/dev/null || kill -KILL \"$p\" 2>/dev/null; run_gone 5 \"$p\" || return 1; }",
  "  fi",
  "  if [ -d /proc/self ]; then",
  "    k=0",
  "    while l=$(run_left); [ -n \"$l\" ]; do",
  "      [ \"$k\" -lt 5 ] || return 1",
  "      kill -TERM $l 2>/dev/null",
  "      run_gone 10 $l || { kill -KILL $l 2>/dev/null; run_gone 5 $l || return 1; }",
  "      k=$((k+1))",
  "    done",
  "  fi",
  "  rm -f \"$f\"",
  "}",
  // A zombie is gone: it holds no files and writes nothing.
  "run_alive() {",
  "  kill -0 \"$1\" 2>/dev/null || return 1",
  "  [ -r \"/proc/$1/stat\" ] || return 0",
  "  s=$(sed -n 's/.*) \\(.\\) .*/\\1/p' \"/proc/$1/stat\" 2>/dev/null)",
  "  [ \"$s\" != Z ]",
  "}",
  // $1 seconds, then PIDs: 0 as soon as none of them is alive.
  "run_gone() {",
  "  w=$1; shift; i=0",
  "  while :; do",
  "    a=; for q in \"$@\"; do run_alive \"$q\" && a=1; done",
  "    [ -n \"$a\" ] || return 0",
  "    [ \"$i\" -lt \"$w\" ] || return 1",
  "    sleep 1; i=$((i+1))",
  "  done",
  "}",
  // $1 a /proc/<pid> folder: 0 a process of this user carrying the run's marker ($m),
  // 2 one of this user whose environment cannot be read, 1 any other.
  "run_ours() {",
  "  [ -O \"$1\" ] || return 1",
  // Grouped, so the shell's own word on a file it cannot open goes nowhere either.
  "  e=$({ tr '\\0' '\\n' < \"$1/environ\"; } 2>/dev/null) || return 2",
  "  printf '%s\\n' \"$e\" | grep -qxF \"$m\"",
  "}",
  // Every process but this script that carries the run's marker.
  "run_left() {",
  "  for d in /proc/[0-9]*; do",
  "    q=${d#/proc/}",
  "    [ \"$q\" = \"$$\" ] && continue",
  "    run_ours \"$d\" && echo \"$q\"",
  "  done",
  "}",
].join("\n");

/** $1 workspace, $2 branch, then the exclude patterns. The bundle arrives on stdin. */
export const CLONE_SCRIPT = [
  "set -e",
  "umask 077",
  NAME_CHECK,
  "base=\"$HOME/" + REMOTE_WORK_DIR + "\"; ws=\"$base/$1\"; b=\"$2\"; shift 2",
  "mkdir -p \"$base\"",
  "rm -rf \"$ws\"",
  "mkdir \"$ws\"",
  "cat > \"$ws/in.bundle\"",
  "git clone -q -b \"$b\" \"$ws/in.bundle\" \"$ws/repo\" >/dev/null 2>&1",
  "rm -f \"$ws/in.bundle\"",
  "git -C \"$ws/repo\" remote remove origin >/dev/null 2>&1 || true",
  "for p in \"$@\"; do printf '%s\\n' \"$p\" >> \"$ws/repo/.git/info/exclude\"; done",
  "echo CBM:sent",
].join("\n");

/**
 * The run itself: $1 workspace, then `claude` and its arguments. The env block
 * first (stdin), then into the workspace, the PID saved beside it, and exec —
 * so the saved PID IS Claude Code's. A workspace or a `claude` that is not
 * there exits 255: the machine could not take the run.
 *
 * An earlier run's process still working in this workspace — a run paused and
 * resumed, or continued on another account, whose SSH client ended while the
 * harness there went on — is ended first (STOP_RUN, the same checks as the
 * harvest's): two harnesses never write one checkout. One that will not end
 * exits 255 too, and nothing is started.
 */
export const RUN_SCRIPT = [
  ENV_PROLOGUE,
  "case \"$1\" in ''|-*|*[!a-z0-9-]*) exit 255 ;; esac",
  "ws=\"$HOME/" + REMOTE_WORK_DIR + "/$1\"; shift",
  "[ -d \"$ws/repo\" ] || exit 255",
  "PATH=\"$HOME/.local/bin:$PATH\"; export PATH",
  "command -v \"$1\" >/dev/null 2>&1 || exit 255",
  STOP_RUN,
  "stop_run || exit 255",
  "cd \"$ws/repo\" 2>/dev/null || exit 255",
  // The run's marker, inherited by every process it starts: stop_run finds them by it.
  "CBM_RUN=\"${ws##*/}\"; export CBM_RUN",
  "echo \"$$\" > \"$ws/pid\"",
  "exec \"$@\"",
].join("\n");

/**
 * After the run: $1 workspace, $2 the commit it started from, $3 the message.
 * What is left of the run is ended, its leftovers committed as the box (the
 * identity comes in the env block), and base..HEAD written to stdout as a
 * bundle — nothing when it made no commit. A process of the run that will not
 * end (STOP_RUN) exits 6 before anything is committed: the workspace is kept.
 */
export const HARVEST_SCRIPT = [
  ENV_PROLOGUE,
  NAME_CHECK,
  "case \"$2\" in ''|*[!0-9a-f]*) exit 2 ;; esac",
  "ws=\"$HOME/" + REMOTE_WORK_DIR + "/$1\"",
  STOP_RUN,
  "stop_run || exit 6",
  "cd \"$ws/repo\" 2>/dev/null || exit 3",
  "git add -A >/dev/null 2>&1 || exit 4",
  "if ! git diff --cached --quiet >/dev/null 2>&1; then git commit -q --no-verify -m \"$3\" >/dev/null 2>&1 || exit 4; fi",
  // A base only the box has (the attempt's branch went on there, and into the team's): everything, and the box's git takes what it lacks.
  "r=\"$2..HEAD\"; git cat-file -e \"$2^{commit}\" 2>/dev/null || r=HEAD",
  "n=$(git rev-list --count \"$r\" 2>/dev/null) || exit 5",
  "[ \"$n\" -gt 0 ] 2>/dev/null || exit 0",
  "exec git bundle create - \"$r\" 2>/dev/null",
].join("\n");

/** $1 workspace: what is left of the run is ended and the workspace removed — never while a process of it is still there (exit 6). */
export const WIPE_SCRIPT = [
  NAME_CHECK,
  "ws=\"$HOME/" + REMOTE_WORK_DIR + "/$1\"",
  STOP_RUN,
  "stop_run || exit 6",
  "rm -rf \"$ws\" && echo CBM:wiped",
].join("\n");

/** $1 workspace: what is left of the run is ended (a pause) — the workspace and its work stay, for the run's Resume; exit 6 while a process of it is still there. */
export const STOP_SCRIPT = [
  NAME_CHECK,
  "ws=\"$HOME/" + REMOTE_WORK_DIR + "/$1\"",
  STOP_RUN,
  "stop_run || exit 6",
  "echo CBM:stopped",
].join("\n");

// ── state ──────────────────────────────────────────────────────────────────

/** A prepared connection for one run's spawn: ssh with the machine's key and pinned host key, the command word still to come. */
interface RemoteSpawnPrep {
  name: string;
  bin: string;
  /** ssh's argv up to (not including) the remote command word. */
  prefix: string[];
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
  /** The ClawBox AI proxy and token a `clawbox-ai` run is handed (read on the async path; the spawn is synchronous). */
  proxy: { baseUrl: string; token: string } | null;
}

interface RemoteState {
  /** workspace name → the machine it is on and how it was reached when sent; `kept`: on an EC2 instance that keeps its work not brought back. */
  targets: Map<string, { machineId: string; holder: string; target: SshTarget; kept?: true }>;
  /** run id → its prepared spawn. */
  spawns: Map<string, RemoteSpawnPrep>;
  /** Workspaces closed (wiped, released): no spawn is prepared into one — a later Resume of its run would hold the machine for nothing. */
  closed: Set<string>;
  /** workspace name → the spawn preparations under way there, which its close waits for (prepareRemoteSpawn). */
  preparing?: Map<string, Set<Promise<void>>>;
  /** workspace name → a pause's stop under way there, which a spawn there waits for (stopRemoteRun). */
  stopping?: Map<string, Promise<void>>;
}

const state = processStore<RemoteState>("coding-machines-remote", () => ({ targets: new Map(), spawns: new Map(), closed: new Set() }));

// ── processes ──────────────────────────────────────────────────────────────

interface SshRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  spawnFailed: boolean;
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

/**
 * One ssh command with a deadline: stdin from a file or a string, stdout to a
 * file or kept (bounded). Its own process group, so the deadline ends it all.
 */
function runSsh(cmd: SshCommand, opts: { stdinFile?: string; input?: string; stdoutFile?: string; timeoutMs: number }): Promise<SshRun> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let child: ChildProcess | undefined;
    const fds: number[] = [];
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
    }, opts.timeoutMs);
    timer.unref?.();
    try {
      const stdinFd = opts.stdinFile ? fs.openSync(opts.stdinFile, "r") : null;
      if (stdinFd !== null) fds.push(stdinFd);
      const stdoutFd = opts.stdoutFile ? fs.openSync(opts.stdoutFile, "w", 0o600) : null;
      if (stdoutFd !== null) fds.push(stdoutFd);
      child = spawn(cmd.bin, cmd.argv, {
        env: cmd.env,
        detached: process.platform !== "win32",
        stdio: [stdinFd ?? "pipe", stdoutFd ?? "pipe", "pipe"],
      });
    } catch {
      finish(null, true);
      return;
    } finally {
      // spawn dup'd them into the child (or there is none).
      for (const fd of fds) {
        try {
          fs.closeSync(fd);
        } catch {
          // already closed
        }
      }
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_OUTPUT_CHARS) stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    if (child.stdin) {
      child.stdin.on("error", () => { /* a command that never read it says so by its exit */ });
      child.stdin.end(opts.input ?? "");
    }
    child.on("error", (err: NodeJS.ErrnoException) => finish(null, err?.code === "ENOENT"));
    child.on("close", (code: number | null) => finish(code));
  });
}

async function overSsh(target: SshTarget, remoteArgv: string[], opts: { stdinFile?: string; input?: string; stdoutFile?: string; timeoutMs: number }): Promise<SshRun> {
  let cmd: SshCommand;
  try {
    cmd = await sshCommand(target, remoteArgv);
  } catch {
    return { code: null, stdout: "", stderr: "", timedOut: false, spawnFailed: true };
  }
  try {
    return await runSsh(cmd, opts);
  } finally {
    cmd.cleanup();
  }
}

/** A file beside the checkout (on the project's own disk, never a RAM /tmp) for a bundle on its way. */
function bundleFile(checkoutPath: string, kind: "out" | "in"): string {
  return untraced(`${checkoutPath}.${kind}.${crypto.randomBytes(4).toString("hex")}.bundle`);
}

function removeFile(file: string): void {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // nothing more to do about it
  }
}

/** Why a machine could not take a checkout, as a placement note. */
function noteFor(reason: string): PlacementNote {
  if (reason === "busy") return "machine_busy";
  if (reason === "not_found") return "machine_missing";
  if (reason === "budget_capped") return "budget_capped";
  return "machine_lost";
}

// ── send ───────────────────────────────────────────────────────────────────

export type SendResult = { ok: true; name: string } | { ok: false; note: PlacementNote; detail: string };

/**
 * Acquire the machine and put the checkout's branch on it, cloned into a fresh
 * workspace. Nothing is left behind on a refusal: the workspace is wiped and
 * the machine released. `mayLeave` is asked last, right before the branch
 * leaves the box: acquiring can take minutes (an EC2 start), and what the
 * caller decided on may have changed meanwhile.
 */
export async function sendCheckout(input: { machine: PlacedMachine; teamId: string; checkout: { path: string; branch: string } }, mayLeave: () => Promise<boolean> = async () => true): Promise<SendResult> {
  const machine = placedMachineFrom(input.machine);
  const name = remoteWorkspaceName(input.teamId, input.checkout.path);
  if (!machine || !name || !BRANCH_RE.test(input.checkout.branch)) return { ok: false, note: "not_remote_capable", detail: "this checkout cannot be named on a machine" };
  const holder = remoteHolder(name);
  const acquired = await acquireMachine(machine.id, holder);
  if (!acquired.ok) return { ok: false, note: noteFor(acquired.reason), detail: acquired.reason };
  const file = bundleFile(input.checkout.path, "out");
  let sent = false;
  try {
    const bundled = await gitIn(input.checkout.path, ["bundle", "create", file, `refs/heads/${input.checkout.branch}`]);
    if (bundled.code !== 0) return { ok: false, note: "machine_lost", detail: "the branch could not be bundled" };
    if (!(await mayLeave())) return { ok: false, note: "not_remote_capable", detail: "this run may no longer leave the box" };
    const result = await overSsh(acquired.target, ["sh", "-c", CLONE_SCRIPT, "clawbox-clone", name, input.checkout.branch, "/.clawbox/", ...GENERATED_ARTIFACT_EXCLUDES], { stdinFile: file, timeoutMs: SEND_TIMEOUT_MS });
    if (result.code !== 0 || !result.stdout.includes("CBM:sent")) {
      return { ok: false, note: "machine_lost", detail: result.timedOut ? "sending the branch timed out" : "the machine did not take the branch" };
    }
    state.targets.set(name, { machineId: machine.id, holder, target: acquired.target });
    state.closed.delete(name);
    sent = true;
    return { ok: true, name };
  } finally {
    removeFile(file);
    if (!sent) {
      await overSsh(acquired.target, ["sh", "-c", WIPE_SCRIPT, "clawbox-wipe", name], { timeoutMs: WIPE_TIMEOUT_MS }).catch(() => null);
      await releaseMachine(machine.id, holder).catch(() => false);
    }
  }
}

/**
 * How a workspace's machine is reached now: as it was when the checkout was
 * sent, or — after a restart of the web server — an SSH host asked again under
 * the same holder. An EC2 machine is re-acquired only for a workspace whose
 * instance was kept with its work (closeCheckout) or is still held for it, as
 * the box wrote it before a restart (ec2Holds): its holder is handed that
 * instance or nothing. Any other could start one that never held the workspace.
 */
async function targetFor(machineId: string, name: string): Promise<SshTarget | null> {
  const known = state.targets.get(name);
  if (known && known.machineId === machineId && !known.kept) return known.target;
  const machine = await getMachine(machineId).catch(() => null);
  if (!machine || (machine.kind !== "ssh" && !(known?.kept && known.machineId === machine.id) && !ec2Holds(machine.id, remoteHolder(name)))) return null;
  const acquired = await acquireMachine(machine.id, remoteHolder(name), machine.kind === "ec2");
  if (!acquired.ok) return null;
  state.targets.set(name, { machineId: machine.id, holder: remoteHolder(name), target: acquired.target });
  return acquired.target;
}

// ── the spawn ──────────────────────────────────────────────────────────────

/** What the spawn reads of a run record. */
export interface RemoteRunRef {
  id: string;
  machine?: PlacedMachine | null;
  team?: { id: string } | null;
  directory: string;
  provider: string;
}

/**
 * Get a remote run's connection ready for its spawn — on the async path, as
 * prepareRunSecrets is: the machine's key in its private temp folder, the
 * pinned host key, the ClawBox AI token when the run is on it. Leaves nothing
 * prepared when that cannot be done; the spawn then refuses (REMOTE_NOT_READY)
 * rather than ever running the run on the box in a stale worktree.
 */
export async function prepareRemoteSpawn(run: RemoteRunRef): Promise<void> {
  forgetRemoteSpawn(run.id);
  const machine = placedMachineFrom(run.machine);
  const name = machine ? remoteWorkspaceName(run.team?.id, run.directory) : null;
  if (!machine || !name || state.closed.has(name)) return;
  // Waited for by the workspace's close (closeCheckout): a claim this takes
  // after the close began is then released by it, never left behind.
  let done!: () => void;
  const pending = new Promise<void>((resolve) => {
    done = resolve;
  });
  const preparing = (state.preparing ??= new Map());
  const here = preparing.get(name) ?? new Set<Promise<void>>();
  here.add(pending);
  preparing.set(name, here);
  try {
    // A pause's stop still ending the run's processes there: a harness started
    // now would carry the same marker, and be ended by it.
    await state.stopping?.get(name);
    const target = await targetFor(machine.id, name);
    if (!target) return;
    let proxy: RemoteSpawnPrep["proxy"] = null;
    if (run.provider === "clawbox-ai") {
      // Where scripts/claude-ds reads them: the box's token, and its proxy (an override, else the default).
      const raw = await configGet("clawai_token");
      const token = typeof raw === "string" ? raw.trim() : "";
      if (!token) return;
      const baseUrl = process.env.CLAWBOX_AI_PROXY_URL?.trim() || CLAWBOX_AI_DEFAULT_PROXY_URL;
      // scripts/claude-ds's require_private_url, which a remote run does not pass
      // through — and stricter: the token is used ON THE MACHINE, whose
      // loopback is not this box's, so HTTPS only.
      let https = false;
      try {
        https = new URL(baseUrl).protocol === "https:";
      } catch {
        // not a URL: refused below
      }
      if (!https) {
        console.warn("[coding-machines] refusing to send the ClawBox AI token to a non-HTTPS CLAWBOX_AI_PROXY_URL");
        return;
      }
      proxy = { baseUrl, token };
    }
    const cmd = await sshCommand(target, ["true"], { connectTimeoutSeconds: 20 });
    // sshCommand's argv ends with the host and then the command word. A
    // workspace closed while this was prepared (its run ended) gets no spawn:
    // its key folder and token would outlive the run.
    if (cmd.argv[cmd.argv.length - 1] !== "true" || state.closed.has(name)) {
      cmd.cleanup();
      return;
    }
    state.spawns.set(run.id, { name, bin: cmd.bin, prefix: cmd.argv.slice(0, -1), env: cmd.env, cleanup: cmd.cleanup, proxy });
  } catch {
    forgetRemoteSpawn(run.id);
  } finally {
    here.delete(pending);
    if (!here.size && preparing.get(name) === here) preparing.delete(name);
    done();
  }
}

/** The prepared connection of a run, or null (synchronous: the spawn's). */
export function remoteSpawnOf(runId: string): { name: string; proxy: { baseUrl: string; token: string } | null } | null {
  const prep = state.spawns.get(runId);
  return prep ? { name: prep.name, proxy: prep.proxy } : null;
}

/** The ssh process of a run's spawn: `sh -c RUN_SCRIPT` with the workspace and the claude argv, every word quoted. */
export function remoteSpawnCommand(runId: string, claudeArgs: readonly string[]): { bin: string; argv: string[]; env: NodeJS.ProcessEnv } | null {
  const prep = state.spawns.get(runId);
  if (!prep) return null;
  const remote = ["sh", "-c", RUN_SCRIPT, "clawbox-run", prep.name, "claude", ...claudeArgs];
  return { bin: prep.bin, argv: [...prep.prefix, remote.map(shellQuote).join(" ")], env: prep.env };
}

/** The connection goes: its key folder removed. Safe to call for any run. */
export function forgetRemoteSpawn(runId: string): void {
  const prep = state.spawns.get(runId);
  if (!prep) return;
  state.spawns.delete(runId);
  prep.cleanup();
}

/**
 * A run on a machine paused: ending its `ssh` on the box alone leaves the
 * harness there free to go on working, so its processes there are ended
 * (STOP_SCRIPT) over a connection of their own — named from the run's record
 * when its prepared connection went with a restart of the web server. A spawn
 * into the same workspace waits for it (prepareRemoteSpawn): a Resume right
 * after is never ended by the pause's own stop. Answers whether they are gone —
 * false when the workspace cannot be named, the machine could not be reached
 * or a process of it would not end.
 */
export async function stopRemoteRun(run: RemoteRunRef): Promise<boolean> {
  const machine = placedMachineFrom(run.machine);
  const name = state.spawns.get(run.id)?.name ?? (machine ? remoteWorkspaceName(run.team?.id, run.directory) : null);
  if (!machine || !name) return false;
  // Closed: its harvest or wipe ends what is left of the run there (STOP_RUN).
  if (state.closed.has(name)) return true;
  let done!: () => void;
  const stopping = (state.stopping ??= new Map());
  const pending = new Promise<void>((resolve) => {
    done = resolve;
  });
  stopping.set(name, pending);
  try {
    const target = await targetFor(machine.id, name).catch(() => null);
    if (!target) return false;
    const stopped = await overSsh(target, ["sh", "-c", STOP_SCRIPT, "clawbox-stop", name], { timeoutMs: WIPE_TIMEOUT_MS }).catch(() => null);
    return stopped?.code === 0 && stopped.stdout.includes("CBM:stopped");
  } finally {
    if (stopping.get(name) === pending) stopping.delete(name);
    done();
  }
}

/**
 * The run's own argv, as it makes sense on the machine: what names a box path
 * goes (`--mcp-config`, `--settings`, `--add-dir`), the brief gets the remote
 * note, and the tool rules are the ones given (`tail`) — the box's file deny
 * rules and its own MCP tools are about the box.
 */
export function remoteClaudeArgs(localArgs: readonly string[], tail: { allowed: readonly string[]; disallowed: readonly string[] }, brief: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < localArgs.length; i++) {
    const arg = localArgs[i];
    // The box's lists are skipped, not the rest: a flag after them still goes.
    if (arg === "--allowedTools" || arg === "--disallowedTools") {
      while (i + 1 < localArgs.length && !localArgs[i + 1].startsWith("--")) i += 1;
      continue;
    }
    if (arg === "--mcp-config" || arg === "--settings" || arg === "--add-dir") {
      i += 1;
      continue;
    }
    if (arg === "--append-system-prompt" && i + 1 < localArgs.length) {
      out.push(arg, `${localArgs[i + 1]}\n\n${brief}`);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  out.push("--allowedTools", ...tail.allowed, "--disallowedTools", ...tail.disallowed);
  return out;
}

/** What a remote run is told about where it is, after the box's own brief. */
export const REMOTE_RUN_BRIEF =
  "THIS RUN IS ON A CODING MACHINE, NOT ON THE CLAWBOX: the folder you start in is a fresh clone of your branch on that machine. "
  + "The ClawBox's own tools are not here — no team_message or other ClawBox MCP tool, no browser or media tools, no evidence or inputs folder and no CLAWBOX_ variable (ignore any such path or tool named above), and no shared node_modules: install what the project needs yourself. "
  + "Commit your work on this branch with git; when you finish, the box brings your commits back and commits anything you left uncommitted. Your final message is your report.";

// ── after the run ──────────────────────────────────────────────────────────

/**
 * The machine was LOST under this run, rather than the work failing: ssh's
 * own exit (or the bootstrap's: no workspace, no Claude Code), or a spawn
 * whose connection could not be prepared. A run that completed or was stopped
 * is never one.
 */
export function remoteRunLost(run: { machine?: unknown; status?: string; exitCode?: number | null; error?: string | null }): boolean {
  if (!placedMachineFrom(run.machine)) return false;
  if (run.status === "completed" || run.status === "stopped") return false;
  return run.exitCode === REMOTE_LOST_EXIT || (typeof run.error === "string" && run.error.includes(REMOTE_NOT_READY));
}

export interface CloseResult {
  /** The machine answered the bring-back (or none was asked for). */
  reached: boolean;
  /** Commits brought onto the local branch. */
  commits: number;
  /** Why the work could not all come back, in a line — never what the remote printed. */
  detail: string | null;
  /** Of a kept workspace (fetchKeptCheckout): the branch its commits landed on. */
  branch?: string;
}

/** Where a kept workspace's commits go home to once its worktree is gone: the project's repository, and a commit of the attempt's branch the machine has too. */
interface KeptHome {
  repo: string;
  base: string;
}

/**
 * The end of a checkout on a machine, whatever became of its run — finished,
 * failed, stopped, dropped: what is left of the run is killed there, and for a
 * worker (`bringBack`) its leftovers are committed as the box, base..HEAD comes
 * back as a bundle, is fetched into the LOCAL branch and the worktree is
 * fast-forwarded. Then the workspace is wiped — unless that bring-back failed:
 * then it is kept, so work that lives only there is not lost (on EC2 its
 * instance is kept with it, `ec2KeepWork`, and so is the way to it, for a
 * later harvest; the result says "kept: work not brought back") — and,
 * always, the machine released, and the run's connection goes.
 */
export async function closeCheckout(input: {
  machine: PlacedMachine;
  teamId: string;
  checkout: { path: string; branch?: string | null };
  bringBack: boolean;
  message?: string;
  runIds?: readonly string[];
  /** Set by fetchKeptCheckout: `checkout.path` only names the workspace, and there is no worktree at it. */
  kept?: KeptHome;
}): Promise<CloseResult> {
  const machine = placedMachineFrom(input.machine);
  const name = remoteWorkspaceName(input.teamId, input.checkout.path);
  if (!machine || !name) {
    for (const id of input.runIds ?? []) forgetRemoteSpawn(id);
    return { reached: false, commits: 0, detail: "the workspace could not be named" };
  }
  const holder = remoteHolder(name);
  state.closed.add(name);
  // A spawn being prepared here may still take the machine for this workspace:
  // waited for (no new one starts once it is closed), so what it took is
  // released below with the rest, and its connection goes.
  await Promise.all([...(state.preparing?.get(name) ?? [])]);
  for (const id of input.runIds ?? []) forgetRemoteSpawn(id);
  const target = await targetFor(machine.id, name).catch(() => null);
  if (!target) {
    if (!state.targets.get(name)?.kept) state.targets.delete(name);
    // An EC2 instance still held for it (a restart since) may have the only copy of its work: kept, as after a failed bring-back.
    const kept = input.bringBack && ec2Holds(machine.id, holder) && ec2KeepWork(machine.id, holder, true);
    await releaseMachine(machine.id, holder).catch(() => false);
    return { reached: false, commits: 0, detail: `${machine.name} could not be reached${kept ? "; kept: work not brought back" : ""}` };
  }
  let result: CloseResult = { reached: true, commits: 0, detail: null };
  let harvested = !input.bringBack;
  try {
    if (input.bringBack) {
      result = await bringBack(target, name, input.checkout, input.message ?? "Coding agent: work left uncommitted on a coding machine", input.kept);
      harvested = result.detail === null;
    }
  } finally {
    // Before the release, while its holder still holds the instance — and before the wipe: a server that dies in between never goes back for work that is home (coding-team.ts fetchKeptWork).
    const kept = ec2KeepWork(machine.id, holder, !harvested);
    if (!harvested) {
      // The work did not all come home: its commits may live only there, so the workspace stays for the next harvest or close.
      console.warn(`[coding-machines] the workspace ${name} on ${machine.name} is kept: its work could not be brought back`);
    } else {
      const wiped = await overSsh(target, ["sh", "-c", WIPE_SCRIPT, "clawbox-wipe", name], { timeoutMs: WIPE_TIMEOUT_MS }).catch(() => null);
      if (!wiped || wiped.code !== 0 || !wiped.stdout.includes("CBM:wiped")) {
        console.warn(`[coding-machines] the workspace ${name} on ${machine.name} could not be wiped`);
      }
    }
    if (kept) {
      state.targets.set(name, { machineId: machine.id, holder, target, kept: true });
      if (result.detail) result = { ...result, detail: `${result.detail}; kept: work not brought back` };
    } else {
      state.targets.delete(name);
    }
    await releaseMachine(machine.id, holder).catch(() => false);
  }
  return result;
}

/**
 * Go back for a workspace whose work an EC2 instance keeps (coding-team.ts
 * fetchKeptWork): that same instance is started again — within the cloud
 * budget, never another one in its place — and the workspace is closed as
 * after its run (closeCheckout): the commits come home to the attempt's branch
 * in `kept.repo`, and only then is the workspace wiped and the instance let go.
 * `refused`: the instance was not handed over, and why (acquireMachine).
 */
export async function fetchKeptCheckout(input: { machine: PlacedMachine; teamId: string; checkout: { path: string; branch: string }; kept: KeptHome }): Promise<CloseResult & { refused?: string }> {
  const name = remoteWorkspaceName(input.teamId, input.checkout.path);
  if (!name || !BRANCH_RE.test(input.checkout.branch)) return { reached: false, commits: 0, detail: "the workspace could not be named" };
  // Where its bundle is put down (bundleFile): the folder may have gone with the last worktree.
  fs.mkdirSync(path.dirname(input.checkout.path), { recursive: true });
  const holder = remoteHolder(name);
  const acquired = await acquireMachine(input.machine.id, holder, true);
  if (!acquired.ok) return { reached: false, commits: 0, detail: `its instance could not be started (${acquired.reason})`, refused: acquired.reason };
  state.targets.set(name, { machineId: input.machine.id, holder, target: acquired.target });
  return closeCheckout({ ...input, bringBack: true });
}

/**
 * A kept workspace's commits onto its attempt's branch, forward only. A branch
 * that went another way since, or is checked out somewhere, is left as it is:
 * they go beside it, on `<branch>-kept`. Commits the box has already, on
 * whatever branch, are home.
 */
async function landKept(repo: string, branch: string, file: string): Promise<CloseResult> {
  const notLanded: CloseResult = { reached: true, commits: 0, detail: "the commits that came back could not be fetched into the project" };
  const tip = (await gitIn(repo, ["bundle", "list-heads", file, "HEAD"])).stdout.split(" ")[0];
  if (!COMMIT_RE.test(tip)) return notLanded;
  const has = await gitIn(repo, ["for-each-ref", "--count=1", "--contains", tip]);
  if (has.code === 0 && has.stdout.trim()) return { reached: true, commits: 0, detail: null };
  const before = (await gitIn(repo, ["rev-parse", `refs/heads/${branch}`])).stdout.trim();
  for (const to of [branch, `${branch}-kept`]) {
    // Never FETCH_HEAD: the project's folder is shared.
    const fetched = await gitIn(repo, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", file, `HEAD:refs/heads/${to}`]);
    if (fetched.code !== 0) continue;
    const n = Number.parseInt((await gitIn(repo, ["rev-list", "--count", `${before}..${tip}`])).stdout.trim(), 10);
    return { reached: true, commits: Number.isFinite(n) ? n : 0, detail: null, branch: to };
  }
  return notLanded;
}

async function bringBack(target: SshTarget, name: string, { path: checkout, branch }: { path: string; branch?: string | null }, message: string, kept?: KeptHome): Promise<CloseResult> {
  const head = kept ? null : await gitIn(checkout, ["rev-parse", "HEAD"]);
  const base = kept?.base ?? head?.stdout.trim() ?? "";
  if ((head && head.code !== 0) || !COMMIT_RE.test(base)) return { reached: true, commits: 0, detail: "the local branch could not be read" };
  // The box's commit identity, for the leftovers' commit — in the env block, like a run's.
  const who = await resolveCodingGitIdentity(kept?.repo ?? checkout).catch(() => null);
  const identity: Record<string, string> = who?.ok
    ? { GIT_AUTHOR_NAME: who.identity.name, GIT_AUTHOR_EMAIL: who.identity.email, GIT_COMMITTER_NAME: who.identity.name, GIT_COMMITTER_EMAIL: who.identity.email }
    : {};
  const file = bundleFile(checkout, "in");
  try {
    const harvested = await overSsh(target, ["sh", "-c", HARVEST_SCRIPT, "clawbox-harvest", name, base, message], { input: envBlock(identity), stdoutFile: file, timeoutMs: HARVEST_TIMEOUT_MS });
    if (harvested.code !== 0) {
      const lost = harvested.spawnFailed || harvested.timedOut || harvested.code === null || harvested.code === REMOTE_LOST_EXIT;
      const detail = lost ? "the machine could not be reached to bring the work back" : harvested.code === 6 /* stop_run */ ? "a process of the run on the machine would not end" : "the work on the machine could not be committed";
      return { reached: !lost, commits: 0, detail };
    }
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) return { reached: true, commits: 0, detail: null };
    if (kept && branch) return await landKept(kept.repo, branch, file);
    const fetched = await gitIn(checkout, ["fetch", "-q", "--no-tags", file, "HEAD"]);
    if (fetched.code !== 0) return { reached: true, commits: 0, detail: "the commits that came back could not be read" };
    const count = await gitIn(checkout, ["rev-list", "--count", `${base}..FETCH_HEAD`]);
    const merged = await gitIn(checkout, ["merge", "--ff-only", "-q", "FETCH_HEAD"]);
    if (merged.code !== 0) return { reached: true, commits: 0, detail: "the commits that came back do not follow the branch they were sent from" };
    const n = Number.parseInt(count.stdout.trim(), 10);
    return { reached: true, commits: Number.isFinite(n) && n > 0 ? n : 0, detail: null };
  } finally {
    removeFile(file);
  }
}
