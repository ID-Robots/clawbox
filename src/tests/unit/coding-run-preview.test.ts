/**
 * scripts/coding-run-preview — the Terminal app's live view of a coding run,
 * run for real against a fixture transcript and a fixture runs file.
 *
 * What it pins is the fix for a view that read as dead: watched on the box, a
 * run at effort "max" sits inside one model turn for ten minutes and more,
 * and in that time the transcript gains nothing. So after HEARTBEAT seconds
 * of silence the view prints a status line from the run record — the
 * reasoning count and the last sign of life are there even when the file is
 * not moving — and a thought that has words shows a line of them.
 *
 * And its look (TASK-4101): Claude Code's own form, read back from a real
 * terminal emulator — each step once, cuts marked, nothing wider than the
 * screen, and no escape code or secret of the transcript on it.
 */
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { RUNNER_STEP } from "@/lib/coding-agent-progress";
import { VALUE_PATTERNS } from "../../../mcp/lib/redact-credentials";

// Starts a real process (bash / python3 / node / git): vitest's 5 s test and
// 10 s hook defaults are not enough on a loaded CI runner. See
// src/tests/unit/test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SCRIPT = path.join(process.cwd(), "scripts", "coding-run-preview");
const SESSION = "61400ab6-0da9-4feb-8ad5-b547239c1367";

// The cases run concurrently — each is a python process that mostly sleeps,
// and the file's time was the sum of their windows — so every case owns its
// working folder rather than sharing one variable; they are all removed at
// the end.
const bases: string[] = [];
function workdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coding-run-preview-"));
  bases.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of bases) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A transcript the way Claude Code writes one: the task, then ONE LINE PER
 * CONTENT BLOCK, every line of a turn carrying that turn's message.id. Two
 * turns here, four assistant lines — the view must say "turn 3", which
 * counting lines would put at 5. And one line each with a string and a list
 * where the message should be: not a shape the view has ever been handed by
 * Claude Code, but one odd line must never end the view.
 */
function transcript(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION}.jsonl`);
  const block = (id: string, b: Record<string, unknown>) => ({ type: "assistant", message: { id, role: "assistant", content: [b] } });
  const lines = [
    { type: "queue-operation", operation: "enqueue", sessionId: SESSION },
    { type: "user", message: { role: "user", content: "Build a countdown timer\n\nWork entirely inside this folder." } },
    block("msg_01", { type: "thinking", thinking: "Let me start by understanding the task:\n\n1. Build a polished timer\n2. Verify it", signature: "x" }),
    block("msg_01", { type: "tool_use", id: "t1", name: "TodoWrite", input: { todos: [
      { content: "Scaffold", status: "completed" },
      { content: "Wire the loop", status: "in_progress", activeForm: "Wiring the game loop" },
    ] } }),
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "Todos have been modified" }] } },
    { type: "assistant", message: "weird" },
    block("msg_02", { type: "thinking", thinking: "   " }),
    { type: "user", message: ["not", "a", "message"] },
    block("msg_02", { type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }),
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "1 failing" }] } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

function runsFile(root: string, run: Record<string, unknown>): void {
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.writeFileSync(path.join(root, "data", "coding-agent-runs.json"), JSON.stringify([run]));
}

/**
 * The script's floor for CLAWBOX_PREVIEW_HEARTBEAT. The follow loop checks the
 * file every POLL = 0.5 s, so at this setting the first beat lands on the
 * second check after the last line — about 0.7 s in — and a case waiting for
 * one is not paying for a second of silence first.
 */
const HEARTBEAT_S = 0.2;
/** The script's own file-check interval, in ms; a beat is never earlier. */
const POLL_MS = 500;

interface WatchOptions {
  /**
   * Ctrl-C as soon as the output satisfies this — the window is a ceiling for
   * a view that never gets there, not the time every case spends. Without it
   * each case ran its whole window (2.5–3.5 s) and the file took ~15 s for
   * assertions that were settled in the first second.
   */
  until?: (out: string) => boolean;
  /** Keep watching this long after `until` is met, for "and then nothing more". */
  settleMs?: number;
  /**
   * Called with the whole output each time more arrives. How a case grows the
   * transcript AFTER the view has replayed it: appending on a timer raced the
   * view's own start, and the beat then counted the wrong turn.
   */
  onOutput?: (out: string, pid: number) => void;
  /** Seconds of silence before a beat; the script's floor unless a case needs more. */
  heartbeatS?: number;
}

/**
 * Run the view until `until` holds (plus `settleMs`), or for `ceilingMs`, then
 * Ctrl-C it the way the terminal would — SIGINT to the whole process group —
 * and hand back what it printed.
 */
function watch(
  args: string[],
  env: Record<string, string>,
  ceilingMs: number,
  { until, settleMs = 0, onOutput, heartbeatS = HEARTBEAT_S }: WatchOptions = {},
): Promise<{ out: string; code: number | null; signal: string | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn("bash", [SCRIPT, ...args], {
      env: { ...process.env, ...env, CLAWBOX_PREVIEW_HEARTBEAT: String(heartbeatS) },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let done = false;
    // Ctrl-C is for a view still running at the deadline. A script that ended
    // on its own (no transcript, no arguments) must not leave a timer behind
    // that later signals a process group the OS may have handed to someone
    // else — and keeps the worker's event loop busy for nothing.
    const interrupt = () => {
      try { process.kill(-child.pid!, "SIGINT"); } catch { /* already gone */ }
    };
    let ctrlC = setTimeout(interrupt, ceilingMs);
    const onData = (d: Buffer) => {
      out += String(d);
      onOutput?.(out, child.pid!);
      if (!done && until?.(out)) {
        done = true;
        clearTimeout(ctrlC);
        ctrlC = setTimeout(interrupt, settleMs);
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (err) => { clearTimeout(ctrlC); reject(err); });
    // `close`, not `exit`: the process can be gone while its piped stdout is
    // still delivering, and a watch resolved on `exit` could hand back an
    // `out` missing the last lines the view wrote on its way down.
    child.on("close", (code, signal) => { clearTimeout(ctrlC); resolve({ out, code, signal }); });
  });
}

/** The last line the view replays from the fixture: everything before it is on screen. */
const REPLAYED = "Error: 1 failing";
const beat = (out: string) => out.includes("Still working");

/**
 * The heartbeat for a case that grows the file: the view must read the new
 * lines BEFORE its first beat, and the append is written from inside the
 * view's first POLL sleep (see growOnceReplayed), so the margin for the
 * worker to react to the replay is the smaller of POLL and the heartbeat. A
 * second of silence keeps it at the full POLL; the cases run concurrently, so
 * the longer wait costs the file nothing.
 */
const GROWTH_HEARTBEAT_S = 1;

/**
 * Append to the transcript once the view has replayed it — from inside the
 * view's first POLL sleep, so the line is read on the next check and the beat
 * that follows counts it. Appending on a timer of our own raced the python
 * start-up.
 */
function growOnceReplayed(file: string, lines: Record<string, unknown>[]): (out: string) => void {
  let grown = false;
  return (out) => {
    if (grown || !out.includes(REPLAYED)) return;
    grown = true;
    fs.appendFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
}

/** A ceiling no passing case reaches; a hung view fails in this long, not the test timeout. */
const CEILING_MS = 8_000;

describe.concurrent("coding-run-preview", () => {
  it("names the task, shows a line of each thought, and beats while the model is quiet", async () => {
    const base = workdir();
    const file = transcript(path.join(base, "projects", "-home-clawbox-x"));
    const now = Date.now();
    runsFile(base, {
      id: "run-k3x9q2ab", sessionId: SESSION, status: "running", task: "Build a countdown timer",
      startedAt: now - 12 * 60_000, thinkingTokens: 56_000, lastActivityAt: now - 4_000,
    });

    const { out, code } = await watch([file, "run-k3x9q2ab"], { CLAWBOX_ROOT: base }, CEILING_MS, { until: beat });

    expect(out).toContain("❯ Build a countdown timer");
    // The thought itself, on one line; one with no words is no line at all.
    expect(out).toContain("✻ Let me start by understanding the task: 1. Build a polished timer 2. Verify it");
    expect(out).not.toMatch(/^✻\s*$/m);
    expect(out).toContain("● Update Todos\n  ⎿  ✔ Scaffold\n     ◼ Wire the loop\n");
    expect(out).toContain("● Bash(npm test)\n  ⎿  Error: 1 failing\n");
    // The odd lines were skipped, not fatal: no traceback, and the view
    // went on to the heartbeat.
    expect(out).not.toContain("Traceback");
    expect(out).not.toContain("weird");
    // The heartbeat, built from the record. Turn 3: two message ids over four
    // assistant lines; the line with no message is not a turn.
    const line = out.split("\n").find(beat);
    expect(line, out).toBeDefined();
    expect(line).toMatch(/12m \d+s in · turn 3 /);
    expect(line).toContain("thinking 56k tokens");
    expect(line).toMatch(/last activity \d+s ago/);
    // Ctrl-C ended it cleanly.
    expect(code).toBe(0);
  }, 15_000);

  it("finds the record by session id when no run id is given, and says so when there is none", async () => {
    const base = workdir();
    const file = transcript(path.join(base, "projects", "-home-clawbox-x"));
    runsFile(base, { id: "run-other", sessionId: SESSION, status: "running", startedAt: Date.now() - 30_000, thinkingTokens: 900, lastActivityAt: Date.now() });

    const bySession = await watch([file], { CLAWBOX_ROOT: base }, CEILING_MS, { until: beat });
    expect(bySession.out).toContain("thinking 900 tokens");

    // No runs file at all — a run that has not been persisted yet, or a
    // transcript opened from somewhere else. Still a sign of life.
    const none = await watch([file], { CLAWBOX_ROOT: path.join(base, "nowhere") }, CEILING_MS, { until: beat });
    expect(none.out).toMatch(/Still working… \(turn 3 · \d+s without output\)/);
    expect(none.out).not.toContain("tokens");
  }, 15_000);

  it("keeps following a file that grows, and stops beating once the record says the run is over", async () => {
    const base = workdir();
    const file = transcript(path.join(base, "projects", "-home-clawbox-x"));
    runsFile(base, { id: "run-k3x9q2ab", sessionId: SESSION, status: "completed", startedAt: Date.now() - 30_000 });

    const { out } = await watch([file, "run-k3x9q2ab"], { CLAWBOX_ROOT: base }, CEILING_MS, {
      onOutput: growOnceReplayed(file, [
        { type: "assistant", message: { id: "msg_03", content: [{ type: "text", text: "All done, tests pass." }] } },
      ]),
      until: (o) => o.includes("Run completed"),
      heartbeatS: GROWTH_HEARTBEAT_S,
      // Long enough for a second beat to have arrived, had beating not stopped.
      settleMs: GROWTH_HEARTBEAT_S * 1000 + 2 * POLL_MS,
    });
    expect(out).toContain("All done, tests pass.");
    expect(out.split("\n").filter((l) => l.includes("Run completed"))).toHaveLength(1);
    expect(out).not.toContain("Still working");
  }, 15_000);

  it("counts a turn per message id as the file grows, not a line per block", async () => {
    const base = workdir();
    const file = transcript(path.join(base, "projects", "-home-clawbox-x"));
    runsFile(base, { id: "run-k3x9q2ab", sessionId: SESSION, status: "running", startedAt: Date.now() - 30_000 });

    const { out } = await watch([file, "run-k3x9q2ab"], { CLAWBOX_ROOT: base }, CEILING_MS, {
      // Turn 3 lands as two lines; the model is then IN turn 4.
      onOutput: growOnceReplayed(file, [
        { type: "assistant", message: { id: "msg_03", content: [{ type: "thinking", thinking: "Now the tests." }] } },
        { type: "assistant", message: { id: "msg_03", content: [{ type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test" } }] } },
      ]),
      until: beat,
      heartbeatS: GROWTH_HEARTBEAT_S,
    });
    expect(out).toContain("✻ Now the tests.");
    const line = out.split("\n").find(beat);
    expect(line, out).toBeDefined();
    expect(line).toContain("turn 4");
  }, 15_000);

  it("refuses to start without a transcript to follow", async () => {
    const base = workdir();
    const missing = await watch([path.join(base, "nope.jsonl")], {}, CEILING_MS);
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("No transcript yet");
    const noArgs = await watch([], {}, CEILING_MS);
    expect(noArgs.code).toBe(2);
  }, 15_000);
});

// ── the look, in a terminal and without one ─────────────────────────────────

/**
 * The view on a real PTY: `python3 pty-host.py <cols> <script> <args…>`; a
 * number on its stdin is the new width, its end is the window being closed.
 */
const PTY_HOST = `
import fcntl, os, pty, select, signal, struct, sys, termios
ROWS = int(os.environ["PTY_ROWS"])
def size(fd, cols): fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, cols, 0, 0))
pid, fd = pty.fork()
if pid == 0:
    size(0, int(sys.argv[1]))
    os.execvp("bash", ["bash"] + sys.argv[2:])
while True:
    ready, _, _ = select.select([fd, 0], [], [])
    if 0 in ready:
        asked = os.read(0, 16)
        if not asked: break
        size(fd, int(asked))
    if fd in ready:
        try: got = os.read(fd, 65536)
        except OSError: break
        if not got: break
        os.write(1, got)
os.close(fd)
_, how = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(how))
`;

/** Rows as a terminal shows them after `bytes`; a row that ran over the edge says so. */
async function screenOf(bytes: string, cols: number, height: number, laterCols = cols, resizeAt = bytes.length): Promise<{ rows: string[]; ranOver: number }> {
  const term = new Terminal({ cols, rows: height, scrollback: 5000, allowProposedApi: true });
  // The widths the Terminal app draws with.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  await new Promise<void>((done) => term.write(bytes.slice(0, resizeAt), done));
  term.resize(laterCols, height);
  await new Promise<void>((done) => term.write(bytes.slice(resizeAt), done));
  const buffer = term.buffer.active;
  const lines = Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)!);
  const shown = { rows: lines.map((l) => l.translateToString(true).trimEnd()), ranOver: lines.filter((l) => l.isWrapped).length };
  term.dispose();
  return shown;
}

async function inTerminal(
  file: string, root: string, cols: number,
  { until, resize, settleMs = 0, height = 50, env = {}, onOutput }: { until: (out: string) => boolean; resize?: { cols: number; until: (out: string) => boolean }; settleMs?: number; height?: number; env?: Record<string, string>; onOutput?: (out: string) => void },
): Promise<{ bytes: string; code: number | null; rows: string[]; ranOver: number }> {
  let bytes = "";
  let resizeAt = -1;
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn("python3", ["-c", PTY_HOST, String(cols), SCRIPT, file], {
      env: { ...process.env, CLAWBOX_ROOT: root, TERM: "xterm-256color", COLORTERM: "truecolor", NO_COLOR: "", PTY_ROWS: String(height), ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    child.stdout.setEncoding("utf8");
    let closing = false;
    const close = () => {
      if (closing) return;
      closing = true;
      setTimeout(() => child.stdin.end(), settleMs);
    };
    const ceiling = setTimeout(close, CEILING_MS);
    child.stdout.on("data", (d: string) => {
      bytes += d;
      onOutput?.(bytes);
      if (resizeAt >= 0) {
        if (resize!.until(bytes.slice(resizeAt))) close();
      } else if (until(bytes)) {
        if (!resize) return close();
        resizeAt = bytes.length;
        child.stdin.write(String(resize.cols));
      }
    });
    child.on("error", reject);
    child.on("close", (c) => { clearTimeout(ceiling); resolve(c); });
  });
  return { bytes, code, ...(await screenOf(bytes, cols, height, resize?.cols, resizeAt < 0 ? undefined : resizeAt)) };
}

const TOKEN = "ghp_" + "a1B2".repeat(9);
const STORED = "purple monkey dishwasher";
const SEALED = "an account of the run itself";

/**
 * A run as the harness files it: a command and its result, a file change, a
 * to-do list, a refusal, and one command and result far too long to show. The
 * harness also files its own requests, which hold a call again, and a resumed
 * session holds a line twice.
 */
function madeUpRun(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SESSION}.jsonl`);
  let n = 0;
  const entry = (type: string, message: Record<string, unknown>, more = {}) => ({ type, uuid: `u${++n}`, cwd: "/work/timer", message, ...more });
  const call = (id: string, name: string, input: Record<string, unknown>) =>
    entry("assistant", { id: `msg_${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] });
  const result = (id: string, content: string, more = {}, is_error = false) =>
    entry("user", { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] }, more);
  const list = call("t1", "Bash", { command: "cd /work/timer && ls" });
  const lines = [
    entry("user", { role: "user", content: "Build a countdown timer" }),
    list,
    { type: "api-request-blob", message: list.message },
    list,
    result("t1", "index.html\ntimer.js"),
    call("t2", "TodoWrite", { todos: [
      { content: "Scaffold", status: "completed" },
      { content: "Wire the loop", status: "in_progress", activeForm: "Wiring the loop" },
      { content: "Look at it", status: "pending" },
    ] }),
    result("t2", "Todos have been modified successfully"),
    call("t3", "Edit", { file_path: "/work/timer/timer.js", old_string: "let left = 10;", new_string: "let left = 60;" }),
    result("t3", "The file has been updated", { toolUseResult: { structuredPatch: [
      { oldStart: 7, oldLines: 2, newStart: 7, newLines: 2, lines: [" // the clock", "-let left = 10;", "+let left = 60;"] },
    ] } }),
    call("t4", "Bash", { command: "sudo reboot" }),
    result("t4", "Permission to use Bash with command sudo reboot has been denied.", {}, true),
    call("t5", "Bash", { command: `echo START ${"many words ".repeat(300)} FINISH` }),
    result("t5", Array.from({ length: 90 }, (_, i) => `row ${i}`).join("\n")),
    call("t6", "Bash", { command: `curl -H 'X-Key: ${TOKEN}' x.test \u001b]0;owned\u0007\u001b[2J` }),
    result("t6", `\u001b[31mred\u001b[0m\u009b5m ${TOKEN.slice(0, 9)}\u001b[1m${TOKEN.slice(9)} \u202ekey=${STORED.replace("monkey", "mon\u200bkey")} ${SEALED} 日本語の行`),
    entry("assistant", { id: "msg_end", role: "assistant", content: [{ type: "text", text: "That is the last word." }] }),
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return file;
}

const LAST = "That is the last word.";
const times = (text: string, part: string) => text.split(part).length - 1;
/** Rows joined with their breaks gone, for words a narrow screen broke up. */
const flat = (rows: string[]) => rows.map((r) => r.trim()).join(" ");

describe("coding-run-preview, in Claude Code's form", () => {
  let root: string;
  let file: string;
  beforeAll(async () => {
    root = workdir();
    file = madeUpRun(path.join(root, "projects"));
    // The real store seals the secrets, so its format and the script's reading of it cannot drift apart.
    vi.stubEnv("CLAWBOX_ROOT", root);
    vi.resetModules();
    const { sealText, setSecret } = await import("@/lib/project-secrets");
    await setSecret({ name: "DEPLOY_WORDS", value: STORED });
    const sealed = await sealText("run-k3x9q2ab", JSON.stringify({ copy: "c1", at: 1, values: [{ name: "ACCOUNT", value: SEALED }, { name: "DEPLOY_WORDS", value: STORED, own: "stored" }] }));
    vi.unstubAllEnvs();
    fs.mkdirSync(path.join(root, "data", "coding-agent-streams"), { recursive: true });
    fs.writeFileSync(path.join(root, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"), sealed);
    const now = Date.now();
    runsFile(root, {
      id: "run-k3x9q2ab", sessionId: SESSION, status: "running", startedAt: now - 30_000, lastActivityAt: now,
      secretNames: ["DEPLOY_WORDS"], credentialsCopy: "c1",
    });
  });

  const plain = (env = {}) => watch([file], { CLAWBOX_ROOT: root, ...env }, CEILING_MS, { until: beat });

  it("shows a command with its result, a file change, a to-do list and a refusal, each once", async () => {
    const { out } = await plain();
    for (const step of [
      "● Bash(cd /work/timer && ls)\n  ⎿  index.html\n     timer.js\n",
      "● Update(timer.js)\n  ⎿  Added 1 line, removed 1 line\n     7   // the clock\n     8 - let left = 10;\n     8 + let left = 60;\n",
      "● Update Todos\n  ⎿  ✔ Scaffold\n     ◼ Wire the loop\n     ◻ Look at it\n",
      "● Bash(sudo reboot)\n  ⎿  Error: Permission to use Bash with command sudo reboot has been denied.\n",
    ]) expect(times(out, step), `${step}\n---\n${out}`).toBe(1);
    expect(times(out, "cd /work/timer && ls")).toBe(1);

    const { rows } = await inTerminal(file, root, 120, { until: (o) => o.includes(LAST) && o.includes("Look at it") });
    const screen = rows.join("\n");
    for (const once of ["● Bash(cd /work/timer && ls)", "index.html", "● Update(timer.js)", "8 + let left = 60;", "✔ Scaffold", "◻ Look at it", "Error: Permission to use Bash"]) {
      expect(times(screen, once), `${once}\n---\n${screen}`).toBe(1);
    }
  });

  it("draws a whole Claude run as TASK-4101 left it, now that an OpenAI run has a form of its own", async () => {
    const own = workdir();
    runsFile(own, { id: "run-k3x9q2ab", sessionId: SESSION, status: "completed", startedAt: 1_000, completedAt: 61_000 });
    const { out } = await watch([transcript(own)], { CLAWBOX_ROOT: own }, CEILING_MS, { until: (o) => o.includes("Run completed") });
    expect(out).toBe([
      "✻ Claude Code · coding run, view only", "  Ctrl-C closes this view; the run goes on.", "",
      "❯ Build a countdown timer", "", "  Work entirely inside this folder.", "",
      "✻ Let me start by understanding the task: 1. Build a polished timer 2. Verify it", "",
      "● Update Todos", "  ⎿  ✔ Scaffold", "     ◼ Wire the loop", "",
      "● Bash(npm test)", "  ⎿  Error: 1 failing", "",
      "✻ Run completed · took 1m 0s", "",
    ].join("\n"));
  });

  it("marks a command and a result it had to cut", async () => {
    const { out } = await plain();
    expect(out).toContain("● Bash(echo START many words");
    expect(out).toMatch(/^ {2}… \+\d+ characters\)$/m);
    expect(out).not.toContain("FINISH");
    expect(out).toMatch(/row 3\n {5}… \+86 lines\n/);
    expect(out).not.toContain("row 4");
  });

  it("lets no escape code and no secret of the transcript reach the screen", async () => {
    const terminal = await inTerminal(file, root, 120, { until: (o) => o.includes(LAST) });
    const { out } = await plain();
    for (const text of [terminal.bytes, out]) {
      expect(text).toContain("red [REDACTED] key=<secret:DEPLOY_WORDS> <secret:ACCOUNT> 日本語の行");
      for (const hidden of [TOKEN, TOKEN.slice(9), STORED, SEALED, "owned", "\u009b", "\u202e", "\u001b[31m", "\u001b[5m"]) expect(text).not.toContain(hidden);
    }
    // Drawn once, never wiped: the transcript's own "clear the screen" did nothing.
    expect(terminal.bytes).not.toContain("\u001b[2J");
  });

  it("loads no module from the folder it is started in", async () => {
    const folder = path.join(root, "project");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "difflib.py"), "raise SystemExit('a file of the project ran')\n");
    const { stdout } = spawnSync("bash", ["-c", 'cd "$1" && timeout 3 "$2" "$3"', "_", folder, SCRIPT, transcript(root)], { encoding: "utf8", env: { ...process.env, CLAWBOX_ROOT: root } });
    expect(stdout).toContain("Claude Code");
  });

  it.skipIf(process.getuid?.() === 0)("says so when the transcript cannot be read", async () => {
    const file = path.join(root, "locked.jsonl");
    fs.writeFileSync(file, "{}\n", { mode: 0o000 });
    const { out, code } = await watch([file], { CLAWBOX_ROOT: root }, CEILING_MS);
    expect(out).toContain("The view stopped: Permission denied");
    expect(code).toBe(1);
  });

  it("keeps a result back when the run's own secrets cannot be read", async () => {
    const elsewhere = workdir();
    runsFile(elsewhere, { id: "run-k3x9q2ab", sessionId: SESSION, status: "running", secretNames: ["DEPLOY_WORDS"] });
    const { out } = await plain({ CLAWBOX_ROOT: elsewhere });
    expect(out).not.toContain(STORED);
    expect(out).toContain("1 line, not shown: this run's secrets could not be read here");
    // Nor when what is missing is the sealed copy its record names.
    runsFile(elsewhere, { id: "run-k3x9q2ab", sessionId: SESSION, status: "running", credentialsCopy: "c1" });
    expect((await plain({ CLAWBOX_ROOT: elsewhere })).out).not.toContain(SEALED);
    // That copy is gone once a run is over: only one with MCP servers of its own held a key no rule knows.
    const over = { id: "run-k3x9q2ab", sessionId: SESSION, status: "completed", credentialsCopy: "c1" };
    const settled = (env: Record<string, string>) => watch([file], env, CEILING_MS, { until: (o) => o.includes("Run completed") });
    runsFile(elsewhere, { ...over, progress: [RUNNER_STEP.mcpServers(["mail"])] });
    expect((await settled({ CLAWBOX_ROOT: elsewhere })).out).not.toContain(SEALED);
    runsFile(elsewhere, { ...over, progress: ["Thinking…"] });
    expect((await settled({ CLAWBOX_ROOT: elsewhere })).out).toContain("row 3");
  });

  it("masks what the box has stored for a transcript no record names, and counts a repeated entry once", async () => {
    const copy = path.join(root, "projects", "another-session.jsonl");
    fs.copyFileSync(file, copy);
    const { out } = await watch([copy], { CLAWBOX_ROOT: root }, CEILING_MS, { until: beat });
    expect(out).toContain("key=<secret:DEPLOY_WORDS>");
    expect(out).not.toContain(STORED);
    expect(out).toContain("(turn 8 ·"); // seven turns are over, one of them filed twice
  });

  it("fits a phone's 40 columns and a desktop's 120, and has no colour codes without a terminal", async () => {
    for (const cols of [40, 120]) {
      const { rows, ranOver, bytes } = await inTerminal(file, root, cols, { until: (o) => o.includes(LAST) });
      expect(ranOver, rows.join("\n")).toBe(0);
      expect(flat(rows)).toContain("Error: Permission to use Bash with command sudo reboot has been denied.");
      expect(bytes).toContain("\u001b[38;2;78;186;101m● "); // Claude Code's green, on a call that went well
      expect(bytes).toContain(";48;2;34;92;43m8 + "); // and its green ground under an added line
    }
    const { out } = await plain({ COLUMNS: "40" });
    expect(out).not.toContain("\u001b");
    // A Japanese character is two cells wide.
    const width = (l: string) => [...l].reduce((sum, ch) => sum + (/[\u3000-\u9fff]/.test(ch) ? 2 : 1), 0);
    expect(Math.max(...out.split("\n").map(width))).toBeLessThanOrEqual(40);
  });

  it("draws itself again when the screen gets narrower", async () => {
    const { rows, ranOver } = await inTerminal(file, root, 120, {
      until: (o) => o.includes(LAST),
      resize: { cols: 40, until: (o) => o.includes(LAST) },
    });
    expect(ranOver, rows.join("\n")).toBe(0);
    expect(times(rows.join("\n"), LAST)).toBe(1);
    expect(times(rows.join("\n"), "● Bash(sudo reboot)")).toBe(1);
  });

  it("wraps the row of a call still running on a very narrow screen", async () => {
    const waiting = path.join(root, "projects", "waiting.jsonl");
    fs.writeFileSync(waiting, JSON.stringify({
      type: "assistant", timestamp: new Date(Date.now() - 75_000).toISOString(),
      message: { id: "m1", content: [{ type: "tool_use", id: "w1", name: "Bash", input: { command: "make" } }] },
    }) + "\n");
    const { rows, ranOver } = await inTerminal(waiting, root, 20, { until: (o) => times(o, "Running…") >= 3 });
    expect(ranOver, rows.join("\n")).toBe(0);
    expect(times(rows.join("\n"), "Running…")).toBe(1);
  });

  it("keeps one live status line, and closing the window leaves the run's files alone", async () => {
    const before = fs.readFileSync(file, "utf8");
    const { rows, bytes, code } = await inTerminal(file, root, 120, {
      until: (o) => times(o, "Wiring the loop… ") >= 3,
    });
    expect(times(bytes, "Wiring the loop… ")).toBeGreaterThanOrEqual(3);
    expect(rows.filter((r) => /Wiring the loop… .*turn \d+/.test(r)), rows.join("\n")).toHaveLength(1);
    expect(code).toBe(0);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });

  /** A transcript of its own beside the made-up run's. */
  function session(name: string, steps: [tool: string, input: Record<string, unknown>, result?: string, refused?: boolean][]): string {
    const at = path.join(root, "projects", `${name}.jsonl`);
    fs.writeFileSync(at, steps.flatMap(([tool, input, result, refused], i) => [
      { type: "assistant", message: { id: `m${i}`, content: [{ type: "tool_use", id: `c${i}`, name: tool, input }] } },
      ...(result === undefined ? [] : [{ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `c${i}`, content: result, is_error: Boolean(refused) }] } }]),
    ]).map((l) => JSON.stringify(l) + "\n").join(""));
    return at;
  }
  const read = (at: string) => watch([at], { CLAWBOX_ROOT: root }, CEILING_MS, { until: beat });

  it("masks a password of letters only, and leaves ordinary code readable", async () => {
    const code = "const password = getPassword()\ntokens: seventeen";
    const at = session("letters", [
      ["Bash", { command: "cat a" }, "password: correcthorsebattery\npassword=correcthorsebattery"],
      ["Bash", { command: "cat b" }, code],
    ]);
    for (const text of [(await read(at)).out, (await inTerminal(at, root, 120, { until: (o) => o.includes("seventeen") })).bytes]) {
      expect(text).toContain("password: [REDACTED]");
      expect(text).toContain("password=[REDACTED]");
      expect(text).not.toContain("correcthorse");
      for (const line of code.split("\n")) expect(text).toContain(line);
    }
  });

  it("masks every token shape mcp/lib/redact-credentials.ts knows", async () => {
    const long = "a1B2".repeat(9);
    const samples = [
      `sk-ant-${long}`, `sk-proj-${long}`, `eyJ${long}.${long}.${long}`, `ghp_${long}`, `github_pat_${long}`,
      `xoxb-${long}`, `ya29.${long}`, `1//0${long}`, `hf_${long}`, `claw_${long}`, `123456789:AA${long}`,
    ];
    // A shape added there needs its sample here, and its rule in the script.
    for (const shape of VALUE_PATTERNS) expect(samples.filter((s) => s.search(shape) === 0), String(shape)).not.toEqual([]);
    const at = session("shapes", samples.map((s, i) => ["Bash", { command: `cat ${i}` }, `line ${i} ${s} end`]));
    const { out } = await read(at);
    for (const [i, s] of samples.entries()) {
      expect(out).toContain(`line ${i} [REDACTED] end`);
      expect(out).not.toContain(s);
    }
  });

  it("masks a stored value the store counts as long enough, an emoji as two", async () => {
    const value = "abc123\u{1F511}"; // eight as the store counts, seven characters
    const elsewhere = workdir();
    vi.stubEnv("CLAWBOX_ROOT", elsewhere);
    vi.resetModules();
    const { setSecret } = await import("@/lib/project-secrets");
    await setSecret({ name: "SHORT_KEY", value });
    vi.unstubAllEnvs();
    const at = session("emoji", [["Bash", { command: "env" }, `it is ${value} here`]]);
    const { out } = await watch([at], { CLAWBOX_ROOT: elsewhere }, CEILING_MS, { until: beat });
    expect(out).toContain("it is <secret:SHORT_KEY> here");
    expect(out).not.toContain(value);
  });

  describe("a secret the store changed since the run got it", () => {
    const [OLD, NEW] = ["the first deploy words", "the second deploy words"];
    const HELD = "1 line, not shown: this run's secrets could not be read here";
    let own: string;
    let at: string;
    let store: typeof import("@/lib/project-secrets");
    beforeEach(async () => {
      own = workdir();
      vi.stubEnv("CLAWBOX_ROOT", own);
      vi.resetModules();
      store = await import("@/lib/project-secrets");
      // Everywhere a run can write it: words, thought, command, to-do list, results, a call still running, a prompt.
      at = session("replaced", [
        ["Bash", { command: `./deploy ${OLD}` }, `it says ${OLD} here`],
        ["Bash", { command: "false" }, `no ${OLD}`, true],
        ["Agent", { subagent_type: OLD, description: OLD }, OLD],
        ["Edit", { file_path: `/${OLD}`, old_string: "a", new_string: OLD }, "ok"],
        ["TodoWrite", { todos: [{ content: OLD, activeForm: OLD, status: "in_progress" }] }, "ok"],
        ["Grep", { pattern: OLD }],
      ]);
      fs.appendFileSync(at, [
        { type: "user", message: { content: `use ${OLD}` } },
        { type: "assistant", message: { id: "m5", content: [{ type: "thinking", thinking: `hm ${OLD}` }, { type: "text", text: `I ran it with ${OLD}` }] } },
      ].map((l) => JSON.stringify(l) + "\n").join(""));
    });
    afterEach(() => vi.unstubAllEnvs());

    /** The record and the sealed copy of a run that began now, as the runner keeps them (keepRunCredentials). */
    async function began(sealed: { value: string; own: "stored" | "run" }, more = {}): Promise<void> {
      const now = Date.now();
      fs.mkdirSync(path.join(own, "data", "coding-agent-streams"), { recursive: true });
      fs.writeFileSync(path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"),
        await store.sealText("run-k3x9q2ab", JSON.stringify({ copy: "c1", at: now, values: [{ name: "CHECK_DEPLOY", ...sealed }] })));
      runsFile(own, {
        id: "run-k3x9q2ab", sessionId: "replaced", status: "running", startedAt: now, secretsResolvedAt: now, credentialsCopy: "c1",
        secretNames: ["CHECK_DEPLOY"], secretScopes: { CHECK_DEPLOY: "@box" }, ...more,
      });
      await new Promise((r) => setTimeout(r, 5)); // what the store does next is later than this
    }
    const pipe = async () => (await watch([at, "run-k3x9q2ab"], { CLAWBOX_ROOT: own }, CEILING_MS, { until: (o) => beat(o) || o.includes("Run completed") })).out;
    /** What it draws in a pipe and in both widths of terminal: the tools and how much was said, and no word of it. */
    async function expectHeld(): Promise<void> {
      const screens = [await pipe()];
      for (const cols of [40, 120]) screens.push((await inTerminal(at, own, cols, { until: (o) => /Still working|Run completed/.test(o) })).bytes);
      for (const text of screens) {
        expect(text).toContain("not shown");
        expect(text).toContain("Grep");
        for (const part of ["deploy words", "I ran it", "it says"]) expect(text).not.toContain(part);
      }
      expect(screens[0]).toContain(HELD);
    }

    it.each(["replaced", "removed"])("masks the old value when it was %s while the run works", async (how) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      await began({ value: OLD, own: "stored" });
      if (how === "replaced") await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
      else await store.deleteSecret({ name: "CHECK_DEPLOY" });
      const shown = [await pipe()];
      for (const cols of [40, 120]) shown.push((await inTerminal(at, own, cols, { until: (o) => o.includes("I ran it with") })).bytes);
      for (const text of shown) {
        // Commands, results and the run's words stay readable.
        for (const part of ["(./deploy <secret:CHECK_DEPLOY>)", "it says <secret:CHECK_DEPLOY>", "I ran it with"]) expect(text).toContain(part);
        expect(text).not.toContain("deploy words");
        expect(text).not.toContain("not shown");
      }
    });

    it("holds all text back when the sealed copy is not the one the record names", async () => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: NEW, inject: true });
      await began({ value: NEW, own: "stored" }, { credentialsCopy: "c2" });
      await expectHeld();
    });

    it("holds all text back once a one-run value is not in the store any more, or is another", async () => {
      await store.setInjectSecrets(true);
      await store.importSecret({ name: "CHECK_DEPLOY", value: OLD, expiresAt: "run", source: "hermes" });
      await store.setSecretInject({ name: "CHECK_DEPLOY", inject: true });
      expect((await store.resolveSecretsForRun({ project: null, runId: "run-k3x9q2ab" })).names).toEqual(["CHECK_DEPLOY"]);
      await began({ value: "", own: "run" }); // it is in the copy by name only
      expect(await pipe()).toContain("it says <secret:CHECK_DEPLOY> here");
      await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
      await expectHeld();
      await store.freeRunSecrets("run-k3x9q2ab");
      await expectHeld();
    });

    /** A `node` for the view that notes each call, and fails while `broken` is there. */
    function nodeOf(broken: boolean): { env: Record<string, string>; calls: () => number; mend: () => void } {
      const dir = workdir();
      fs.writeFileSync(path.join(dir, "node"), `#!/bin/sh\necho x >> ${dir}/calls\n[ -e ${dir}/broken ] && exit 1\nexec ${process.execPath} "$@"\n`, { mode: 0o755 });
      if (broken) fs.writeFileSync(path.join(dir, "broken"), "");
      return {
        env: { PATH: `${dir}:${process.env.PATH}` },
        calls: () => (fs.existsSync(path.join(dir, "calls")) ? times(fs.readFileSync(path.join(dir, "calls"), "utf8"), "x") : 0),
        mend: () => fs.rmSync(path.join(dir, "broken")),
      };
    }
    const say = (id: string, text: string) => fs.appendFileSync(at, JSON.stringify({ type: "assistant", message: { id, content: [{ type: "text", text }] } }) + "\n");

    it.each(["the helper fails", "the store is no list", "a value does not open"])("holds all text back when %s, with no record at all", async (how) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD });
      if (how === "the store is no list") fs.writeFileSync(path.join(own, "data", "secrets.json"), "[{");
      if (how === "a value does not open") fs.writeFileSync(path.join(own, "data", ".session-secret"), "f".repeat(64));
      const { env } = nodeOf(how === "the helper fails");
      const { out } = await watch([at], { CLAWBOX_ROOT: own, ...env }, CEILING_MS, { until: beat });
      expect(out).toContain(HELD);
      for (const part of ["deploy words", "I ran it"]) expect(out).not.toContain(part);
    });

    it("stays readable on a box that has no store, whatever the helper does", async () => {
      const node = nodeOf(true);
      const { out } = await watch([at], { CLAWBOX_ROOT: workdir(), ...node.env }, CEILING_MS, { until: beat });
      expect(out).toContain(`it says ${OLD} here`);
      expect(out).not.toContain("not shown");
    });

    it("reads the secrets again after a failure, draws all of it then, and asks no more while nothing changes", async () => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      await began({ value: OLD, own: "stored" });
      const node = nodeOf(true);
      let asked = 0;
      const { rows, bytes } = await inTerminal(at, own, 120, {
        env: node.env,
        settleMs: 1500, // three more looks at the files, with new text
        until: (o) => o.includes("I ran it with"),
        onOutput: (o) => {
          if (o.includes("not shown") && node.calls() === 1 && !asked) { asked = 1; node.mend(); }
          if (o.includes("I ran it with") && asked === 1) { asked = node.calls(); say("more", "one more word"); }
        },
      });
      const screen = rows.join("\n");
      expect(screen).toContain("it says <secret:CHECK_DEPLOY> here");
      expect(screen).toContain("one more word");
      expect(screen).not.toContain("not shown");
      expect(bytes).not.toContain("deploy words");
      expect([asked, node.calls()]).toEqual([2, 2]);
    }, 15_000);

    it.each(["a resume", "the owner's save"])("knows a new value before the first text after %s is drawn", async (how) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      const streams = path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials");
      const copy = await store.sealText("run-k3x9q2ab", JSON.stringify({ copy: "c2", at: 1, values: [OLD, NEW].map((value) => ({ name: "CHECK_DEPLOY", value, own: "stored" })) }));
      for (const terminal of [true, false]) {
        if (how === "a resume") await began({ value: OLD, own: "stored" });
        else await store.setSecret({ name: "CHECK_DEPLOY", value: OLD });
        const before = fs.readFileSync(at, "utf8");
        let changed = false;
        let record: NodeJS.Timeout | undefined;
        const onOutput = (o: string) => {
          if (changed || !o.includes("I ran it with")) return;
          changed = true; // the view has drawn: the value and the first text with it come between two of its looks
          void (async () => {
            if (how === "a resume") {
              fs.writeFileSync(streams, copy);
              say("new", `it is now ${NEW}`);
              // The runner writes the record up to a second later.
              record = setTimeout(() => {
                const runs = path.join(own, "data", "coding-agent-runs.json");
                fs.writeFileSync(runs, fs.readFileSync(runs, "utf8").replace('"c1"', '"c2"'));
              }, 1000);
            } else {
              await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
              say("new", `it is now ${NEW}`);
            }
          })();
        };
        const until = (o: string) => o.includes("it is now");
        const text = terminal
          ? (await inTerminal(at, own, 120, { until, onOutput })).bytes
          : (await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, { until, onOutput, heartbeatS: 20 })).out;
        clearTimeout(record);
        expect(changed).toBe(true);
        expect(text).not.toContain(NEW);
        expect(text).toContain("it is now <secret:CHECK_DEPLOY>");
        expect(text).not.toContain("not shown");
        fs.writeFileSync(at, before);
      }
    }, 20_000);

    it("reads the secrets again once the key that opens them is back, and asks no more while nothing changes", async () => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD });
      const key = path.join(own, "data", ".session-secret");
      const right = fs.readFileSync(key, "utf8");
      fs.writeFileSync(key, "f".repeat(64));
      const node = nodeOf(false);
      let back = false;
      const { rows, bytes } = await inTerminal(at, own, 120, {
        env: node.env,
        settleMs: 1500,
        until: (o) => o.includes("I ran it with"),
        onOutput: (o) => {
          if (back || !o.includes("not shown")) return;
          back = true;
          setTimeout(() => fs.writeFileSync(key, right), 1200); // two looks with nothing changed
        },
      });
      expect(rows.join("\n")).toContain("it says <secret:CHECK_DEPLOY> here");
      expect(rows.join("\n")).not.toContain("not shown");
      expect(bytes).not.toContain("deploy words");
      expect(node.calls()).toBe(2);
    });

    it.each([true, false])("holds back what was said while a value was saved and replaced between two looks, and no more (terminal: %s)", async (terminal) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD });
      const [GONE, HERE] = ["words of a moment", "words that stayed"];
      let step = 0;
      const onOutput = (o: string) => {
        if (step === 0 && o.includes("I ran it with")) {
          step = 1;
          void (async () => {
            await store.setSecret({ name: "CHECK_DEPLOY", value: GONE });
            say("s1", `first ${GONE}`);
            fs.appendFileSync(at, [
              { type: "assistant", message: { id: "s2", content: [{ type: "tool_use", id: "s2", name: "Bash", input: { command: `echo ${GONE}` } }] } },
              { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "s2", content: GONE }] } },
              { type: "assistant", message: { id: "s3", content: [{ type: "tool_use", id: "s3", name: "TodoWrite", input: { todos: [{ content: GONE, activeForm: GONE, status: "in_progress" }] } }] } },
              { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "s3", content: "ok" }] } },
            ].map((l) => JSON.stringify(l) + "\n").join(""));
            await store.setSecret({ name: "CHECK_DEPLOY", value: HERE });
          })();
        }
        if (step === 1 && o.includes("(not shown)")) {
          step = 2;
          say("s4", `later ${HERE}`);
        }
      };
      const until = (o: string) => o.includes("later <secret");
      const text = terminal
        ? (await inTerminal(at, own, 120, { until, onOutput })).bytes
        : (await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, { until, onOutput, heartbeatS: 20 })).out;
      expect(text).toContain("later <secret:CHECK_DEPLOY>");
      for (const part of [GONE, HERE]) expect(text).not.toContain(part);
    });

    it.each(["is finished later", "has 805 more behind it"].flatMap((how) => [[how, true], [how, false]] as const))("holds back a value saved and replaced between two looks when its line %s (terminal: %s)", async (how, terminal) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD });
      const [GONE, HERE] = ["words of a moment", "words that stayed"];
      const line = JSON.stringify({ type: "assistant", message: { id: "s1", content: [{ type: "text", text: `first ${GONE}` }] } }) + "\n";
      const cut = how === "is finished later" ? line.indexOf(GONE) + GONE.length : line.length;
      const looks = () => new Promise((r) => setTimeout(r, 3 * POLL_MS));
      let begun = false;
      const onOutput = (o: string) => {
        if (begun || !o.includes("I ran it with")) return;
        begun = true;
        void (async () => {
          await store.setSecret({ name: "CHECK_DEPLOY", value: GONE });
          fs.appendFileSync(at, line.slice(0, cut));
          await store.setSecret({ name: "CHECK_DEPLOY", value: HERE });
          if (how === "is finished later") {
            await looks();
            fs.appendFileSync(at, line.slice(cut));
          }
          if (how === "has 805 more behind it") {
            fs.appendFileSync(at, Array.from({ length: 805 }, (_, i) => JSON.stringify({ type: "assistant", message: { id: `n${i}`, content: [{ type: "text", text: `more ${i}` }] } }) + "\n").join(""));
          }
          await looks();
          say("s2", `later ${HERE}`);
        })();
      };
      const until = (o: string) => o.includes("later <secret");
      const text = terminal
        ? (await inTerminal(at, own, 120, { until, onOutput })).bytes
        : (await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, { until, onOutput, heartbeatS: 20 })).out;
      expect(text).toContain("1 line, not shown");
      expect(text).toContain("later <secret:CHECK_DEPLOY>"); // and no more than that moment
      for (const part of [GONE, HERE]) expect(text).not.toContain(part);
    });

    it("holds back a value saved and replaced while the view opens on a long transcript", async () => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD });
      const [GONE, HERE] = ["words of a moment", "words that stayed"];
      fs.appendFileSync(at, `${JSON.stringify({ type: "progress" })}\n`.repeat(200_000)); // slow to read, nothing to draw
      let step = 0;
      const { bytes } = await inTerminal(at, own, 120, {
        until: (o) => o.includes("later <secret"),
        onOutput: (o) => {
          if (step === 0) { // it has begun, and has drawn nothing yet
            step = 1;
            expect(o).not.toContain("Claude Code");
            void (async () => {
              await store.setSecret({ name: "CHECK_DEPLOY", value: GONE });
              say("s1", `first ${GONE}`);
              await store.setSecret({ name: "CHECK_DEPLOY", value: HERE });
            })();
          } else if (step === 1 && o.includes("Still working")) {
            step = 2;
            say("s2", `later ${HERE}`);
          }
        },
      });
      expect(bytes).toContain("1 line, not shown");
      expect(bytes).toContain("later <secret:CHECK_DEPLOY>");
      for (const part of [GONE, HERE]) expect(bytes).not.toContain(part);
    }, 15_000);

    it.each(["in the list, its secret as it was", "in the list, its secret replaced", "in its older file, its secret replaced", "gone"])("knows the run this one carries on in the same transcript: its record is %s", async (how) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      const began = Date.now() + 60_000; // when the new run did
      const earlier = { id: "run-first1", sessionId: "carried-on", status: "completed", startedAt: Date.now(), credentialsCopy: "c1", secretNames: ["CHECK_DEPLOY"], secretScopes: { CHECK_DEPLOY: "@box" } };
      // Its start as a pause moves it on; the first attempt's is the real one.
      const run = { id: "run-second2", sessionId: "carried-on", status: "completed", resumedFrom: earlier.id, startedAt: began + 90_000, attempts: [{ startedAt: began }] };
      const data = path.join(own, "data");
      fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify(how.startsWith("in the list") ? [run, earlier] : [run]));
      if (how.startsWith("in its older file")) {
        fs.mkdirSync(path.join(data, "coding-agent-history"));
        fs.writeFileSync(path.join(data, "coding-agent-history", `${earlier.id}.json`), JSON.stringify(earlier));
      }
      await new Promise((r) => setTimeout(r, 5));
      if (!how.endsWith("as it was")) await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
      const carried = path.join(root, "projects", "carried-on.jsonl");
      const steps = (id: string, word: string) => [
        { type: "user", message: { content: `ask ${word}` } },
        { type: "assistant", message: { id, content: [{ type: "text", text: `say ${word}` }, { type: "tool_use", id: `${id}a`, name: "Bash", input: { command: `echo ${word}` } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `${id}a`, content: `got ${word}` }] } },
        { type: "assistant", message: { id, content: [{ type: "tool_use", id: `${id}b`, name: "TodoWrite", input: { todos: [{ content: `do ${word}`, activeForm: `doing ${word}`, status: "in_progress" }] } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `${id}b`, content: "ok" }] } },
      ];
      fs.writeFileSync(carried, [
        ...steps("m0", OLD), // no time at all
        ...steps("m1", OLD).map((l) => ({ ...l, timestamp: new Date(began - 1000).toISOString() })),
        ...steps("m2", "hello").map((l) => ({ ...l, timestamp: new Date(began + 1000).toISOString() })),
      ].map((l) => JSON.stringify(l) + "\n").join(""));
      const until = (o: string) => o.includes("Run completed");
      for (const id of [run.id, ""]) {
        const { out } = await watch([carried, id], { CLAWBOX_ROOT: own }, CEILING_MS, { until });
        expect(out).not.toContain("deploy words");
        expect(times(out, "<secret:CHECK_DEPLOY>")).toBe(how.endsWith("as it was") ? 9 : 0);
        // Of a run nobody can say anything of, only its own text is held back.
        for (const part of ["❯ ask hello", "● say hello", "● Bash(echo hello)", "⎿  got hello", "◼ do hello"]) expect(times(out, part), out).toBe(how.endsWith("replaced") ? 0 : 1);
        expect(times(out, "Bash(not shown)")).toBe(how === "gone" ? 2 : how.endsWith("as it was") ? 0 : 3);
      }
      expect((await inTerminal(carried, own, 120, { until })).bytes).not.toContain("deploy words");
    }, 15_000);

    it.each([["the run", false], ["the run", true], ["a later run in the same transcript", false], ["a later run in the same transcript", true], ["the checker's builder", false], ["the checker's builder", true]])("finds %s in the older files (its secret replaced since: %s)", async (whose, replaced) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      const had = { status: "completed", startedAt: Date.now(), credentialsCopy: "c1", secretNames: ["CHECK_DEPLOY"], secretScopes: { CHECK_DEPLOY: "@box" } };
      const none = { sessionId: "older", status: "completed", startedAt: Date.now() - 1000, credentialsCopy: "c0", secretNames: [] };
      const runs = whose === "the run" ? [{ ...had, id: "run-first1", sessionId: "older" }]
        : whose === "the checker's builder" ? [{ ...none, id: "run-first1", acceptanceOf: "run-builder1" }, { ...had, id: "run-builder1", sessionId: "its-own" }]
        : [{ ...none, id: "run-first1" }, { ...had, id: "run-second2", sessionId: "older", resumedFrom: "run-first1" }];
      const data = path.join(own, "data");
      fs.writeFileSync(path.join(data, "coding-agent-runs.json"), JSON.stringify([{ id: "run-newer1", sessionId: "another", status: "completed" }]));
      fs.mkdirSync(path.join(data, "coding-agent-history"));
      for (const run of runs) fs.writeFileSync(path.join(data, "coding-agent-history", `${run.id}.json`), JSON.stringify(run));
      await new Promise((r) => setTimeout(r, 5));
      if (replaced) await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
      const older = path.join(root, "projects", "older.jsonl");
      fs.writeFileSync(older, JSON.stringify({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: `say ${OLD}` }] } }) + "\n");
      for (const id of ["run-first1", ""]) {
        const { out } = await watch([older, id], { CLAWBOX_ROOT: own }, CEILING_MS, { until: (o) => o.includes("Run completed") });
        expect(out).toContain("Run completed");
        expect(out).toContain(replaced ? "1 line, not shown" : "● say <secret:CHECK_DEPLOY>");
        expect(out).not.toContain("deploy words");
      }
    }, 15_000);

    it.each([["cannot be opened", "no"], ["is damaged", "no"], ["is damaged", "another"]])("holds the text back when an older file %s and %s record is found", async (how, found) => {
      const older = path.join(own, "data", "coding-agent-history");
      fs.mkdirSync(older, { recursive: true });
      if (how === "is damaged") fs.writeFileSync(path.join(older, "run-later1.json"), '{"id":"run-later1","sessionId":"replaced"');
      else fs.mkdirSync(path.join(older, "run-later1.json"));
      fs.writeFileSync(path.join(own, "data", "coding-agent-runs.json"), JSON.stringify(found === "no" ? [] : [{ id: "run-first1", sessionId: "replaced", status: "running", secretNames: [] }]));
      const { out } = await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, { until: beat });
      expect(out).toContain("not shown");
      expect(out).not.toContain("deploy words");
    });

    it("shows what comes once a damaged older file is whole again", async () => {
      const later = path.join(own, "data", "coding-agent-history", "run-later1.json");
      fs.mkdirSync(path.dirname(later), { recursive: true });
      fs.writeFileSync(later, '{"id":"run-later1","sessionId":"replaced"');
      fs.writeFileSync(path.join(own, "data", "coding-agent-runs.json"), JSON.stringify([{ id: "run-first1", sessionId: "replaced", status: "running", secretNames: [] }]));
      let mended = false;
      const { out } = await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, {
        until: (o) => o.includes("words after"),
        onOutput: (o) => {
          if (mended || !o.includes("not shown")) return;
          mended = true;
          fs.writeFileSync(later, JSON.stringify({ id: "run-later1", sessionId: "replaced", status: "completed", secretNames: [] }));
          setTimeout(() => fs.appendFileSync(at, JSON.stringify({ type: "assistant", message: { id: "after", content: [{ type: "text", text: "words after" }] } }) + "\n"), 2500);
        },
      });
      expect(out).toContain("not shown");
      expect(out).toContain("● words after");
    }, 15_000);

    it("holds the text back while the runs file is cut short and no run is named, and shows what comes after", async () => {
      const runs = path.join(own, "data", "coding-agent-runs.json");
      fs.mkdirSync(path.dirname(runs), { recursive: true });
      const whole = JSON.stringify([{ id: "run-first1", sessionId: "replaced", status: "running", secretNames: [] }]);
      fs.writeFileSync(runs, whole.slice(0, -9));
      let mended = false;
      const { out } = await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, {
        until: (o) => o.includes("words after"),
        onOutput: (o) => {
          if (mended || !o.includes("not shown")) return;
          mended = true;
          fs.writeFileSync(runs, whole);
          setTimeout(() => fs.appendFileSync(at, JSON.stringify({ type: "assistant", message: { id: "after", content: [{ type: "text", text: "words after" }] } }) + "\n"), 2500);
        },
      });
      expect(out).toContain("not shown");
      expect(out).not.toContain("deploy words");
      expect(out).toContain("● words after");
    }, 15_000);

    it.skipIf(process.getuid?.() === 0)("goes on with the text held back when the folder of the older files cannot be listed", async () => {
      const older = path.join(own, "data", "coding-agent-history");
      fs.mkdirSync(older, { recursive: true });
      fs.writeFileSync(path.join(own, "data", "coding-agent-runs.json"), JSON.stringify([{ id: "run-first1", sessionId: "replaced", status: "running", secretNames: [] }]));
      fs.chmodSync(older, 0o000);
      try {
        const { out } = await watch([at], { CLAWBOX_ROOT: own }, CEILING_MS, { until: beat });
        expect(out).toContain("Still working");
        expect(out).not.toContain("The view stopped");
        expect(out).toContain("not shown");
        expect(out).not.toContain("deploy words");
      } finally {
        fs.chmodSync(older, 0o755);
      }
    });

    it("holds new text back while the runs file, read before, cannot be read", async () => {
      const runs = path.join(own, "data", "coding-agent-runs.json");
      const first = path.join(root, "projects", "first.jsonl");
      const say = (id: string, text: string) => JSON.stringify({ type: "assistant", message: { id, content: [{ type: "text", text }] } }) + "\n";
      fs.mkdirSync(path.dirname(runs), { recursive: true });
      const whole = JSON.stringify([{ id: "run-first1", sessionId: "first", status: "running", secretNames: [] }]);
      fs.writeFileSync(runs, whole);
      fs.writeFileSync(first, say("m1", "words before"));
      let cut = false;
      const { out } = await watch([first], { CLAWBOX_ROOT: own }, CEILING_MS, {
        until: (o) => o.includes("not shown") || o.includes("deploy words"),
        onOutput: (o) => {
          if (cut || !o.includes("words before")) return;
          cut = true;
          fs.writeFileSync(runs, whole.slice(0, -9));
          fs.appendFileSync(first, say("m2", `say ${OLD}`));
        },
      });
      expect(out).toContain("● words before");
      expect(out).toContain("not shown");
      expect(out).not.toContain("deploy words");
    }, 15_000);

    it.each([true, false])("a list of names that was cut short counts as whole only when the record has it (it has: %s)", async (has) => {
      const names = Array.from({ length: 9 }, (_, i) => `SOME_LONG_NAME_${i}`);
      for (const name of names) await store.setSecret({ name, value: `value of ${name}`, inject: true });
      await new Promise((r) => setTimeout(r, 5));
      const line = `Secrets in this run's environment: ${[...names, "CHECK_DEPLOY"].join(", ")}`;
      const now = Date.now();
      runsFile(own, { id: "run-k3x9q2ab", sessionId: "replaced", status: "completed", startedAt: now, credentialsCopy: "c1", secretNames: has ? names : names.slice(1), secretScopes: Object.fromEntries(names.map((n) => [n, "@box"])), progress: [`${line.slice(0, 159)}…`], progressAt: [now] });
      const out = await pipe();
      expect(out).toContain("Run completed");
      expect(out.includes("not shown")).toBe(!has);
    });

    it.each([true, false])("a secret replaced before a resume is not the one the run began with (replaced: %s)", async (replaced) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      const first = Date.now();
      await new Promise((r) => setTimeout(r, 5));
      if (replaced) await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
      await began({ value: OLD, own: "stored" }, { status: "completed", startedAt: Date.now() + 1000, secretsResolvedAt: Date.now() + 1000, attempts: [{ startedAt: first }] });
      fs.rmSync(path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"));
      const out = await pipe();
      expect(out).toContain("Run completed");
      expect(out).not.toContain("deploy words");
      expect(out.includes("<secret:CHECK_DEPLOY>")).toBe(!replaced);
    });

    it.each([true, false])("knows what a resumed run got before its record has the session (by id: %s)", async (byId) => {
      await began({ value: OLD, own: "stored" }, { status: "completed" });
      const runs = path.join(own, "data", "coding-agent-runs.json");
      const [first] = JSON.parse(fs.readFileSync(runs, "utf8")) as Record<string, unknown>[];
      const next = { id: "run-second2", sessionId: null, status: "running", resumedFrom: first.id, startedAt: Date.now(), credentialsCopy: "c2", secretNames: [] };
      const copy = await store.sealText(next.id, JSON.stringify({ copy: "c2", at: 1, values: [{ name: "MAIL_KEY", value: NEW }] }));
      let begun = false;
      const { out } = await watch([at, byId ? String(first.id) : ""], { CLAWBOX_ROOT: own }, CEILING_MS, {
        until: (o) => o.includes("it is now"),
        onOutput: (o) => {
          if (begun || !o.includes("I ran it with")) return;
          begun = true;
          fs.writeFileSync(path.join(own, "data", "coding-agent-streams", `${next.id}.credentials`), copy);
          fs.writeFileSync(`${runs}.new`, JSON.stringify([next, first]));
          fs.renameSync(`${runs}.new`, runs);
          say("r1", `it is now ${NEW}`);
        },
      });
      expect(out).toContain("it is now <secret:MAIL_KEY>");
      expect(out).not.toContain(NEW);
    });

    it.each(["its own", "its builder's"])("holds new text back when %s copy goes while the record says running, until the record follows", async (whose) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      await began({ value: OLD, own: "stored" });
      const runs = path.join(own, "data", "coding-agent-runs.json");
      const [run] = JSON.parse(fs.readFileSync(runs, "utf8")) as Record<string, unknown>[];
      const write = (status: string) => {
        const held = { ...run, status };
        fs.writeFileSync(`${runs}.new`, JSON.stringify(whose === "its own" ? [held]
          : [{ id: "run-checker1", sessionId: "replaced", status: "running", startedAt: 1, acceptanceOf: run.id }, { ...held, sessionId: "another" }]));
        fs.renameSync(`${runs}.new`, runs);
      };
      write("running");
      let step = 0;
      const { bytes, rows } = await inTerminal(at, own, 120, {
        until: (o) => o.includes("the last word"),
        onOutput: (o) => {
          if (step === 0 && o.includes("I ran it with")) {
            step = 1;
            fs.rmSync(path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"));
            say("n1", `the last word is ${OLD}`);
          } else if (step === 1 && o.includes("1 line, not shown")) {
            step = 2;
            write("completed");
          }
        },
      });
      expect(step).toBe(2); // held first
      expect(rows.join("\n")).toContain("the last word is <secret:CHECK_DEPLOY>");
      expect(rows.join("\n")).not.toContain("not shown");
      expect(bytes).not.toContain("deploy words");
    }, 15_000);

    it.each([true, false])("keeps the last words of a run that ends readable: its copy goes a moment before the record says so (terminal: %s)", async (terminal) => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      await began({ value: OLD, own: "stored" });
      const runs = path.join(own, "data", "coding-agent-runs.json");
      let ended = false;
      const onOutput = (o: string) => {
        if (ended || !o.includes("I ran it with")) return;
        ended = true;
        say("end", `the last word is ${OLD}`);
        fs.rmSync(path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"));
        setTimeout(() => {
          fs.writeFileSync(`${runs}.new`, fs.readFileSync(runs, "utf8").replace('"running"', '"completed"'));
          fs.renameSync(`${runs}.new`, runs);
        }, 1400); // between two looks, later than the runner takes
      };
      const until = (o: string) => o.includes("the last word is") && o.includes("Run completed");
      const text = terminal
        ? (await inTerminal(at, own, 120, { until, onOutput })).bytes
        : (await watch([at, "run-k3x9q2ab"], { CLAWBOX_ROOT: own }, CEILING_MS, { until, onOutput })).out;
      expect(text).toContain("the last word is <secret:CHECK_DEPLOY>");
      expect(text).toContain("Run completed");
      expect(text).not.toContain("not shown");
      expect(text).not.toContain("deploy words");
    });

    it("masks a value of 8 characters that is shorter without its line marks, and no short line of it alone", async () => {
      await store.setSecret({ name: "CHECK_LINES", value: "k3\r\nZ\r\n7" });
      const patch = path.join(root, "projects", "marks.jsonl");
      const hunk = (start: number, lines: string[]) => ({ oldStart: start, newStart: start, lines });
      fs.writeFileSync(patch, [
        { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "c1", name: "Edit", input: { file_path: "/k" } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] }, toolUseResult: { structuredPatch: [
          hunk(1, ["+k3", "+Z", "+7"]), hunk(20, ["-k3\r", "-Z\r", "-7"]), hunk(40, ["+k3", "+alone", "+7"]),
        ] } },
      ].map((l) => JSON.stringify(l) + "\n").join(""));
      const { out } = await watch([patch], { CLAWBOX_ROOT: own }, CEILING_MS, { until: beat });
      for (const row of [" 1 + <secret:CHECK_LINES>", " 2 + ", " 3 + ", "20 - <secret:CHECK_LINES>", "21 - ", "22 - ", "40 + k3", "41 + alone", "42 + 7"]) expect(out).toMatch(new RegExp(`^ {5}${row.replace("+", "\\+").trimEnd()} *$`, "m"));
    });

    it("holds a checker's text back when its builder's copy is gone and no rule knows its keys", async () => {
      const builder = { id: "run-builder1", status: "completed", startedAt: 1, credentialsCopy: "c9", progress: ["Thinking…"] };
      const checker = { id: "run-checker1", sessionId: "replaced", status: "completed", startedAt: 1, acceptanceOf: builder.id };
      const write = (progress: string[]) => fs.writeFileSync(path.join(own, "data", "coding-agent-runs.json"), JSON.stringify([checker, { ...builder, progress }]));
      fs.mkdirSync(path.join(own, "data"), { recursive: true });
      const shown = async () => (await watch([at, checker.id], { CLAWBOX_ROOT: own }, CEILING_MS, { until: (o) => o.includes("Run completed") })).out;
      write(["Thinking…"]);
      expect(await shown()).toContain(`it says ${OLD} here`);
      write([RUNNER_STEP.mcpServers(["mail"])]);
      const out = await shown();
      expect(out).toContain(HELD);
      expect(out).not.toContain("deploy words");
    });

    it("masks a value of short lines in a diff, on the side that has it", async () => {
      await store.setSecret({ name: "CHECK_LINES", value: "ab12\ncd34\nef56\ngh78" });
      const patch = path.join(root, "projects", "short-lines.jsonl");
      fs.writeFileSync(patch, [
        { type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "c1", name: "Edit", input: { file_path: "/k" } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "c1", content: "ok" }] }, toolUseResult: { structuredPatch: [
          { oldStart: 1, newStart: 1, lines: [" first", " ab12", "-cd34", "+zz99", " ef56", " gh78", " last"] },
          { oldStart: 20, newStart: 20, lines: ["+ab12", "+cd34", "+ef56", "+gh78", "+after", "-\tgone"] },
        ] } },
      ].map((l) => JSON.stringify(l) + "\n").join(""));
      const { out } = await watch([patch], { CLAWBOX_ROOT: own }, CEILING_MS, { until: beat });
      for (const part of ["ab12", "cd34", "ef56", "gh78"]) expect(out, out).not.toContain(part);
      // Line numbers and the lines beside it are as they were.
      for (const row of [" 1   first", " 2   <secret:CHECK_LINES>", " 3 + zz99", " 6   last", "20 + <secret:CHECK_LINES>", "24 + after", "20 -    gone"]) expect(out).toContain(`     ${row}\n`);
      expect(out).toContain("Added 6 lines, removed 2 lines");
    });

    it("holds a finished run's text back when a secret was replaced: its copy went with its end", async () => {
      await store.setSecret({ name: "CHECK_DEPLOY", value: OLD, inject: true });
      await began({ value: OLD, own: "stored" }, { status: "completed" });
      fs.rmSync(path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"));
      expect(await pipe()).toContain("it says <secret:CHECK_DEPLOY> here");
      await store.setSecret({ name: "CHECK_DEPLOY", value: NEW });
      await expectHeld();
      // Nor when a resume without it took its name off the record: its feed still has it.
      await began({ value: OLD, own: "stored" }, { status: "completed", secretNames: [], secretScopes: {}, progress: [RUNNER_STEP.secretsInjected(["CHECK_DEPLOY"])] });
      fs.rmSync(path.join(own, "data", "coding-agent-streams", "run-k3x9q2ab.credentials"));
      await expectHeld();
    });
  });

  it("shows a call that never got a result as that, not as done", async () => {
    const elsewhere = workdir();
    const at = session("cut-short", [
      ["TodoWrite", { todos: [{ content: "The plan so far", status: "in_progress" }] }, "ok"],
      ["Edit", { file_path: "/a.txt", old_string: "a", new_string: "never written" }],
      ["TodoWrite", { todos: [{ content: "A plan nobody took", status: "in_progress" }] }],
      ["Write", { file_path: "/b.txt", content: "never written" }], // the last call of a run that is over
    ]);
    runsFile(elsewhere, { id: "run-k3x9q2ab", sessionId: "cut-short", status: "stopped", startedAt: 1 });
    const until = (o: string) => o.includes("Write") && times(o, "No result") >= 3;
    const { bytes, rows } = await inTerminal(at, elsewhere, 120, { until, settleMs: POLL_MS });
    for (const text of [(await watch([at], { CLAWBOX_ROOT: elsewhere }, CEILING_MS, { until, settleMs: POLL_MS, heartbeatS: 5 })).out, rows.join("\n")]) {
      for (const head of ["Update(/a.txt)", "Update Todos", "Write(/b.txt)"]) expect(text.replace(/\n+/g, "\n")).toContain(`● ${head}\n  ⎿  No result`);
      expect(times(text, "◼ The plan so far"), text).toBe(1);
      for (const part of ["never written", "A plan nobody took", "Added", "Wrote"]) expect(text).not.toContain(part);
    }
    expect(bytes).not.toContain("\u001b[38;2;78;186;101m● "); // the green of a call that went well
  });

  it.each(["knows when the run ended", "does not say when it ended"])("shows the result of a resumed run's call when the record is late and %s", async (how) => {
    const elsewhere = workdir();
    const at = session("late-record", [["Bash", { command: "echo one" }, "one"]]);
    const run = { id: "run-k3x9q2ab", sessionId: "late-record", status: "completed", startedAt: Date.now() - 9000, ...(how.startsWith("knows") ? { completedAt: Date.now() - 1000 } : {}) };
    runsFile(elsewhere, run);
    for (const terminal of [true, false]) {
      const before = fs.readFileSync(at, "utf8");
      let step = 0;
      const add = (type: string, message: Record<string, unknown>) => fs.appendFileSync(at, JSON.stringify({ type, timestamp: new Date().toISOString(), message }) + "\n");
      const onOutput = (o: string) => {
        if (step || !o.includes("Run completed")) return;
        step = 1;
        add("assistant", { id: "late", content: [{ type: "tool_use", id: "late1", name: "Bash", input: { command: "echo two" } }] });
        setTimeout(() => add("user", { content: [{ type: "tool_result", tool_use_id: "late1", content: "the real result" }] }), 5 * POLL_MS);
      };
      const until = (o: string) => o.includes("the real result");
      const text = terminal
        ? (await inTerminal(at, elsewhere, 120, { until, onOutput })).bytes
        : (await watch([at], { CLAWBOX_ROOT: elsewhere }, CEILING_MS, { until, onOutput })).out;
      expect(times(text, "the real result")).toBe(1);
      if (how.startsWith("knows")) expect(text).not.toContain("No result");
      fs.writeFileSync(at, before);
    }
  }, 20_000);

  it("opens a very long transcript on its last steps, without holding all of it in memory", async () => {
    const steps = 1200;
    const at = path.join(root, "projects", "long.jsonl");
    const file = fs.openSync(at, "w");
    fs.writeSync(file, JSON.stringify({ type: "user", message: { content: "The task" } }) + "\n");
    for (let i = 0; i < steps; i++) {
      fs.writeSync(file, [
        { type: "assistant", message: { id: `m${i}`, content: [{ type: "tool_use", id: `c${i}`, name: "Bash", input: { command: `echo ${i}` } }] } },
        { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `c${i}`, content: `out ${i}\n${"x".repeat(50_000)}` }] } },
      ].map((l) => JSON.stringify(l) + "\n").join(""));
    }
    fs.closeSync(file);
    let peak = 0;
    const { out } = await watch([at], { CLAWBOX_ROOT: root }, 25_000, {
      until: beat,
      onOutput: (o, pid) => { if (beat(o)) peak = Number(/VmHWM:\s+(\d+)/.exec(fs.readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024; },
    });
    expect(out).toContain("❯ The task\n\n… 1001 earlier steps not shown\n\n● Bash(echo 1000)\n  ⎿  out 1000\n");
    expect(out).toContain(`● Bash(echo ${steps - 1})`);
    expect(times(out, "● Bash(")).toBe(200);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThan(fs.statSync(at).size);
    fs.rmSync(at);
  }, 40_000);

  it("shows a refused to-do list as a refusal, once, and keeps the plan it had", async () => {
    const at = session("refused", [
      ["TodoWrite", { todos: [{ content: "The plan so far", status: "in_progress" }] }, "Todos have been modified"],
      ["TodoWrite", { todos: [{ content: "A plan nobody took", status: "in_progress" }] }, "Permission to use TodoWrite has been denied.", true],
    ]);
    const { rows } = await inTerminal(at, root, 120, { until: (o) => times(o, "Still working") + times(o, "The plan so far") >= 2 });
    for (const text of [(await read(at)).out, rows.join("\n")]) {
      expect(times(text, "● Update Todos\n  ⎿  Error: Permission to use TodoWrite has been denied."), text).toBe(1);
      expect(times(text, "denied")).toBe(1);
      expect(times(text, "◼ The plan so far")).toBe(1);
      expect(text).not.toContain("A plan nobody took");
    }
  });

  it("never counts a combining character narrower than the Terminal app draws it", async () => {
    const at = session("telugu", [["Bash", { command: "cat te" }, "\u0c15\u0c3c".repeat(60)]]);
    for (const cols of [40, 120]) {
      const { rows, ranOver } = await inTerminal(at, root, cols, { until: (o) => o.includes("\u0c15") });
      expect(ranOver, rows.join("\n")).toBe(0);
    }
  });

  it("keeps the status line and the entry at work on a phone's screen under a long to-do list", async () => {
    const todos = Array.from({ length: 8 }, (_, i) => ({
      content: `Entry ${i} ${"with many more words than fit one row ".repeat(3)}`, status: i < 2 ? "completed" : i === 2 ? "in_progress" : "pending",
    }));
    const at = session("long-list", [["TodoWrite", { todos }, "ok"], ["Bash", { command: `make ${"every target ".repeat(20)}` }]]);
    const { rows, ranOver } = await inTerminal(at, root, 40, { height: 24, until: (o) => times(o, "Entry 2") >= 2 });
    const screen = rows.slice(-24).join("\n");
    expect(ranOver, screen).toBe(0);
    expect(times(screen, "◼ Entry 2"), screen).toBe(1);
    expect(screen).toMatch(/[·✢✶✻✽] Entry 2/); // the status line, named after it
    expect(screen).toMatch(/turn \d/);
  });
});

// ── an OpenAI run: Codex's events, in Codex's form (TASK-4102) ───────────────

const THREAD = "0199a1b2-0000-7000-8000-00000000c0de";
const CODEX_RUN = "run-c0dex123";
type CodexEvent = Record<string, unknown>;
const jsonl = (lines: unknown[]) => lines.map((l) => JSON.stringify(l) + "\n").join("");

/** Codex's `exec --json` events, as codex-rs/exec/src/exec_events.rs (0.177.3) writes them. */
const item = (phase: "started" | "updated" | "completed", id: number, type: string, more: CodexEvent): CodexEvent => ({ type: `item.${phase}`, item: { id: `item_${id}`, type, ...more } });
const ran = (id: number, script: string, output: string, exit = 0): CodexEvent[] => {
  const command = `/bin/bash -lc '${script}'`;
  return [
    item("started", id, "command_execution", { command, aggregated_output: "", exit_code: null, status: "in_progress" }),
    item("completed", id, "command_execution", { command, aggregated_output: output, exit_code: exit, status: exit ? "failed" : "completed" }),
  ];
};
const changed = (id: number, ...paths: string[]) => item("completed", id, "file_change", { changes: paths.map((p) => ({ path: p, kind: "update" })), status: "completed" });
const planned = (phase: "started" | "updated" | "completed", ...done: boolean[]) =>
  item(phase, 3, "todo_list", { items: ["Scaffold", "Wire the loop", "Look at it"].map((text, i) => ({ text, completed: done[i] ?? false })) });
const said = (id: number, text: string) => item("completed", id, "agent_message", { text });
const opened = [{ type: "thread.started", thread_id: THREAD }, { type: "turn.started" }];

/** A box with one Codex run at work: its events, its record, and its thread's own file with the diffs. */
function codexBox(root: string, events: CodexEvent[], patches: [path: string, diff: string][] = [], run = {}): string {
  const streams = path.join(root, "data", "coding-agent-streams");
  const day = path.join(root, "data", "coding-agent-codex", "sessions", "2026", "12", "31");
  for (const dir of [streams, day]) fs.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  runsFile(root, { id: CODEX_RUN, provider: "openai", sessionId: THREAD, status: "running", startedAt: now - 192_000, lastActivityAt: now, directory: "/work/timer", task: "Build a countdown timer", ...run });
  const event = (payload: CodexEvent) => ({ timestamp: "2026-12-31T10:00:00Z", type: "event_msg", payload });
  const patch = (file: string, unified_diff: string, i = 0) =>
    event({ type: "item_completed", turn_id: "t1", completed_at_ms: now, item: { type: "FileChange", id: `call_${i}`, status: "completed", changes: { [file]: { type: "update", unified_diff, move_path: null } } } });
  fs.writeFileSync(path.join(day, `rollout-2026-12-31T10-00-00-${THREAD}.jsonl`), jsonl([
    event({ type: "task_started", turn_id: "t0" }),
    patch("/work/timer/timer.js", "@@ -1 +1 @@\n-an earlier turn\n+of this thread\n"),
    event({ type: "task_started", turn_id: "t1" }),
    ...patches.map(([file, diff], i) => patch(file, diff, i)),
  ]));
  const file = path.join(streams, `${CODEX_RUN}.jsonl`);
  fs.writeFileSync(file, jsonl([...opened, ...events]));
  return file;
}

describe("coding-run-preview, an OpenAI run in Codex's form", () => {
  const working = (out: string) => /(?:Working|Checking the clock) \(/.test(out);
  const plain = (file: string, root: string, env = {}) => watch([file], { CLAWBOX_ROOT: root, ...env }, CEILING_MS, { until: working });
  const steps = [
    item("completed", 0, "reasoning", { text: "**Checking the clock**\n\nThe loop comes first." }),
    ...ran(1, "ls src", "index.html\ntimer.js\n"),
    planned("started"),
    item("started", 2, "file_change", { changes: [{ path: "/work/timer/timer.js", kind: "update" }], status: "in_progress" }),
    changed(2, "/work/timer/timer.js"),
    planned("updated", true),
    changed(7, "/work/timer/clock.js"),
    ...ran(4, "npm run lint", "one warning", 1),
    ...ran(5, `echo START ${"many words ".repeat(60)}FINISH`, Array.from({ length: 90 }, (_, i) => `row ${i}`).join("\n")),
    said(6, LAST),
    planned("completed", true),
  ];
  const diffs: [string, string][] = [["/work/timer/timer.js", "@@ -7,2 +7,2 @@\n // the clock\n-let left = 10;\n+let left = 60;\n@@ -31 +31,2 @@\n tick();\n+draw();\n"], ["/work/timer/clock.js", "@@ -4 +3,0 @@\n-old();\n"]];
  let root: string;
  let file: string;
  beforeAll(() => {
    root = workdir();
    file = codexBox(root, steps, diffs);
  });

  it("shows a command with its result, a file change and the plan, each once", async () => {
    const { out } = await plain(file, root);
    for (const step of [
      ">_ OpenAI Codex · coding run, view only\n",
      "› Build a countdown timer\n",
      "• The loop comes first.\n",
      "• Ran ls src\n  └ index.html\n    timer.js\n",
      "• Edited timer.js (+2 -1)\n     7  // the clock\n     8 -let left = 10;\n     8 +let left = 60;\n       ⋮\n    31  tick();\n    32 +draw();\n",
      "• Edited clock.js (+0 -1)\n    4 -old();\n",
      "• Updated Plan\n  └ □ Scaffold\n    □ Wire the loop\n    □ Look at it\n",
      "• Updated Plan\n  └ ✔ Scaffold\n\n", // later, only what changed in it
      "• Ran npm run lint (exit 1)\n  └ one warning\n",
      `• ${LAST}\n`,
    ]) expect(times(out, step), `${step}\n---\n${out}`).toBe(1);
    expect(out).not.toContain("an earlier turn");
    expect(out).not.toContain("Claude");

    const { rows, bytes } = await inTerminal(file, root, 120, { until: (o) => o.includes(LAST) && o.includes("Look at it") });
    const screen = rows.join("\n");
    for (const once of ["• Ran ls src", "index.html", "• Edited timer.js (+2 -1)", "8 +let left = 60;", "• Updated Plan", "✔ Scaffold", "□ Wire the loop", "□ Look at it", LAST]) {
      expect(times(screen, once), `${once}\n---\n${screen}`).toBe(1);
    }
    expect(bytes).toContain("\u001b[32;1m• \u001b[0m\u001b[1mRan "); // Codex's green bullet on a command that went well
    expect(bytes).toContain("48;2;33;58;43m+"); // and its green ground under an added line
  });

  it("marks what it cut, and fits a phone's 40 columns and a desktop's 120", async () => {
    const { out } = await plain(file, root, { COLUMNS: "40" });
    expect(out).toMatch(/\n {2}│ … \+\d+ characters\n/);
    expect(out).not.toContain("FINISH");
    expect(out).toContain("row 2\n    … +87 lines\n");
    expect(out).not.toContain("row 3");
    expect(out).not.toContain("\u001b");
    expect(Math.max(...out.split("\n").map((l) => [...l].length))).toBeLessThanOrEqual(40);
    for (const cols of [40, 120]) {
      const { rows, ranOver } = await inTerminal(file, root, cols, { until: (o) => o.includes(LAST), resize: { cols: cols - 12, until: (o) => o.includes(LAST) } });
      expect(ranOver, rows.join("\n")).toBe(0);
      expect(times(rows.join("\n"), "• Ran ls src")).toBe(1);
    }
  });

  it("lets no escape code and no secret of the events, the diff or the task reach the screen", async () => {
    const box = workdir();
    vi.stubEnv("CLAWBOX_ROOT", box);
    vi.resetModules();
    const { setSecret } = await import("@/lib/project-secrets");
    await setSecret({ name: "DEPLOY_WORDS", value: STORED });
    vi.unstubAllEnvs();
    const at = codexBox(box, [
      ...ran(1, `curl -H "X-Key: ${TOKEN}" x.test \u001b]0;owned\u0007\u001b[2J`, `\u001b[31mred\u001b[0m\u009b5m ${TOKEN.slice(0, 9)}\u001b[1m${TOKEN.slice(9)} \u202ekey=${STORED.replace("monkey", "mon\u200bkey")} 日本語の行`),
      changed(2, "/work/timer/.env"),
      item("completed", 4, "mcp_tool_call", { server: "mail", tool: "send", arguments: { text: STORED }, result: { content: [{ type: "text", text: `sent \u001b[5m${TOKEN}` }], structured_content: null }, error: null, status: "completed" }),
      item("completed", 5, "reasoning", { text: `**Checking the clock**\n\nI use ${STORED}.` }),
      said(6, LAST),
    ], [["/work/timer/.env", `@@ -1 +1 @@\n-WORDS="old"\n+WORDS="${STORED}\u001b[2J"\n`]], { startedAt: Date.now(), secretNames: ["DEPLOY_WORDS"], secretScopes: { DEPLOY_WORDS: "@box" }, task: `Send it with ${STORED}` });
    const terminal = await inTerminal(at, box, 120, { until: (o) => o.includes(LAST) });
    const { out } = await plain(at, box);
    for (const text of [terminal.rows.join("\n"), out]) {
      expect(text).toContain("red [REDACTED] key=<secret:DEPLOY_WORDS> 日本語の行");
      expect(text).toContain('+WORDS="<secret:DEPLOY_WORDS>"');
      expect(text).toContain("Send it with <secret:DEPLOY_WORDS>");
      expect(text).toContain("• Called mail.send(");
    }
    for (const text of [terminal.bytes, out]) {
      for (const secret of [TOKEN, TOKEN.slice(9), STORED, "owned", "\u009b", "\u202e", "\u001b[5m", "\u001b[2J"]) expect(text).not.toContain(secret);
    }
  });

  it("holds the text back when the run's own secrets cannot be read", async () => {
    const box = workdir();
    const at = codexBox(box, steps, diffs, { secretNames: ["DEPLOY_WORDS"] });
    const { out } = await plain(at, box);
    expect(out).toContain("• Ran not shown\n  └ 2 lines, not shown: this run's secrets could not be read here");
    expect(out).toContain("• Edited a file, not shown (+2 -1)\n");
    for (const text of ["index.html", "timer", "Scaffold", "let left", LAST, "Checking the clock"]) expect(out).not.toContain(text);
  });

  it("names a changed file when its diff is not to be had", async () => {
    const box = workdir();
    const at = codexBox(box, [changed(1, "/work/timer/a.js", "/work/timer/b.js"), said(2, LAST)]);
    expect((await plain(at, box)).out).toContain("• Edited 2 files\n  └ a.js\n  └ b.js\n\n");
  });

  describe("the diffs in the thread's file", () => {
    const js = "/work/timer/a.js";
    const diff = (n: number, made: number) => ({ type: "event_msg", payload: { type: "item_completed", completed_at_ms: made, item: { type: "FileChange", status: "completed", changes: { [js]: { type: "update", unified_diff: `@@ -1 +1 @@\n-step ${n - 1}\n+step ${n}\n` } } } } });
    const drawn = (n: number) => `• Edited a.js (+1 -1)\n    1 -step ${n - 1}\n    1 +step ${n}\n`;
    const threadOf = (box: string) => path.join(box, "data", fs.readdirSync(path.join(box, "data"), { recursive: true, encoding: "utf8" }).find((f) => f.includes("rollout-"))!);

    it("never shows a diff that came too late under a later change of the same file", async () => {
      const box = workdir();
      const made = Date.now();
      const at = codexBox(box, [changed(1, js), changed(2, js)]);
      let late = false;
      const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
        heartbeatS: 1,
        onOutput: (o) => {
          if (late || times(o, "• Edited a.js") < 2) return;
          late = true; // both were drawn without their diff
          fs.appendFileSync(threadOf(box), jsonl([diff(1, made), diff(2, made)]));
          setTimeout(() => {
            fs.appendFileSync(threadOf(box), jsonl([diff(3, Date.now())]));
            fs.appendFileSync(at, jsonl([changed(3, js), said(4, LAST)]));
          }, 1500);
        },
        until: (o) => o.includes(LAST) && working(o),
      });
      expect(times(out, "• Edited a.js"), out).toBe(3);
      expect(out).toContain(drawn(3));
      expect(out).not.toMatch(/step [01]/);
    });

    it("tells a late diff that comes together with the next change from that change's own, which follows", async () => {
      const box = workdir();
      const made = Date.now();
      const at = codexBox(box, [changed(1, js)]);
      let next = false;
      const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
        heartbeatS: 1,
        onOutput: (o) => {
          if (next || !o.includes("• Edited a.js")) return;
          next = true;
          const second = Date.now();
          fs.appendFileSync(threadOf(box), jsonl([diff(1, made)]));
          fs.appendFileSync(at, jsonl([changed(2, js), said(4, LAST)]));
          setTimeout(() => fs.appendFileSync(threadOf(box), jsonl([diff(2, second)])), 700);
        },
        until: (o) => o.includes(LAST) && working(o),
      });
      expect(times(out, "• Edited a.js"), out).toBe(2);
      expect(out).toContain(drawn(2));
      expect(out).not.toContain("step 0");
    });

    it("shows a diff that comes with the next change under its own, when that change's never comes", async () => {
      const box = workdir();
      const made = Date.now();
      const at = codexBox(box, [changed(1, js)]);
      setTimeout(() => {
        fs.appendFileSync(at, jsonl([changed(2, js), said(4, LAST)]));
        fs.appendFileSync(threadOf(box), jsonl([diff(1, made)]));
      }, 700);
      const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, { heartbeatS: 1, until: (o) => o.includes(LAST) && working(o) });
      expect(out).toContain(`${drawn(1)}\n• Edited a.js\n\n• ${LAST}\n`);
      expect(times(out, "• Edited a.js"), out).toBe(2);
    });

    it("keeps the diffs of the later changes of a file when an earlier one never came", async () => {
      const box = workdir();
      const at = codexBox(box, [changed(1, js)]);
      let n = 1;
      const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
        heartbeatS: 1,
        onOutput: (o) => {
          if (n > 2 || times(o, "• Edited a.js") < n) return;
          n += 1;
          fs.appendFileSync(at, jsonl([changed(n, js), ...(n > 2 ? [said(4, LAST)] : [])]));
          fs.appendFileSync(threadOf(box), jsonl([diff(n, Date.now() - 1)]));
        },
        until: (o) => o.includes(LAST) && working(o),
      });
      expect(times(out, "• Edited a.js"), out).toBe(3);
      expect(out).toContain(drawn(2));
      expect(out).toContain(drawn(3));
    });

    // Codex 0.143 and older, in both forms it wrote.
    it("names the files once, never with a diff, when the changes do not say when they were made", async () => {
      const box = workdir();
      const at = codexBox(box, [changed(1, js), changed(2, js), ...ran(3, "ls src", "index.html"), said(4, LAST)]);
      const [one, two] = [1, 2].map((n) => diff(n, 0).payload.item);
      fs.appendFileSync(threadOf(box), jsonl([{ type: "item_completed", item: one }, { ...two, type: "patch_apply_end", success: true }].map((payload) => ({ type: "event_msg", payload }))));
      const { out } = await plain(at, box);
      expect(out).toContain(`• Edited a.js\n\n• Edited a.js\n\n• Ran ls src\n  └ index.html\n\n• ${LAST}\n`);
      expect(times(out, "• Edited a.js"), out).toBe(2);
      expect(out).not.toContain("step");
    });
  });

  it.each([
    ["in a new file", []],
    ["over the old one, already past its length", ran(1, "true", "x".repeat(2000))],
  ] as const)("goes on with the run's next attempt, which counts from 0 again: %s", async (_, more) => {
    const box = workdir();
    const at = codexBox(box, [...ran(0, "ls one", "first"), { type: "error", message: "Out of tokens" }, { type: "turn.failed", error: { message: "Out of tokens" } }]);
    fs.appendFileSync(at, '{"type":"item.st'); // it ended in the middle of a line
    let again = false;
    const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
      heartbeatS: 1,
      onOutput: (o) => {
        if (again || !o.includes("first")) return;
        again = true;
        if (!more.length) fs.rmSync(at);
        fs.writeFileSync(at, jsonl([...opened, ...ran(0, "ls two", "second"), ...more]));
      },
      until: (o) => o.includes("second") && working(o),
    });
    for (const once of ["› Build a countdown timer", "• Ran ls one\n  └ first\n", "Out of tokens", "• Ran ls two\n  └ second\n"]) expect(times(out, once), `${once}\n---\n${out}`).toBe(1);
  });

  it("shows a next attempt from its start when it came while the view waited for a diff", async () => {
    const box = workdir();
    const at = codexBox(box, ran(0, "ls one", "first"));
    let again = false;
    const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
      heartbeatS: 1,
      onOutput: (o) => {
        if (again || !o.includes("first")) return;
        again = true;
        fs.appendFileSync(at, jsonl([changed(1, "a.js")])); // its diff never comes: the view waits up to 2 s
        setTimeout(() => fs.writeFileSync(at, jsonl([...opened, ...ran(0, "ls two", "second"), ...ran(1, "true", "x".repeat(2000)), said(2, LAST)])), 900);
      },
      until: (o) => o.includes(LAST) && working(o),
    });
    expect(times(out, "• Ran ls two\n  └ second\n"), out).toBe(1);
  });

  it("shows the error of each attempt, also when the second fails with the same words", async () => {
    const box = workdir();
    const failed = [...opened, { type: "error", message: "Out of tokens" }, { type: "turn.failed", error: { message: "Out of tokens" } }];
    const at = codexBox(box, failed.slice(2));
    let again = false;
    const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
      heartbeatS: 1,
      onOutput: (o) => {
        if (again || !o.includes("Out of tokens")) return;
        again = true;
        fs.rmSync(at);
        fs.writeFileSync(at, jsonl([...failed, said(1, LAST)]));
      },
      until: (o) => o.includes(LAST) && working(o),
    });
    expect(times(out, "Out of tokens"), out).toBe(2);
  });

  it("does not keep the plan of a failed attempt for the next one", async () => {
    const box = workdir();
    const failed = [planned("started", true), { type: "turn.failed", error: { message: "Out of tokens" } }];
    const at = codexBox(box, failed);
    let again = false;
    const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
      heartbeatS: 1,
      onOutput: (o) => {
        if (again || !o.includes("Out of tokens")) return;
        again = true;
        fs.rmSync(at);
        fs.writeFileSync(at, jsonl([...opened, planned("started", true), said(4, LAST)]));
      },
      until: (o) => o.includes(LAST) && working(o),
    });
    expect(times(out, "Scaffold"), out).toBe(2); // the same plan again is the new attempt's own
  });

  it("keeps one live status line under the command at work, says how the run ended, and leaves its files alone", async () => {
    const box = workdir();
    const at = codexBox(box, [...steps, ran(8, "npm run build", "")[0]], diffs);
    const files = [at, ...fs.readdirSync(path.join(box, "data"), { recursive: true, encoding: "utf8" }).filter((f) => f.includes("rollout-")).map((f) => path.join(box, "data", f))];
    const before = files.map((f) => fs.readFileSync(f, "utf8"));
    const live = await inTerminal(at, box, 120, { until: (o) => times(o, "Checking the clock") >= 3 });
    expect(live.rows.filter((r) => /^[•◦] Checking the clock \(3m \d+s • last activity \d+s ago\)$/.test(r)), live.rows.join("\n")).toHaveLength(1);
    expect(times(live.rows.join("\n"), "• Running npm run build")).toBe(1);
    expect(live.code).toBe(0);
    expect(files.map((f) => fs.readFileSync(f, "utf8"))).toEqual(before);

    const now = Date.now();
    codexBox(box, steps, diffs, { status: "completed", startedAt: now - 192_000, completedAt: now });
    const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, { until: (o) => o.includes("Run completed") });
    expect(out).toContain("  Run completed • Worked for 3m 12s\n");
  });

  it("says how the run ended when its record has already moved to the older runs", async () => {
    const box = workdir();
    const at = codexBox(box, steps, diffs);
    let moved = false;
    const { out } = await watch([at], { CLAWBOX_ROOT: box }, CEILING_MS, {
      heartbeatS: 1,
      onOutput: (o) => {
        if (moved || !working(o)) return;
        moved = true;
        const runs = path.join(box, "data", "coding-agent-runs.json");
        const [run] = JSON.parse(fs.readFileSync(runs, "utf8"));
        const older = path.join(box, "data", "coding-agent-history");
        fs.mkdirSync(older);
        fs.writeFileSync(path.join(older, `${CODEX_RUN}.json`), JSON.stringify({ ...run, status: "completed", completedAt: run.startedAt + 192_000 }));
        runsFile(box, { id: "run-k3x9q2ab", status: "running" });
      },
      until: (o) => o.includes("Run completed"),
    });
    expect(out).toContain("  Run completed • Worked for 3m 12s\n");
  });

  it("keeps back a task's summary too while the run's secrets cannot be read", async () => {
    const box = workdir();
    const at = codexBox(box, steps, diffs, { task: "<task-notification><summary>plain words of it</summary></task-notification>", secretNames: ["DEPLOY_WORDS"], credentialsCopy: "c1" });
    const { out } = await plain(at, box);
    expect(out).toContain("• 1 line, not shown\n");
    expect(out).not.toContain("plain words of it");
  });
});
