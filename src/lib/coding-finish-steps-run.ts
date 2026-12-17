/**
 * Finish steps, the side-effecting half (./coding-finish-steps.ts is the pure
 * one): where a project's settings are stored, the owner's switch, and the
 * steps run in a run's sandbox.
 *
 * THE STORE is the box's config.json, beside the project's other settings (its
 * MCP servers, ./project-mcp-servers.ts): `coding_agent_project_finish_steps`
 * keyed by the same project scope, holding only what the owner CHANGED — a
 * project nobody touched has no row and runs what is detected. The owner's
 * switch for every project is `coding_agent_finish_steps`; absent is ON.
 */

import { execFile } from "child_process";
import { runChild } from "@/lib/child-run";
import { get as configGet, set as configSet, DATA_DIR } from "@/lib/config-store";
import { runSandboxed, type DeliverableSandbox, type SandboxedOutcome } from "@/lib/coding-deliverable-check";
import {
  applyProjectFinishStepsPatch,
  FINISH_STEP_OUTPUT_CHARS,
  GIT_IDENTITY_STEP_ID,
  parseProjectFinishSteps,
  planFinishSteps,
  type FinishStepOutcome,
  type FinishStepPhase,
  type FinishStepPlan,
  type ProjectFinishSteps,
  type ProjectFinishStepsPatch,
} from "@/lib/coding-finish-steps";
import { detectFinishSteps } from "@/lib/coding-finish-steps-detect";
import { hardlinkSharedNodeModules, linkSharedNodeModules } from "@/lib/coding-run-worktree";
import { repoCommandGuard, withDirLock } from "@/lib/coding-team-worktree";
import { readSuiteOutput } from "@/lib/coding-team-suite";
import { resolveCodingGitIdentity, type CodingGitIdentity } from "@/lib/coding-git-identity";
import { isProjectScope } from "@/lib/project-mcp-servers";
import path from "@/lib/runtime-path";
import fs from "fs/promises";

/** The owner's switch for every project. Absent means ON. */
export const FINISH_STEPS_CONFIG_KEY = "coding_agent_finish_steps";
/** Each project's changes to its detected steps, and its custom steps. */
export const PROJECT_FINISH_STEPS_KEY = "coding_agent_project_finish_steps";

/** Each step's time box: a lint is quick; tests and a build get the team suite gate's box. */
export const FINISH_STEP_TIMEOUT_MS: Readonly<Record<FinishStepPhase, number>> = { lint: 5 * 60_000, test: 15 * 60_000, build: 15 * 60_000 };
/** How long the commit-identity look may take. */
const GIT_LOOK_TIMEOUT_MS = 15_000;
/** How many commits a failed identity check names. */
const NAMED_COMMITS = 5;

/** The environment of the box's own git calls here: nothing of the server's beyond PATH and HOME. */
function gitEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/tmp",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    NO_COLOR: "1",
    LANG: "C",
  };
}

/** Is the owner's switch on? Anything but an explicit `false` is on. */
export async function readFinishStepsSwitch(): Promise<boolean> {
  return (await configGet(FINISH_STEPS_CONFIG_KEY)) !== false;
}

export async function setFinishStepsSwitch(on: unknown): Promise<boolean> {
  if (typeof on !== "boolean") throw new TypeError("The finish steps switch must be true or false.");
  await configSet(FINISH_STEPS_CONFIG_KEY, on);
  return on;
}

function storedMap(raw: unknown): Record<string, unknown> {
  const map = Object.create(null) as Record<string, unknown>;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (isProjectScope(k)) map[k] = v;
  }
  return map;
}

/** One project's stored changes; empty for a project nobody touched. */
export async function readProjectFinishSteps(project: string | null): Promise<ProjectFinishSteps> {
  if (!project || !isProjectScope(project)) return parseProjectFinishSteps(null);
  return parseProjectFinishSteps(storedMap(await configGet(PROJECT_FINISH_STEPS_KEY))[project]);
}

/** One write at a time: a read-modify-write across an await is not a write. */
let writing: Promise<unknown> = Promise.resolve();

/** Apply a CHECKED patch to one project's settings and store the answer. */
export function setProjectFinishSteps(project: string, patch: ProjectFinishStepsPatch): Promise<ProjectFinishSteps> {
  const mine = writing.then(async () => {
    if (!isProjectScope(project)) throw new TypeError("That is not a project name.");
    const map = storedMap(await configGet(PROJECT_FINISH_STEPS_KEY));
    const next = applyProjectFinishStepsPatch(parseProjectFinishSteps(map[project]), patch);
    // Only what differs from detection is a row: a project put back as it was has none.
    if (Object.keys(next.steps).length === 0 && next.custom.length === 0) delete map[project];
    else map[project] = { steps: { ...next.steps }, custom: next.custom };
    await configSet(PROJECT_FINISH_STEPS_KEY, { ...map });
    return next;
  });
  writing = mine.catch(() => undefined);
  return mine;
}

/** A removed project's row goes with it. */
export function deleteProjectFinishSteps(project: string): Promise<void> {
  const mine = writing.then(async () => {
    const map = storedMap(await configGet(PROJECT_FINISH_STEPS_KEY));
    if (!(project in map)) return;
    delete map[project];
    await configSet(PROJECT_FINISH_STEPS_KEY, { ...map });
  });
  writing = mine.catch(() => undefined);
  return mine;
}

/** The identity the box holds a run's commits to, as `Name <email>`, or null where none is set. */
async function identityFor(directory: string): Promise<CodingGitIdentity | null> {
  const found = await resolveCodingGitIdentity(directory).catch(() => null);
  return found?.ok && found.identity.source !== "placeholder" ? { name: found.identity.name, email: found.identity.email } : null;
}

/** The steps for a project at `directory`, detection and the owner's changes merged. */
export async function projectFinishStepsPlan(directory: string, project: string | null): Promise<FinishStepPlan[]> {
  const [detected, stored, identity] = await Promise.all([detectFinishSteps(directory), readProjectFinishSteps(project), identityFor(directory)]);
  return planFinishSteps(detected, stored, { identity: identity ? `${identity.name} <${identity.email}>` : null });
}

/**
 * Is `tool` an executable on this PATH? Looked up the way the shell would,
 * in the run's own environment — a tool the box does not have is a skipped
 * step, said as such, never a failure.
 */
export async function toolOnPath(tool: string, pathVar: string | undefined): Promise<boolean> {
  for (const dir of (pathVar ?? "").split(":").filter(Boolean)) {
    try {
      await fs.access(path.join(dir, tool), fs.constants.X_OK);
      return true;
    } catch {
      // Not in this one.
    }
  }
  return false;
}

/** The tail of a step's output, kept for the record and the card. */
function tail(output: string): string {
  return output.trim().slice(-FINISH_STEP_OUTPUT_CHARS);
}

function minutes(ms: number): string {
  const n = Math.max(1, Math.round(ms / 60_000));
  return `${n} minute${n === 1 ? "" : "s"}`;
}

/** One command's outcome, read. Pure — the tests feed it outcomes. */
export function readStepOutcome(step: Pick<FinishStepPlan, "id" | "name" | "command" | "phase">, ran: SandboxedOutcome, durationMs: number): FinishStepOutcome {
  const base = { id: step.id, name: step.name, command: step.command, durationMs, output: tail(ran.output) };
  if (ran.error !== null) return { ...base, result: "skipped", reason: `it could not be started: ${ran.error}` };
  if (ran.timedOut) return { ...base, result: "fail", reason: `it did not finish within ${minutes(FINISH_STEP_TIMEOUT_MS[step.phase])}` };
  // A unittest run the team suite gate would not judge — no test ran, or the
  // tests are written for pytest, which this box does not have — is the box
  // lacking a tool, not the run failing: the gate's own reading, reused.
  if (step.command.startsWith("python3 -m unittest")) {
    const suite = readSuiteOutput(step.command, ran, []);
    if (suite.kind === "unjudged") return { ...base, result: "skipped", reason: suite.reason };
  }
  if (ran.code === 0) return { ...base, result: "pass", reason: null };
  // 127 is the shell's "command not found", and rustup's proxy says a
  // component is missing in its own words: the box lacks the tool. Those
  // words count on a cargo step alone; another command that prints them failed.
  if (ran.code === 127 || (/^cargo\s/.test(step.command) && /error: '[^']+' is not installed for the toolchain/.test(ran.output))) {
    return { ...base, result: "skipped", reason: "a tool it needs is not installed on this box" };
  }
  return { ...base, result: "fail", reason: `it exited ${ran.code ?? "without a code"}` };
}

export interface RunFinishStepsOptions {
  /** The sandbox, asked for only once a command is about to run. */
  sandbox: () => Promise<DeliverableSandbox | null>;
  /** The commit the run started from: the identity check looks at what came after it. */
  since: string | null;
  /**
   * Where the run's line of work began — a Continue's first record's start —
   * and `since` when absent: a failing step is re-checked there.
   */
  startedFrom?: string | null;
  /** Each outcome as it lands — the runner's progress line. */
  onStep?: (outcome: FinishStepOutcome) => void;
}

/**
 * Run the plan in `directory`, in order, each command in the sandbox and its
 * time box. Every step runs even after one failed, so the one hand-back the
 * run gets names everything that is wrong. Never throws: a step the box could
 * not run is skipped with its reason.
 */
export async function runFinishSteps(directory: string, plan: readonly FinishStepPlan[], opts: RunFinishStepsOptions): Promise<FinishStepOutcome[]> {
  const outcomes: FinishStepOutcome[] = [];
  let box: DeliverableSandbox | null | undefined;
  const say = (outcome: FinishStepOutcome) => {
    outcomes.push(outcome);
    try { opts.onStep?.(outcome); } catch { /* a progress line never stops the steps */ }
  };
  for (const step of plan) {
    const base = { id: step.id, name: step.name, command: step.command, durationMs: 0, output: "" };
    if (!step.enabled) {
      say({ ...base, result: "skipped", reason: "switched off for this project" });
      continue;
    }
    const started = Date.now();
    if (step.id === GIT_IDENTITY_STEP_ID && step.source === "builtin") {
      say({ ...(await checkCommitIdentity(directory, opts.since)), id: step.id, name: step.name, command: step.command, durationMs: Date.now() - started });
      continue;
    }
    if (box === undefined) box = await opts.sandbox().catch(() => null);
    if (!box) {
      say({ ...base, result: "skipped", reason: "this box has no sandbox (setpriv) to run it in" });
      continue;
    }
    if (step.tool && !(await toolOnPath(step.tool, box.env.PATH))) {
      say({ ...base, result: "skipped", reason: `${step.tool} is not installed on this box` });
      continue;
    }
    let ran: SandboxedOutcome;
    try {
      ran = await runSandboxed(directory, step.command, box, { timeoutMs: FINISH_STEP_TIMEOUT_MS[step.phase], keepChars: FINISH_STEP_OUTPUT_CHARS * 4 });
    } catch (err) {
      ran = { code: null, output: "", timedOut: false, error: err instanceof Error ? err.message : String(err) };
    }
    const outcome = readStepOutcome(step, ran, Date.now() - started);
    // A failure the commit the run started from has too was there before the
    // run: shown, never held against it.
    const start = opts.startedFrom === undefined ? opts.since : opts.startedFrom;
    if (outcome.result === "fail" && start && (await failsAtStart(directory, step, ran, box, start))) {
      say({ ...outcome, result: "preexisting", reason: `${outcome.reason}, the same as on the commit the run started from (${start.slice(0, 7)}): the failure was there before the run` });
      continue;
    }
    say(outcome);
  }
  return outcomes;
}

/** How long making or removing the starting commit's worktree may take. */
const START_TREE_TIMEOUT_MS = 2 * 60_000;
/** How much of the run's ignored files the start's tree may be given; past it, no baseline. */
const MAX_COPIED_ENTRIES = 100_000;
const MAX_COPIED_BYTES = 2 * 1024 ** 3;

/**
 * Give the start's tree every file git ignores in the run's tree — what an
 * install script wrote outside node_modules, an earlier round's build — so a
 * step reads there what it read in the run. Copies, never links: a step may
 * rewrite them in place. node_modules is laid in on its own, and `.clawbox`
 * is the box's own (the run worktrees, this one among them). False, and no
 * baseline, when they cannot all be copied within the bounds above.
 */
async function copyIgnoredInputs(from: string, to: string, env: Record<string, string>): Promise<boolean> {
  // git's output as it is: runChild trims it, and a first path that starts
  // with a space would lose it — and could name a different file.
  const listed = await new Promise<string | null>((resolve) => {
    execFile("git", ["-C", from, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], {
      // The cast only because this repo's ProcessEnv augmentation insists on NODE_ENV, as in child-run.ts.
      env: env as unknown as NodeJS.ProcessEnv, timeout: GIT_LOOK_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: "utf8",
    }, (err: Error | null, stdout: string) => resolve(err ? null : stdout));
  });
  if (listed === null) return false;
  const paths = listed.split("\0").map((p) => p.replace(/\/$/, "")).filter((p) => p && p !== "node_modules" && p !== ".clawbox");
  let entries = 0;
  let bytes = 0;
  const measure = async (p: string): Promise<void> => {
    const st = await fs.lstat(p);
    entries += 1;
    if (st.isFile()) bytes += st.size;
    if (entries > MAX_COPIED_ENTRIES || bytes > MAX_COPIED_BYTES) throw new Error("too much to copy");
    if (st.isDirectory()) for (const name of await fs.readdir(p)) await measure(path.join(p, name));
  };
  // Only into the checkout itself: never through a link the start's tree
  // holds on the way (a tracked link to a folder elsewhere), never over or
  // through anything already at the destination.
  const realTo = await fs.realpath(to).catch(() => null);
  const staysInside = async (p: string): Promise<boolean> => {
    if (!realTo) return false;
    let at = to;
    for (const part of path.dirname(p).split("/").filter((s) => s && s !== ".")) {
      at = path.join(at, part);
      const st = await fs.lstat(at).catch(() => null);
      if (!st) break;
      if (st.isSymbolicLink()) return false;
    }
    const parent = await fs.realpath(path.dirname(path.join(to, p))).catch(() => null);
    if (parent && parent !== realTo && !parent.startsWith(`${realTo}${path.sep}`)) return false;
    return !(await fs.lstat(path.join(to, p)).then(() => true, () => false));
  };
  try {
    for (const p of paths) await measure(path.join(from, p));
    for (const p of paths) {
      if (!(await staysInside(p))) {
        console.warn(`[coding-finish-steps] no baseline: ${JSON.stringify(p)} would be copied through a link or over something already in the start's tree`);
        return false;
      }
      await fs.mkdir(path.dirname(path.join(to, p)), { recursive: true });
      await fs.cp(path.join(from, p), path.join(to, p), { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true, mode: fs.constants.COPYFILE_FICLONE });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Does a step that failed fail the same way on the commit the run started
 * from? Run once more — the same command, sandbox and time box — in a
 * temporary detached worktree of `since` beside the project's run worktrees,
 * with the run's node_modules laid in the way the run had it (a tree of hard
 * links, or the same link). The same way: the same exit code, or the time box
 * reached on both. The step's other inputs come along (`copyIgnoredInputs`):
 * a start that lacked them could fail for that alone, with the same exit
 * code, and excuse a real regression. False wherever that cannot be made
 * faithfully — the run's folder is not a repository's root or is ClawBox's
 * own checkout, the run changed its package.json or lockfile, the tree has
 * submodules, the dependencies or those inputs cannot be laid in, git
 * refuses — and the failure then stands as before.
 */
async function failsAtStart(directory: string, step: FinishStepPlan, ran: SandboxedOutcome, box: DeliverableSandbox, since: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/.test(since)) return false;
  // Nothing the repository's config names runs here — no hook, filter or
  // fsmonitor: these calls are outside the sandbox (repoCommandGuard).
  const guard = await repoCommandGuard(directory, gitEnv());
  if (!guard.ok) return false;
  const env = { ...gitEnv(), ...guard.env };
  const git = (args: string[], timeoutMs = GIT_LOOK_TIMEOUT_MS) => runChild("git", ["-C", directory, ...args], { timeoutMs, env });
  // The prefix last: empty at a repository's root, it is the line the output's trim takes.
  const where = await git(["rev-parse", "--git-common-dir", "--show-prefix"]);
  const [common, prefix = ""] = where.stdout.split("\n").map((l) => l.trim());
  if (where.code !== 0 || prefix !== "" || !common || path.basename(common) !== ".git") return false;
  const root = path.dirname(path.resolve(directory, common));
  if (root === path.dirname(DATA_DIR)) return false;
  // Dependencies the run changed (committed or not) would be laid into the
  // start's tree too: the step would not run there as it did before the run.
  const deps = ["--", ":(glob)**/package.json", "bun.lock", "bun.lockb", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"];
  if ((await git(["diff", "--quiet", since, ...deps])).code !== 0) return false;
  let at: string | null = null;
  try {
    const home = path.join(root, ".clawbox", "worktrees");
    await fs.mkdir(home, { recursive: true });
    at = await fs.mkdtemp(path.join(home, "finish-start-"));
    const fresh = at;
    if ((await withDirLock(root, () => git(["worktree", "add", "--detach", "--quiet", fresh, since], START_TREE_TIMEOUT_MS))).code !== 0) return false;
    if (await fs.access(path.join(at, ".gitmodules")).then(() => true, () => false)) return false;
    const tree = await fs.lstat(path.join(directory, "node_modules")).catch(() => null);
    if (tree?.isSymbolicLink() ? !linkSharedNodeModules(directory, at) : tree?.isDirectory() && !(await hardlinkSharedNodeModules(directory, at))) return false;
    if (!(await copyIgnoredInputs(directory, at, env))) return false;
    const there = await runSandboxed(at, step.command, box, { timeoutMs: FINISH_STEP_TIMEOUT_MS[step.phase], keepChars: FINISH_STEP_OUTPUT_CHARS * 4 });
    return readStepOutcome(step, there, 0).result === "fail" && there.timedOut === ran.timedOut && there.code === ran.code;
  } catch {
    return false;
  } finally {
    // Under the project's lock, as every other worktree add and removal on that
    // checkout is; a prune only where the remove failed.
    const made = at;
    if (made) {
      await withDirLock(root, async () => {
        if ((await git(["worktree", "remove", "--force", "--force", made], START_TREE_TIMEOUT_MS)).code === 0) return;
        await fs.rm(made, { recursive: true, force: true }).catch(() => undefined);
        await git(["worktree", "prune"]);
      });
    }
  }
}

/**
 * The built-in step: every commit since the run started is authored as the
 * identity the box commits as. Skipped where no identity is set, where the
 * starting commit is unknown, or where git could not be asked — the box's own
 * blind spots are never the run's failure.
 */
export async function checkCommitIdentity(directory: string, since: string | null): Promise<Pick<FinishStepOutcome, "result" | "reason" | "output">> {
  const expected = await identityFor(directory);
  if (!expected) return { result: "skipped", reason: "no git identity is set for this box", output: "" };
  if (!since || !/^[0-9a-f]{7,64}$/.test(since)) return { result: "skipped", reason: "the commit the run started from is not known", output: "" };
  const guard = await repoCommandGuard(directory, gitEnv());
  if (!guard.ok) return { result: "skipped", reason: "git could not list the run's commits", output: tail(guard.result.stderr) };
  const git = (args: string[]) => runChild("git", ["-C", directory, ...args], { timeoutMs: GIT_LOOK_TIMEOUT_MS, env: { ...gitEnv(), ...guard.env } });
  // Only what the run made: a merge's other side is someone else's work
  // (--first-parent; the run's own merge commit still counts), and so is what
  // HEAD moved onto without the run making it — a fast-forward, a rebase's new
  // base, a reset or checkout — as the reflog says, unless the run made that
  // commit itself. Its entries since HEAD was last at the starting commit
  // (newest first) only.
  const moves = await git(["log", "-g", "-n", "1000", "--format=%H%x09%gs", "HEAD"]);
  const reflog = moves.code === 0 ? moves.stdout.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 2 && /^[0-9a-f]{40,64}$/.test(p[0])) : [];
  const atStart = reflog.findIndex(([sha]) => sha.startsWith(since));
  const entries = atStart < 0 ? reflog : reflog.slice(0, atStart);
  const made = new Set(entries.filter(([, says]) => /^(?:commit|cherry-pick|revert)|\((?:pick|continue|squash|fixup|reword|edit)\)|: Merge made by/.test(says)).map(([sha]) => sha));
  const onto = [...new Set(entries.filter(([sha, says]) => !made.has(sha) && /: Fast-forward$|\(start\): checkout |^reset: moving to |^checkout: moving from /.test(says)).map(([sha]) => sha))];
  const r = await git(["log", "--first-parent", "--format=%H%x09%h%x09%an%x09%ae%x09%P", `${since}..HEAD`]);
  if (r.code !== 0) return { result: "skipped", reason: "git could not list the run's commits", output: tail(r.stderr) };
  const chain = r.stdout.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 5);
  // What those tips brought in is left out — but never a commit the run made,
  // even where a later fast-forward builds on it.
  let imported = new Set<string>();
  if (onto.length) {
    const brought = await git(["rev-list", ...onto, "--not", since]);
    if (brought.code !== 0) return { result: "skipped", reason: "git could not list the run's commits", output: tail(brought.stderr) };
    imported = new Set(brought.stdout.split("\n").filter(Boolean));
  }
  const commits = chain.filter(([sha]) => made.has(sha) || !imported.has(sha));
  if (!commits.length) return { result: "skipped", reason: "the run made no commits", output: "" };
  const wrong = commits.filter(([, , name, email]) => name !== expected.name || email.toLowerCase() !== expected.email.toLowerCase());
  if (!wrong.length) return { result: "pass", reason: null, output: "" };
  const named = wrong.slice(0, NAMED_COMMITS).map(([, sha, name, email]) => `${sha} ${name} <${email}>`);
  const more = wrong.length > NAMED_COMMITS ? `\n… and ${wrong.length - NAMED_COMMITS} more` : "";
  // The rebase hint rewrites everything after its base: given only where that
  // is the run's own commits alone — the top of the chain with nothing left
  // out between them, no merge among them, the base right below.
  const contiguous = commits.every(([sha], i) => chain[i][0] === sha);
  const below = commits[commits.length - 1][4];
  const base = below.startsWith(since) ? since : below.slice(0, 12);
  const hint = !contiguous || commits.some(([, , , , parents]) => parents.includes(" ")) || !base
    ? ""
    : `\nRe-author them, e.g. git rebase ${base} --exec "git commit --amend --no-edit --reset-author"`;
  return {
    result: "fail",
    reason: `${wrong.length} of the run's ${commits.length} commits are not authored as ${expected.name} <${expected.email}>`,
    output: tail(`${named.join("\n")}${more}${hint}`),
  };
}
