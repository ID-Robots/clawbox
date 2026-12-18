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

import { runChild } from "@/lib/child-run";
import { get as configGet, set as configSet } from "@/lib/config-store";
import { runSandboxed, type DeliverableSandbox, type SandboxedOutcome } from "@/lib/coding-deliverable-check";
import {
  applyProjectFinishStepsPatch,
  FINISH_STEP_OUTPUT_CHARS,
  GIT_IDENTITY_STEP_ID,
  parseProjectFinishSteps,
  planFinishSteps,
  PRE_EXISTING_REASON,
  type FinishStepOutcome,
  type FinishStepPhase,
  type FinishStepPlan,
  type ProjectFinishSteps,
  type ProjectFinishStepsPatch,
} from "@/lib/coding-finish-steps";
import { detectFinishSteps } from "@/lib/coding-finish-steps-detect";
import { readSuiteOutput } from "@/lib/coding-team-suite";
import { resolveCodingGitIdentity, type CodingGitIdentity } from "@/lib/coding-git-identity";
import { isProjectScope } from "@/lib/project-mcp-servers";
import path from "@/lib/runtime-path";
import fs from "fs/promises";
import os from "os";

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
/** A commit this much older than the run's start was not made by it: newestCommitSince's minute of clock slack. */
const OWN_COMMIT_SLACK_MS = 60_000;
/** How much of a detected step's output is read for the files it names; a longer one is not read as naming none. */
const READ_CHARS = 1_000_000;
/** How long checking out the commit the run started from may take. */
const CHECKOUT_TIMEOUT_MS = 2 * 60_000;
/**
 * Untracked folders a project's tools live in, lent (linked) to that checkout
 * so a lint or a test there runs with the same tools — never to a build, whose
 * generators (a `prisma generate`) would write the starting commit into them.
 */
const TOOL_DIRS = ["node_modules", ".venv", "venv"];
/** The largest ignored top-level file (a `.env`) copied into that checkout. */
const COPIED_FILE_BYTES = 1_000_000;
/** A starting commit as the record holds it. */
const COMMIT_RE = /^[0-9a-f]{7,64}$/;
/** What differs between two runs of the same failure: a date-time, a clock time, a duration. */
const TIME_RE = /\d{4}-\d\d-\d\d[T _]\d\d[:_]\d\d[:_]\d\d(?:[._]\d+)?Z?|\b\d{1,2}:\d\d:\d\d(?:\.\d+)?\b|\b\d+(?:\.\d+)?\s?(?:ms|s|secs?|seconds?|m|mins?|minutes?)\b/g;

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
  /** The commit the run started from: the identity check looks at what came after it, and a failing step is run on it once. */
  since: string | null;
  /** When the run started (ms): the identity check holds only the commits made since then to the identity. */
  startedAt?: number | null;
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
      say({ ...(await checkCommitIdentity(directory, opts.since, opts.startedAt ?? null)), id: step.id, name: step.name, command: step.command, durationMs: Date.now() - started });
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
    // The owner's own steps and commands are held as they always were; a detected one is judged on the run's own changes.
    const detected = step.source === "detected" && step.detectedCommand === null;
    let ran: SandboxedOutcome;
    try {
      // A detected step's output is kept whole enough to read which files it names (againstStart).
      ran = await runSandboxed(directory, step.command, box, { timeoutMs: FINISH_STEP_TIMEOUT_MS[step.phase], keepChars: detected ? READ_CHARS : FINISH_STEP_OUTPUT_CHARS * 4 });
    } catch (err) {
      ran = { code: null, output: "", timedOut: false, error: err instanceof Error ? err.message : String(err) };
    }
    const outcome = readStepOutcome(step, ran, Date.now() - started);
    say(outcome.result === "fail" && detected ? await againstStart(directory, step, ran, outcome, box, opts.since) : outcome);
  }
  return outcomes;
}

/**
 * A detected step that failed, run ONCE more on the commit the run started
 * from (TASK-3751): what the project already failed there is not the run's
 * failure. Failing there the same way — the same exit, and every line it
 * prints here printed there too; a time-out or a silent failure never is —
 * while none of the files it names is
 * one the run changed, it is skipped with that said — never the run's
 * failure, never handed back. A problem that names the run's own files fails
 * exactly as before. Where that cannot be told (no starting commit, no
 * checkout of it, a run there that could not be made), the failure stands as
 * it was, with why.
 */
async function againstStart(directory: string, step: FinishStepPlan, ran: SandboxedOutcome, failed: FinishStepOutcome, box: DeliverableSandbox, since: string | null): Promise<FinishStepOutcome> {
  if (!since || !COMMIT_RE.test(since)) {
    console.error(`[coding-finish-steps] ${step.name} failed and was not run on the starting commit: the commit the run started from is not known`);
    return failed;
  }
  const standing = (why: string): FinishStepOutcome => ({ ...failed, reason: `${failed.reason}; ${why}` });
  if (ran.output.length >= READ_CHARS) return standing("the starting commit was not checked: its output is too long to read whole");
  const files = await changedFiles(directory, since);
  if (!files) return standing("the starting commit was not checked: git could not list the run's files");
  const roots = [directory, await fs.realpath(directory).catch(() => directory)];
  if (namesAnyFile(ran.output, files, roots)) return failed;
  // Cut off wherever its time ran out, a time-out's output names no failure to compare: not run there at all.
  if (ran.timedOut) return standing("the starting commit was not checked: a time-out does not tell whether it is the same failure");
  const there = await runAtCommit(directory, since, step, box);
  if (typeof there === "string") return standing(`the starting commit could not be checked: ${there}`);
  const atStart = readStepOutcome(step, there, 0);
  if (atStart.result === "pass") return failed;
  if (atStart.result === "skipped") return standing(`the starting commit could not be checked: ${atStart.reason}`);
  if (there.code !== ran.code || there.timedOut !== ran.timedOut) return standing(`on the starting commit it fails differently: ${atStart.reason}`);
  if (there.cut) return standing("the starting commit was not checked: its output there is too long to read whole");
  // The same failure, not only the same exit: every line it prints here it printed there as often — a
  // failing test or a missing tool there is another failure. Read alike: no colour, folder, duration or clock time.
  const lines = (output: string): Map<string, number> => {
    let text = output.replace(/\u001b\[[0-9;]*m/g, "");
    for (const root of [...roots].sort((a, b) => b.length - a.length)) text = text.split(root).join("<folder>");
    const counts = new Map<string, number>();
    for (const line of text.replace(TIME_RE, "<time>").split("\n").map((l) => l.trim()).filter(Boolean)) counts.set(line, (counts.get(line) ?? 0) + 1);
    return counts;
  };
  const here = lines(ran.output);
  if (!here.size) return standing("it prints nothing here to compare with the starting commit's failure");
  const atStartLines = lines(there.output);
  const fresh = [...here].find(([line, n]) => (atStartLines.get(line) ?? 0) < n)?.[0];
  if (fresh !== undefined) return standing(`on the starting commit it fails differently: it does not print "${fresh.slice(0, 120)}" there`);
  return { ...failed, result: "skipped", reason: PRE_EXISTING_REASON };
}

/** The files the run changed, relative to `directory`: committed since `since`, not yet committed, or new. Null when git could not say. */
async function changedFiles(directory: string, since: string): Promise<string[] | null> {
  const [diff, untracked] = await Promise.all([
    gitLook(directory, ["diff", "--name-only", "--relative", "--no-renames", "-z", since]),
    gitLook(directory, ["ls-files", "--others", "--exclude-standard", "-z"]),
  ]);
  if (diff.code !== 0 || untracked.code !== 0) return null;
  return `${diff.stdout}\0${untracked.stdout}`.split("\0").filter(Boolean);
}

/**
 * Does a step's output name any of `files` (relative to its folder)? As
 * printed absolute under one of `roots`, relative or `./`-led; as the tail of
 * the file's path (a package's own lint printing `src/a.ts`); or inside a
 * longer printed path (a workspace member's `crates/foo/src/lib.rs`, a file
 * in a changed submodule) — leaning towards yes, which only keeps a failure
 * standing.
 */
export function namesAnyFile(output: string, files: readonly string[], roots: readonly string[]): boolean {
  let text = output.replace(/\u001b\[[0-9;]*m/g, "");
  for (const root of roots) text = text.split(`${root.replace(/\/+$/, "")}/`).join("");
  const named = new Set<string>();
  // Every path inside a printed one: its tails and its folders.
  const within = new Set<string>();
  for (const word of text.split(/[\s'"`()[\]{}<>,;]+/)) {
    const name = word.split(":")[0].replace(/^(\.\/)+/, "");
    if (!name) continue;
    named.add(name);
    for (let at = name.indexOf("/"); at !== -1; at = name.indexOf("/", at + 1)) {
      within.add(name.slice(at + 1));
      within.add(name.slice(0, at));
    }
  }
  return files.some((file) => {
    // A name the words above would split is looked for as it is.
    if (/[\s'"`()[\]{}<>,;:]/.test(file)) return text.includes(file);
    if (within.has(file)) return true;
    const tails = [file];
    for (let at = file.indexOf("/"); at !== -1; at = file.indexOf("/", at + 1)) tails.push(file.slice(at + 1));
    return tails.some((tail) => tail !== "" && named.has(tail));
  });
}

/**
 * The step's command run once on a checkout of `since`: a detached worktree
 * of the run's repository in a temporary folder, with the folder's small
 * ignored top-level files (a `.env`) copied and, for a lint or a test, its
 * tool folders lent; removed again afterwards. A string says why it could not
 * be run. Never throws.
 */
async function runAtCommit(directory: string, since: string, step: FinishStepPlan, box: DeliverableSandbox): Promise<(SandboxedOutcome & { cut: boolean }) | string> {
  const [prefix, ignored] = await Promise.all([
    gitLook(directory, ["rev-parse", "--show-prefix"]),
    gitLook(directory, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]),
  ]);
  if (prefix.code !== 0 || ignored.code !== 0) return "git could not read its repository";
  let tmp: string | null = null;
  const lent: string[] = [];
  try {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "clawbox-finish-start-"));
    const tree = path.join(tmp, "tree");
    // No hooks: the project's own post-checkout hook runs nowhere outside the sandbox.
    const add = await gitLook(directory, ["-c", "core.hooksPath=/dev/null", "worktree", "add", "--detach", "--quiet", tree, since], CHECKOUT_TIMEOUT_MS);
    if (add.code !== 0) return "git could not check it out";
    const where = path.join(tree, prefix.stdout.trim());
    // The starting commit may have the folder as a link out of the checkout: nothing is copied or run there.
    const [realTree, realWhere] = await Promise.all([fs.realpath(tree), fs.realpath(where)]);
    if (realWhere !== realTree && !realWhere.startsWith(`${realTree}${path.sep}`)) return "the project's folder there leads out of the checkout";
    // A folder comes back as `name/`; only files at the top are copied.
    for (const name of ignored.stdout.split("\0").filter((n) => n && !n.includes("/"))) {
      const from = path.join(directory, name);
      const stat = await fs.lstat(from).catch(() => null);
      if (stat?.isFile() && stat.size <= COPIED_FILE_BYTES && !(await exists(path.join(where, name)))) await fs.copyFile(from, path.join(where, name));
    }
    for (const name of step.phase === "build" ? [] : TOOL_DIRS) {
      const from = path.join(directory, name);
      const to = path.join(where, name);
      if ((await exists(from)) && !(await exists(to))) {
        await fs.symlink(from, to);
        lent.push(to);
      }
    }
    // Kept whole, as the run's own is, and with the checkout's paths printed as the run's folder: its lines are compared with those.
    const there = await runSandboxed(where, step.command, box, { timeoutMs: FINISH_STEP_TIMEOUT_MS[step.phase], keepChars: READ_CHARS });
    let output = there.output;
    for (const root of [...new Set([where, await fs.realpath(where).catch(() => where)])].sort((a, b) => b.length - a.length)) output = output.split(root).join(directory);
    // Whether only its tail was kept is told before the rewrite, which can shorten it.
    return { ...there, output, cut: there.output.length >= READ_CHARS };
  } catch (err) {
    return `the checkout could not be prepared: ${err instanceof Error ? err.message : String(err)}`;
  } finally {
    // The lent folders are unlinked first: nothing below ever walks into the run's own.
    for (const link of lent) await fs.unlink(link).catch(() => undefined);
    if (tmp) {
      // Twice forced: a checkout killed at its time box leaves the worktree locked.
      await gitLook(directory, ["worktree", "remove", "--force", "--force", path.join(tmp, "tree")], CHECKOUT_TIMEOUT_MS).catch(() => null);
      await fs.rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(() => true, () => false);
}

/** A git look in `directory`, with no prompt, no system config and no colour. */
function gitLook(directory: string, args: string[], timeoutMs: number = GIT_LOOK_TIMEOUT_MS) {
  return runChild("git", ["-C", directory, ...args], {
    timeoutMs,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      NO_COLOR: "1",
      LANG: "C",
    },
  });
}

/**
 * The built-in step: every commit the run made is authored as the identity
 * the box commits as. Skipped where no identity is set, where the starting
 * commit is unknown, or where git could not be asked — the box's own blind
 * spots are never the run's failure.
 *
 * Only the run's OWN commits (TASK-3751): one authored before the run
 * started (`startedAt`) — on a pull request's branch it reset, fast-forwarded
 * or rebased onto, on a base it merged — is someone else's, and not judged.
 */
export async function checkCommitIdentity(directory: string, since: string | null, startedAt: number | null = null): Promise<Pick<FinishStepOutcome, "result" | "reason" | "output">> {
  const expected = await identityFor(directory);
  if (!expected) return { result: "skipped", reason: "no git identity is set for this box", output: "" };
  if (!since || !COMMIT_RE.test(since)) return { result: "skipped", reason: "the commit the run started from is not known", output: "" };
  // The author's time: a rebase or a cherry-pick of someone else's commit gives it a new committer's time, never a new author's.
  const r = await gitLook(directory, ["log", "--no-merges", "--format=%h%x09%an%x09%ae%x09%at", `${since}..HEAD`]);
  if (r.code !== 0) return { result: "skipped", reason: "git could not list the run's commits", output: tail(r.stderr) };
  const listed = r.stdout.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 4);
  const commits = startedAt === null ? listed : listed.filter(([, , , at]) => Number(at) * 1000 >= startedAt - OWN_COMMIT_SLACK_MS);
  const before = listed.length - commits.length;
  if (!commits.length) return { result: "skipped", reason: "the run made no commits", output: "" };
  const wrong = commits.filter(([, name, email]) => name !== expected.name || email.toLowerCase() !== expected.email.toLowerCase());
  if (!wrong.length) return { result: "pass", reason: null, output: "" };
  const named = wrong.slice(0, NAMED_COMMITS).map(([sha, name, email]) => `${sha} ${name} <${email}>`);
  const more = wrong.length > NAMED_COMMITS ? `\n… and ${wrong.length - NAMED_COMMITS} more` : "";
  return {
    result: "fail",
    reason: `${wrong.length} of the run's ${commits.length} commits are not authored as ${expected.name} <${expected.email}>`,
    output: tail(before
      ? `${named.join("\n")}${more}\nRe-author only these; the ${before} commit${before === 1 ? "" : "s"} from before the run started ${before === 1 ? "is" : "are"} not the run's, leave ${before === 1 ? "it" : "them"} as ${before === 1 ? "it is" : "they are"}.`
      : `${named.join("\n")}${more}\nRe-author them, e.g. git rebase ${since} --exec "git commit --amend --no-edit --reset-author"`),
  };
}
