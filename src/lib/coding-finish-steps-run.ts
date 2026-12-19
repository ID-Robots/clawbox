/**
 * Finish steps, the side-effecting half (./coding-finish-steps.ts is the pure
 * one): where a project's settings are stored, the owner's switch, and the
 * steps run in a run's sandbox — on the run's own change, at the lowest
 * priority, at most MAX_FINISH_ROUNDS runs at a time (TASK-3760).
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
  MAX_FINISH_STEP_COMMAND_CHARS,
  parseProjectFinishSteps,
  planFinishSteps,
  scopedPassReason,
  scopeFinishStep,
  type FinishStepOutcome,
  type FinishStepPhase,
  type FinishStepPlan,
  type ProjectFinishSteps,
  type ProjectFinishStepsPatch,
} from "@/lib/coding-finish-steps";
import { detectFinishSteps } from "@/lib/coding-finish-steps-detect";
import { finishStepLauncher, finishStepScopeToken, SCOPE_REFUSED, scopeEnv, stopUnit } from "@/lib/coding-run-unit";
import { readSuiteOutput } from "@/lib/coding-team-suite";
import { configuredCodingGitIdentity, resolveCodingGitIdentity, type CodingGitIdentity } from "@/lib/coding-git-identity";
import { processStore } from "@/lib/process-store";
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
/** A commit this much older than the run's start was not made by it: newestCommitSince's minute of clock slack. */
const OWN_COMMIT_SLACK_MS = 60_000;
/** A commit as git names it, and as the record holds the run's starting one. */
const COMMIT_RE = /^[0-9a-f]{7,64}$/;
/** A branch name this hands to git: no option, no range. */
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** At most this many runs' finish steps at a time, box-wide: the rest wait their turn. */
export const MAX_FINISH_ROUNDS = 2;
/** vitest's and jest's own words for a selection that held no test (`--passWithNoTests` still exits 0). */
const NO_TESTS_RAN = /No test files found|No tests found/;
/** eslint naming a plugin, parser, config or module it could not load. */
const LINTER_PREREQUISITE_MISSING = /Cannot find (?:module|package)|ERR_MODULE_NOT_FOUND|couldn't find (?:the )?(?:plugin|config|parser)|Failed to load (?:plugin|parser|config)/i;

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
 * in the run's own environment — a tool the box does not have is a step not
 * judged, said as such, never a failure.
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

/** A command as the record shows it: a scoped one can name hundreds of files. */
function shownCommand(command: string): string {
  return command.length > MAX_FINISH_STEP_COMMAND_CHARS ? `${command.slice(0, MAX_FINISH_STEP_COMMAND_CHARS - 1)}…` : command;
}

/**
 * One command's outcome, read. Pure — the tests feed it outcomes. What says
 * nothing about the run's change — the command could not start, a tool is
 * missing, it ran out of time on a loaded box, unittest ran no test — is NOT
 * JUDGED, never a pass and never a failure.
 */
export function readStepOutcome(step: Pick<FinishStepPlan, "id" | "name" | "command" | "phase">, ran: SandboxedOutcome, durationMs: number): FinishStepOutcome {
  const base = { id: step.id, name: step.name, command: step.command, durationMs, output: tail(ran.output) };
  if (ran.error !== null) return { ...base, result: "not_judged", reason: `it could not be started: ${ran.error}` };
  if (ran.timedOut) return { ...base, result: "not_judged", reason: `it did not finish within ${minutes(FINISH_STEP_TIMEOUT_MS[step.phase])}` };
  // A unittest run the team suite gate would not judge — no test ran, or the
  // tests are written for pytest, which this box does not have — is the box
  // lacking a tool, not the run failing: the gate's own reading, reused.
  if (step.command.includes("python3 -m unittest") || step.command.includes("unittest.main(")) {
    const suite = readSuiteOutput("python3 -m unittest", ran, []);
    if (suite.kind === "unjudged") return { ...base, result: "not_judged", reason: suite.reason };
  }
  if (ran.code === 0) return { ...base, result: "pass", reason: null };
  // 127 is the shell's "command not found", and rustup's proxy says a
  // component is missing in its own words: the box lacks the tool. Those
  // words count on a cargo step alone; another command that prints them failed.
  if (ran.code === 127 || (/^cargo\s/.test(step.command) && /error: '[^']+' is not installed for the toolchain/.test(ran.output))) {
    return { ...base, result: "not_judged", reason: "a tool it needs is not installed on this box" };
  }
  return { ...base, result: "fail", reason: `it exited ${ran.code ?? "without a code"}` };
}

export interface RunFinishStepsOptions {
  /** The sandbox, asked for only once a command is about to run. */
  sandbox: () => Promise<DeliverableSandbox | null>;
  /** The commit the run started from: where its change is counted from when the branch it built on gives no merge-base. */
  since: string | null;
  /** The branch the run built on — its copy's base, else its pull request's: its change is counted from the merge-base with it. */
  base?: string | null;
  /** When the run started (ms): the identity check judges only the commits made since. */
  startedAt?: number | null;
  /** Authors the run or its task set: the identity check accepts them beside the box's and the project's own. */
  authors?: readonly CodingGitIdentity[];
  /** Names each command's scope of its own (finishStepLauncher); without it a command still runs at low priority. */
  runId?: string;
  /** The owner stopped the run: the steps not run yet are not judged. */
  stopped?: () => boolean;
  /** Each outcome as it lands — the runner's progress line. */
  onStep?: (outcome: FinishStepOutcome) => void;
}

/** The tools a scoped node step runs from the project's own node_modules. */
const LOCAL_TOOL: Readonly<Partial<Record<NonNullable<FinishStepPlan["scope"]>, string>>> = {
  eslint: "node_modules/.bin/eslint",
  vitest: "node_modules/.bin/vitest",
  jest: "node_modules/.bin/jest",
};

/**
 * Run the plan in `directory`, in order, ONE round (TASK-3760). The owner's
 * own commands and custom steps run as given; a detected step judges only the
 * run's change — the files changed since the merge-base with the branch it
 * built on (`runChange`) — through its scope, or runs whole only where the
 * project marks it cheap, and is otherwise not judged. Every command runs in
 * the sandbox and its time box, at the lowest priority and, where systemd can
 * give it one, in a scope of its own. Never throws: a step the box could not
 * run is not judged, with its reason.
 */
export async function runFinishSteps(directory: string, plan: readonly FinishStepPlan[], opts: RunFinishStepsOptions): Promise<FinishStepOutcome[]> {
  const outcomes: FinishStepOutcome[] = [];
  let box: DeliverableSandbox | null | undefined;
  let change: RunChange | undefined;
  let commands = 0;
  // Off for the rest of the round once a command's failure read like systemd turning its scope away.
  let scopes = true;
  const stoppedFirst = "the owner stopped the run first";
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
    if (opts.stopped?.()) {
      say({ ...base, result: "not_judged", reason: stoppedFirst });
      continue;
    }
    const started = Date.now();
    change ??= await runChange(directory, opts.base ?? null, opts.since, opts.startedAt ?? null);
    if (step.id === GIT_IDENTITY_STEP_ID && step.source === "builtin") {
      say({ ...(await checkCommitIdentity(directory, change.from, opts.startedAt ?? null, opts.authors ?? [])), id: step.id, name: step.name, command: step.command, durationMs: Date.now() - started });
      continue;
    }
    // A detected step judges the run's own change; the owner's command runs as given.
    const detected = step.source === "detected" && step.detectedCommand === null;
    let command = step.command;
    let files = 0;
    if (detected && step.scope) {
      if (!change.files) {
        say({ ...base, result: "not_judged", reason: change.unknownStart ? "the commit the run started from is not known" : "git could not list the files the run changed" });
        continue;
      }
      const scoped = scopeFinishStep(step.scope, change.files);
      if ("result" in scoped) {
        say({ ...base, result: scoped.result, reason: scoped.reason });
        continue;
      }
      command = scoped.command;
      files = scoped.files;
    } else if (detected && !step.cheap) {
      say({ ...base, result: "not_judged", reason: "it cannot be limited to the files the run changed, and runs whole only where the project marks it cheap" });
      continue;
    }
    const shown = { ...base, command: shownCommand(command) };
    if (detected && step.id.startsWith("node-") && !(await exists(path.join(directory, "node_modules")))) {
      say({ ...shown, result: "not_judged", reason: "node_modules is not installed in this folder" });
      continue;
    }
    const local = detected && step.scope ? LOCAL_TOOL[step.scope] : undefined;
    if (local && !(await executable(path.join(directory, local)))) {
      say({ ...shown, result: "not_judged", reason: `${local} is not installed in this folder` });
      continue;
    }
    if (box === undefined) box = await opts.sandbox().catch(() => null);
    if (!box) {
      say({ ...shown, result: "not_judged", reason: "this box has no sandbox (setpriv) to run it in" });
      continue;
    }
    if (!local && step.tool && !(await toolOnPath(step.tool, box.env.PATH))) {
      say({ ...shown, result: "not_judged", reason: `${step.tool} is not installed on this box` });
      continue;
    }
    const launch = await finishStepLauncher(opts.runId && scopes ? finishStepScopeToken(opts.runId, commands++) : null).catch(() => ({ prefix: [], unit: null }));
    // A Stop that came while the sandbox and the launcher were made ready: nothing starts.
    if (opts.stopped?.()) {
      say({ ...shown, result: "not_judged", reason: stoppedFirst });
      continue;
    }
    const ran = await runOnce(directory, command, box, step.phase, launch);
    // It reads like systemd turning the scope away — but the command may have
    // started and printed those words itself, so it is NEVER run again (a
    // second run could hide the first one's failure) and the box-wide refusal
    // is not noted. Its result stands; the rest of this round runs without scopes.
    if (launch.unit && ran.code !== 0 && !ran.timedOut && SCOPE_REFUSED.test(ran.output)) scopes = false;
    let outcome: FinishStepOutcome = { ...readStepOutcome({ ...step, command }, ran, Date.now() - started), command: shown.command };
    // `--passWithNoTests` exits 0 on a selection with no test in it: nothing ran, so nothing passed.
    if (detected && (step.scope === "vitest" || step.scope === "jest") && outcome.result === "pass" && NO_TESTS_RAN.test(ran.output)) {
      outcome = { ...outcome, result: "skipped", reason: "no test is related to the files the run changed" };
    } else if (detected && step.scope && outcome.result === "pass") {
      outcome = { ...outcome, reason: scopedPassReason(step.scope, files) };
    }
    // eslint's 2 is a crash: not judged only where it names a plugin or module
    // it could not load — a configuration the run broke stays its failure.
    if (detected && step.scope === "eslint" && outcome.result === "fail" && ran.code === 2 && LINTER_PREREQUISITE_MISSING.test(ran.output)) {
      outcome = { ...outcome, result: "not_judged", reason: "the linter could not run here (exit 2: a plugin or module it needs is missing)" };
    }
    say(outcome);
  }
  return outcomes;
}

/** One command of a step, launched as `launch` says; its scope is stopped once it is over, so nothing it started is left. */
async function runOnce(directory: string, command: string, box: DeliverableSandbox, phase: FinishStepPhase, launch: { prefix: string[]; unit: string | null }): Promise<SandboxedOutcome> {
  try {
    // A `--user` systemd-run needs the user manager's runtime folder to find it.
    const sandbox = launch.unit ? { ...box, env: scopeEnv(box.env) } : box;
    return await runSandboxed(directory, command, sandbox, { timeoutMs: FINISH_STEP_TIMEOUT_MS[phase], keepChars: FINISH_STEP_OUTPUT_CHARS * 4, prefix: launch.prefix });
  } catch (err) {
    return { code: null, output: "", timedOut: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (launch.unit) await stopUnit(launch.unit).catch(() => false);
  }
}

async function exists(p: string): Promise<boolean> {
  return fs.access(p).then(() => true, () => false);
}

async function executable(p: string): Promise<boolean> {
  return fs.access(p, fs.constants.X_OK).then(() => true, () => false);
}

/**
 * A git look in `directory`, with no prompt, no system config, no colour and
 * no fsmonitor helper and no signature check: the run can write its
 * folder's .git/config, and a helper or gpg.program named there would run
 * as the web server (as store-publish.ts's ls-files).
 * `raw`: stdout as git wrote it, for NUL-delimited paths.
 */
function gitLook(directory: string, args: string[], raw = false) {
  return runChild("git", ["-C", directory, "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", ...args], {
    timeoutMs: GIT_LOOK_TIMEOUT_MS,
    rawStdout: raw,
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
 * The run's own change: the commit it is counted from (null where none is
 * known) and its files, relative to the folder (null where git could not say,
 * or — `unknownStart` — where the starting point is not known).
 */
interface RunChange {
  from: string | null;
  files: string[] | null;
  unknownStart?: true;
}

/**
 * What the run changed: the files that differ from the merge-base with the
 * branch it built on (`mergeBaseWith`, else the commit it started from) —
 * committed, not yet committed, or new and not ignored. Deleted files are
 * not in it: there is nothing left to lint. With no starting point known, it
 * is counted from git's empty tree only where the repository was unborn when
 * the run started (`bornSince`); otherwise there is no list — never an empty one.
 */
export async function runChange(directory: string, base: string | null, since: string | null, startedAt: number | null = null): Promise<RunChange> {
  const start = since && COMMIT_RE.test(since) ? since : null;
  const from = (await mergeBaseWith(directory, base, start)) ?? start;
  let against = from;
  if (!against) {
    if (!(await bornSince(directory, startedAt))) return { from, files: null, unknownStart: true };
    const empty = await gitLook(directory, ["hash-object", "-t", "tree", "/dev/null"]);
    if (empty.code !== 0 || !COMMIT_RE.test(empty.stdout.trim())) return { from, files: null };
    against = empty.stdout.trim();
  }
  const [diff, untracked] = await Promise.all([
    gitLook(directory, ["diff", "--name-only", "--relative", "--no-renames", "--diff-filter=d", "-z", against], true),
    gitLook(directory, ["ls-files", "--others", "--exclude-standard", "-z"], true),
  ]);
  if (diff.code !== 0 || untracked.code !== 0) return { from, files: null };
  return { from, files: [...new Set(`${diff.stdout}\0${untracked.stdout}`.split("\0").filter(Boolean))] };
}

/**
 * Was the repository unborn when the run started? Still unborn, or every
 * commit HEAD holds authored since the run started — the only history a run
 * that started in an empty repository can have. False whenever git cannot say.
 */
async function bornSince(directory: string, startedAt: number | null): Promise<boolean> {
  if (startedAt === null) return false;
  const head = await gitLook(directory, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  // `--verify --quiet` exits 1, saying nothing, for a HEAD with no commit yet.
  if (head.code === 1 && !head.stdout && !head.stderr) return true;
  if (head.code !== 0) return false;
  const log = await gitLook(directory, ["log", "--format=%at", "HEAD"]);
  if (log.code !== 0) return false;
  const times = log.stdout.split("\n").filter(Boolean).map(Number);
  return times.length > 0 && times.every((at) => Number.isFinite(at) && at * 1000 >= startedAt - OWN_COMMIT_SLACK_MS);
}

/**
 * Where HEAD meets the branch the run built on — the merge-base with `<base>`
 * or `origin/<base>` that the run's history reaches furthest along (the one
 * that descends from the other), so neither what a rebase onto upstream
 * brought in nor what the local base held when the run started counts as the
 * run's — or null where there is none to use: no base, no such branch, or one
 * that already holds HEAD (a run that committed on its base itself, whose own
 * commits the merge-base would hide). A run that committed on its local base
 * counts from origin's meeting point only where that lies after `start`, the
 * commit it started from (what it pulled from upstream meanwhile); else null.
 */
async function mergeBaseWith(directory: string, base: string | null, start: string | null): Promise<string | null> {
  if (!base || !BRANCH_RE.test(base) || base.includes("..")) return null;
  const head = (await gitLook(directory, ["rev-parse", "HEAD"])).stdout.trim();
  const met: string[] = [];
  let onBase = false;
  for (const ref of [base, `origin/${base}`]) {
    const r = await gitLook(directory, ["merge-base", "HEAD", `${ref}^{commit}`]);
    const found = r.stdout.trim();
    if (r.code !== 0 || !COMMIT_RE.test(found)) continue;
    if (found === head) {
      if (ref !== base) return null;
      onBase = true;
      continue;
    }
    if (!met.includes(found)) met.push(found);
  }
  if (onBase) {
    const after = met[0] && start && met[0] !== start && (await gitLook(directory, ["merge-base", "--is-ancestor", start, met[0]])).code === 0;
    return after ? met[0] : null;
  }
  if (met.length < 2) return met[0] ?? null;
  // Two different meeting points: the later one; apart (a criss-cross), the local base's.
  return (await gitLook(directory, ["merge-base", "--is-ancestor", met[0], met[1]])).code === 0 ? met[1] : met[0];
}

/** One identity from git's config at one level, or null. */
async function configIdentity(directory: string, level: "--local" | "--global"): Promise<CodingGitIdentity | null> {
  const [name, email] = await Promise.all([gitLook(directory, ["config", level, "--get", "user.name"]), gitLook(directory, ["config", level, "--get", "user.email"])]);
  return name.code === 0 && email.code === 0 && name.stdout.trim() && email.stdout.trim() ? { name: name.stdout.trim(), email: email.stdout.trim() } : null;
}

/**
 * Whom the run's commits may be authored as: the identity the box commits as
 * in this folder, the owner's setting, the box's own git identity, the
 * project's repo-local one, and an author the run or its task set.
 */
async function acceptedAuthors(directory: string, authors: readonly CodingGitIdentity[]): Promise<CodingGitIdentity[]> {
  const found = await Promise.all([
    identityFor(directory),
    configuredCodingGitIdentity().catch(() => null),
    configIdentity(directory, "--global"),
    configIdentity(directory, "--local"),
  ]);
  const out: CodingGitIdentity[] = [];
  for (const id of [...found, ...authors]) {
    if (id && !out.some((o) => o.name === id.name && o.email.toLowerCase() === id.email.toLowerCase())) out.push(id);
  }
  return out;
}

/**
 * The built-in step: the commits the RUN made are authored as an identity it
 * may use (`acceptedAuthors`). Only its own (TASK-3760): first-parent and no
 * merges between `from` (the merge-base with the branch it built on) and
 * HEAD — a merge's other side is someone else's work — and authored since
 * the run started (`startedAt`), so commits a rebase or a reset brought in
 * are not judged. Not judged where no identity is set, the starting point is
 * unknown, or git could not be asked — the box's own blind spots are never the
 * run's failure.
 */
export async function checkCommitIdentity(directory: string, from: string | null, startedAt: number | null = null, authors: readonly CodingGitIdentity[] = []): Promise<Pick<FinishStepOutcome, "result" | "reason" | "output">> {
  const accepted = await acceptedAuthors(directory, authors);
  if (!accepted.length) return { result: "not_judged", reason: "no git identity is set for this box", output: "" };
  if (!from || !COMMIT_RE.test(from)) return { result: "not_judged", reason: "the commit the run started from is not known", output: "" };
  // The author's time: a rebase or a cherry-pick of someone else's commit gives it a new committer's time, never a new author's.
  const r = await gitLook(directory, ["log", "--first-parent", "--no-merges", "--format=%h%x09%an%x09%ae%x09%at", `${from}..HEAD`]);
  if (r.code !== 0) return { result: "not_judged", reason: "git could not list the run's commits", output: tail(r.stderr) };
  const listed = r.stdout.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 4);
  const commits = startedAt === null ? listed : listed.filter(([, , , at]) => Number(at) * 1000 >= startedAt - OWN_COMMIT_SLACK_MS);
  if (!commits.length) return { result: "skipped", reason: "the run made no commits", output: "" };
  const wrong = commits.filter(([, name, email]) => !accepted.some((id) => id.name === name && id.email.toLowerCase() === email.toLowerCase()));
  if (!wrong.length) return { result: "pass", reason: null, output: "" };
  const named = wrong.slice(0, NAMED_COMMITS).map(([sha, name, email]) => `${sha} ${name} <${email}>`);
  const more = wrong.length > NAMED_COMMITS ? `\n… and ${wrong.length - NAMED_COMMITS} more` : "";
  return {
    result: "fail",
    reason: `${wrong.length} of the run's ${commits.length} commits are not authored as ${accepted.map((id) => `${id.name} <${id.email}>`).join(" or ")}`,
    output: tail(`${named.join("\n")}${more}`),
  };
}

// ─── Two rounds at a time, box-wide (TASK-3760) ──────────────────────────────

interface FinishRounds {
  running: number;
  /** The runs waiting their turn, in order; each answers whether it still wants it. */
  waiting: Array<() => boolean>;
}

/** In the process-shared store: one queue for the whole server, whichever module copy asks. */
const rounds = processStore<FinishRounds>("coding-agent:finish-rounds", () => ({ running: 0, waiting: [] }));

/** A round is over: its turn goes straight to the next run still waiting, else it is free. */
function handOn(): void {
  while (rounds.waiting.length) if (rounds.waiting.shift()!()) return;
  rounds.running = Math.max(0, rounds.running - 1);
}

function releaser(): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    handOn();
  };
}

/**
 * A turn to run a round of finish steps: at once while fewer than
 * MAX_FINISH_ROUNDS are running on this box, else in order once one ends —
 * `onWait` is told first, with how many are running. The answer is the turn's
 * release, to call once the round is over; null when `cancelled` said yes
 * while it waited (asked every second, and again when its turn comes).
 */
export async function takeFinishRound(opts: { onWait?: (running: number) => void; cancelled?: () => boolean } = {}): Promise<(() => void) | null> {
  if (rounds.running < MAX_FINISH_ROUNDS) {
    rounds.running += 1;
    return releaser();
  }
  try { opts.onWait?.(rounds.running); } catch { /* a progress line never stops the wait */ }
  return await new Promise<(() => void) | null>((resolve) => {
    let over = false;
    const poll = setInterval(() => {
      if (over || !opts.cancelled?.()) return;
      over = true;
      clearInterval(poll);
      resolve(null);
    }, 1_000);
    poll.unref?.();
    rounds.waiting.push(() => {
      if (over) return false;
      over = true;
      clearInterval(poll);
      // Cancelled since the last poll: the turn goes on to the next run waiting.
      if (opts.cancelled?.()) {
        resolve(null);
        return false;
      }
      resolve(releaser());
      return true;
    });
  });
}

/** How many rounds run and wait now. Test hook. */
export function _finishRoundsForTests(reset = false): { running: number; waiting: number } {
  if (reset) {
    rounds.running = 0;
    rounds.waiting.length = 0;
  }
  return { running: rounds.running, waiting: rounds.waiting.length };
}

