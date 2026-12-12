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
    say(readStepOutcome(step, ran, Date.now() - started));
  }
  return outcomes;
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
  const r = await runChild("git", ["-C", directory, "log", "--no-merges", "--format=%h%x09%an%x09%ae", `${since}..HEAD`], {
    timeoutMs: GIT_LOOK_TIMEOUT_MS,
    env: {
      PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: process.env.HOME ?? "/tmp",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      NO_COLOR: "1",
      LANG: "C",
    },
  });
  if (r.code !== 0) return { result: "skipped", reason: "git could not list the run's commits", output: tail(r.stderr) };
  const commits = r.stdout.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 3);
  if (!commits.length) return { result: "skipped", reason: "the run made no commits", output: "" };
  const wrong = commits.filter(([, name, email]) => name !== expected.name || email.toLowerCase() !== expected.email.toLowerCase());
  if (!wrong.length) return { result: "pass", reason: null, output: "" };
  const named = wrong.slice(0, NAMED_COMMITS).map(([sha, name, email]) => `${sha} ${name} <${email}>`);
  const more = wrong.length > NAMED_COMMITS ? `\n… and ${wrong.length - NAMED_COMMITS} more` : "";
  return {
    result: "fail",
    reason: `${wrong.length} of the run's ${commits.length} commits are not authored as ${expected.name} <${expected.email}>`,
    output: tail(`${named.join("\n")}${more}\nRe-author them, e.g. git rebase ${since} --exec "git commit --amend --no-edit --reset-author"`),
  };
}
