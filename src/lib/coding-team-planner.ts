/**
 * The Planner of a coding team: what it is told, and how its answer is read.
 *
 * The planner is one read-only headless run (the coding agent's own runner,
 * with a brief that forbids edits; it reads with Read, Grep, Glob and
 * read-only git — see READ_ONLY_GIT_RULES) whose final message is the plan: a JSON
 * array of tasks, or — the form it is asked for — that array wrapped in an
 * object with the team's SHAPE beside it (how many workers side by side, how
 * the work is reviewed). This module owns that brief and the parser. The
 * parser is strict on purpose: a plan that is not valid JSON, or names a
 * dependency that is not in the plan, or asks for more tasks than a team
 * holds, or shapes the team in a way it cannot run, fails the team with the
 * reason — it is never "repaired" into something the planner did not say,
 * because every task here becomes a worker with a shell. Only text over its
 * length bound is cut, at a sentence end, and the cut is logged as a note.
 *
 * The same planner comes back as the team's LEAD while the team runs, when
 * the owner's `coding_team_dynamic` switch is on: after workers settle — one
 * turn for every task that settled since its last, and only when it can
 * change the outcome (`leadShouldRun`: nothing left can start and the goal
 * is not complete, or a worker was stopped by the team's budget) — one short
 * read-only run may add a task or retire one still pending. Its answer is
 * read here too, as strictly, and against the board as it stands.
 */

import { MAX_TEAM_WORKERS, TEAM_TASK_CHARS } from "@/lib/coding-agent";
import type { CodingProvider } from "@/lib/coding-provider";
import { MAX_CHECK_TEXT_CHARS, MAX_DRAFTED_CHECKS, MIN_DRAFTED_CHECKS, readAcceptanceInput, type AcceptanceCheck } from "@/lib/coding-acceptance";
import {
  allComplete,
  boardDigest,
  isExhausted,
  MAX_DIGEST_CHARS,
  MAX_LEAD_ADDS,
  MAX_LEAD_RETIRES,
  MAX_RATIONALE_CHARS,
  MAX_REPO_MAP_ITEMS,
  MAX_TASK_DESCRIPTION_CHARS,
  MAX_TEAM_TASKS,
  normalizeRepoMap,
  REVIEW_MODES,
  type RepoMap,
  type ReviewMode,
  type LogEntry,
  type TaskStatus,
  type TeamBoard,
  type TeamShape,
  type TeamTask,
} from "@/lib/coding-team-board";
import { isPlacement, type Placement } from "@/lib/coding-machines-placement";

export interface PlannedTask {
  task_description: string;
  depends_on: string[];
  files_hint: string[];
  /** The planner's pin (src/lib/coding-machines-placement.ts); absent when it gave none, or one that is not a placement. */
  machine?: Placement;
  /**
   * The checks that define the task's done, when the planner gave a list the
   * acceptance reader takes (src/lib/coding-acceptance.ts) — absent otherwise:
   * a list that is not one is dropped (`PlanParse.droppedChecks`), never a
   * reason to refuse the plan.
   */
  checks?: AcceptanceCheck[];
}

/** A task's `checks` list the reader refused, and why: dropped, its worker drafts its own. */
export interface DroppedChecks {
  task_id: string;
  reason: string;
}

/** How a task is written: the planner's rules, and the lead's when it adds one. */
const TASK_RULES = [
  "Each task_description must stand on its own: say what to build or change, in which files, how the worker verifies it, and every constraint of the goal that bears on it (what to leave alone, whether to commit, what not to open) — it is the whole brief that worker gets. A worker sees only the HEAD of a long goal after its own task, so a rule that lives only in the goal's tail never reaches it.",
  `Each task_description must be at most ${MAX_TASK_DESCRIPTION_CHARS} characters (longer text is cut; if a task needs more than that, split it into two tasks). Keep shared context concise; describe disjoint file ownership for parallel work and add an integration task depending on the workers when needed.`,
  "A task that verifies, integrates or reviews the other tasks' output must list EVERY task it checks in depends_on — never fewer: its worker starts from the work merged so far, and a task it does not wait for may not be there yet.",
  "files_hint lists the files the task owns — files or folders; a worker may add tests or helpers beside them, and the reviewer is told which files lie outside the hint.",
  "When two tasks share a contract — an API shape, a schema, a module path — say in BOTH task_descriptions which task owns it, and that the other task's worker must ask that task's worker for it with team_message (to=\"sibling\") rather than invent it.",
];

/**
 * What a planner writes in its repo_map's gotchas and its shape's rationale
 * when it could not read the project. A CONTRACT with the team
 * (coding-team.ts and coding-team-board.ts look for these exact words to
 * catch a blind plan): a planner that planned blind once hedged with a
 * catch-all task over every other task's files, and the team collapsed into
 * one run. Change it only together with them.
 */
export const SOURCE_NOT_INSPECTED = "source not inspected";

export const PLANNER_BRIEF = [
  "You are the PLANNER of a small coding team working unattended in this folder. Your job is to split ONE goal into a few independent, concrete tasks that separate workers will carry out in parallel when independent, each in its own fresh session with no memory of yours.",
  "Read the folder first — map what exists, what the goal touches and what a worker would need to know — but change NOTHING: you may not edit, create, delete or run anything that writes.",
  `You have Read, Grep, Glob and read-only git (git log, git status, git diff, git show and the like): every repo_map entry must come from a file you actually opened, and if you could not read the project, write the exact words '${SOURCE_NOT_INSPECTED}' in repo_map.gotchas and in shape.rationale instead of guessing.`,
  `Answer with ONLY a JSON object, no prose before or after: {"shape": {"parallelism": 1 to ${MAX_TEAM_WORKERS}, "review": "each" | "final" | "none", "rationale": string}, "repo_map": {"files": ["path — what it is", ...], "entry_points": [...], "test_commands": [...], "gotchas": [...]}, "tasks": [at most ${MAX_TEAM_TASKS} objects {"task_description": string, "depends_on": ["t1", ...], "files_hint": ["path", ...]}]}. The rationale is at most ${MAX_RATIONALE_CHARS} characters; longer text is cut.`,
  `repo_map is your compact map of the parts of the project the goal touches, written for the workers: the files that matter with a few words each, where the code starts (entry points), the exact commands that build and test it, and the gotchas you found — at most ${MAX_REPO_MAP_ITEMS} one-line entries per list. Every worker and reviewer is handed it instead of exploring the project again, so make it the map you would want to be given.`,
  "Tasks are numbered t1, t2, … in the order you list them; depends_on names EARLIER tasks — listed before it — that a task must wait for. Prefer 2–5 tasks only where the parts are truly independent. A plan of ONE task runs as a single ordinary run, the cheapest shape: a goal one session can do in one go is one task. Tasks that edit mostly the same files cannot run side by side and only add cost — make them one task. A task is never free: its worker is a fresh session that learns the project again, and under review \"each\" a reviewer run follows it — one feature planned as a chain of tasks costs many times what a single run of the same goal does, for the same result. So steps that each build on the last (the data model, then the API on it, then the UI, then the docs and the version) are ONE task with the steps listed in its description, not a chain of tasks; split off only what can really be built side by side on separate files, or what one session could not hold. For scale: one session does a whole feature release of a small app in one go — its data model, API, interface, tests and docs, a few dozen files — so a goal of that size is ONE task even where two of its parts could be built side by side.",
  ...TASK_RULES,
  `Size the team to the goal in shape: parallelism is how many workers may run side by side; review is "each" (a reviewer checks every task), "final" (one reviewer checks the merged result at the end) or "none" (only the automatic check that a worker was refused nothing); rationale says why in at most ${MAX_RATIONALE_CHARS} characters.`,
  'A one-file fix is ONE task with parallelism 1 and review "final". Tasks on independent files may run in parallel — parallelism up to the number of tasks that can run at once. Only a chain too long for one session — a migration across many modules — is split into serial tasks: parallelism 1, each task depending on the one before.',
  'A task may carry "machine": "local" or the name of one of the owner\'s machines, only where the goal asks for that task to run there; leave it out otherwise.',
  "If the goal cannot be planned as written — it names files or folders that are not there, or turns on a decision only the owner can take — say so in one short team_message to the lead or to the owner's assistant, never for progress or acknowledgements, and still answer with the JSON plan.",
].join(" ");

/**
 * The brief with the box's real width after it: how many of the team's runs
 * the owner lets go at once (a task's reviewer takes its worker's seat), so a
 * parallelism above it is known to only wait for a seat — the planner was
 * told 3 while the box ran 2, in silence.
 */
export function withBoxWidth(brief: string, width: number): string {
  return `${brief} This box runs at most ${width} of the team's runs at once (the owner's Settings), a task's reviewer in its worker's seat: a parallelism above ${width} only waits for a seat.`;
}

/**
 * The brief with the ask for each task's acceptance checks after it — only
 * while the owner's acceptance switch is on, so PLANNER_BRIEF itself is the
 * planner's brief, byte for byte, when it is off. The list is optional: a
 * task given none has its worker draft one, as a single run's builder does.
 */
export function withPlannedChecks(brief: string): string {
  return `${brief} Give each task an optional "checks" list in its object: ${MIN_DRAFTED_CHECKS} to ${MAX_DRAFTED_CHECKS} checks that will show THAT task is done, each {"text": "…", "evidence": "test" | "command" | "screenshot" | "file"} — one line of at most ${MAX_CHECK_TEXT_CHARS} characters that someone who never saw the work can verify: what to run or look at, and what it must show (test: a test that must pass; command: a command and the result it must give; screenshot: a page or screen to capture and what it must show; file: a file that must exist and hold something). A check is about the files and what the project does, never about which branch the work is on, whether it is committed, or what git status shows: the box moves the work between branches and commits it itself. Each check is verified after the task's worker finishes, and a failed one sends the task back; a task you give none has its worker draft them.`;
}

/** A provider as the briefs — and the team's own English lines — name it. */
const PROVIDER_WORDS: Readonly<Record<CodingProvider, string>> = {
  "clawbox-ai": "ClawBox AI",
  anthropic: "Anthropic",
  openai: "OpenAI",
  local: "the box's own engine",
};

export function providerWords(provider: CodingProvider): string {
  return PROVIDER_WORDS[provider] ?? provider;
}

/** How much of a planner's wrong answer is quoted back to it. */
const REPLAN_QUOTE_CHARS = 1_500;

/**
 * The second ask, when the planner's final message held no plan — a page of
 * prose about the tasks, a fenced list, a question. Seen on the box: a
 * 43-turn planner that wrote its plan as headings and never the array. It
 * continues the planner's own session (`resumeRunId`), where the folder is
 * already read, so it asks for ONE thing: the plan.
 */
export function replanTask(goal: string, previous: string | null | undefined, reason: string): string {
  const quoted = (previous ?? "").trim();
  const text = [
    `Goal: ${goal}`,
    `Your previous answer to this goal was not a plan the team can read (${reason}).`,
    quoted ? `This is what you answered:\n${quoted.length > REPLAN_QUOTE_CHARS ? `${quoted.slice(0, REPLAN_QUOTE_CHARS - 1)}…` : quoted}` : "You answered nothing.",
    "Answer again with ONLY the JSON plan described in your brief — the object with its shape and its tasks array — no prose before or after it.",
  ].join("\n\n");
  return text.length > TEAM_TASK_CHARS ? `${text.slice(0, TEAM_TASK_CHARS - 1)}…` : text;
}

/**
 * A field of a well-formed answer that was over its bound and was cut to it
 * rather than refusing the answer: a task's description, or the shape's
 * rationale (task_id null). `from` and `to` are its lengths before and after.
 */
export interface ClippedField {
  task_id: string | null;
  field: "task_description" | "rationale";
  from: number;
  to: number;
}

export interface PlanParse {
  ok: true;
  tasks: PlannedTask[];
  /** The name it gave the team, as it wrote it (`givenWorkName` reads it); never a fault. */
  name?: { title?: unknown; subtitle?: unknown };
  /** The team's shape as the planner gave it, or null — a bare array, or no shape: the default team. */
  shape: TeamShape | null;
  /**
   * The planner's map of what the goal touches, bounded, or null. Advice for
   * the workers rather than a contract: a map that is not usable is left out,
   * never a reason to refuse a plan whose tasks are fine.
   */
  repoMap: RepoMap | null;
  /** Every field cut to its bound; absent when nothing was. */
  clipped?: ClippedField[];
  /** Every task's `checks` list that was dropped, and why; absent when none was. */
  droppedChecks?: DroppedChecks[];
}

/** The clips of one answer as ONE line for the team's log — a note, never an alert. */
export function clippedNote(clipped: readonly ClippedField[]): string {
  return clipped
    .map((c) => `${c.task_id ? `Task ${c.task_id}'s description` : "The shape's rationale"} was cut from ${c.from} to ${c.to} characters.`)
    .join(" ");
}

export interface PlanFailure {
  ok: false;
  reason: string;
}

/**
 * The plan in a planner's final message — fenced or bare, with anything
 * around it ignored: a JSON array of tasks, or `{"shape": {...}, "tasks":
 * [...]}`. A shape that is there but wrong refuses the plan like a bad task
 * does, with every fault named.
 */
export function parsePlan(text: string | null | undefined): PlanParse | PlanFailure {
  if (!text || !text.trim()) return { ok: false, reason: "The planner answered nothing." };
  const candidate = extractJson(text, (v) => Array.isArray(v) || (isObject(v) && ("tasks" in v || "shape" in v)));
  if (candidate === null) return { ok: false, reason: "The planner's answer holds no JSON array." };
  let raw: unknown;
  try {
    raw = JSON.parse(candidate);
  } catch {
    return { ok: false, reason: "The planner's answer is not valid JSON." };
  }
  const problems: string[] = [];
  const clipped: ClippedField[] = [];
  let shape: TeamShape | null = null;
  let repoMap: RepoMap | null = null;
  let list: unknown = raw;
  if (!Array.isArray(raw)) {
    if (!isObject(raw)) return { ok: false, reason: "The planner's answer is not a JSON array." };
    list = raw.tasks;
    if (!Array.isArray(list)) return { ok: false, reason: 'The planner\'s answer has no "tasks" array.' };
    // `"shape": null` says what leaving it out says: the default team.
    if (raw.shape !== undefined && raw.shape !== null) {
      const read = parseShape(raw.shape, clipped);
      if (read.ok) shape = read.shape;
      else problems.push(...read.problems);
    }
    repoMap = normalizeRepoMap(raw.repo_map);
  }
  const items = list as unknown[];
  if (items.length === 0) return { ok: false, reason: "The planner produced no tasks." };
  if (items.length > MAX_TEAM_TASKS) return { ok: false, reason: `The planner produced ${items.length} tasks; a team holds at most ${MAX_TEAM_TASKS}.` };
  // Every task is read before answering, and every fault this plan has is
  // named at once. Returning on the first one taught the planner about t1
  // alone: it would shorten t1, re-answer, and be told about t2 — spending a
  // whole planner run per fault against a budget of a few. A plan is still
  // never repaired here; the planner is simply shown the whole list to fix.
  const dropped: DroppedChecks[] = [];
  const tasks = readTasks(items, 0, problems, clipped, (d, n, i) => {
    // Canonical ids only — t1, not t01: the board numbers tasks t1…t999 and
    // knows no other spelling, so a plan that said `t01` would post and
    // then never find its dependency.
    if (n === null || n > items.length || n === i + 1) return `Task t${i + 1} depends on ${d}, which is not another task in the plan.`;
    return null;
  }, dropped);
  if (problems.length) return { ok: false, reason: joinProblems(problems) };
  // A cycle is named as one first: it is the fault the planner must rethink,
  // not merely reorder.
  const cycle = dependencyCycle(tasks.map((t) => t.depends_on), 0);
  if (cycle) return { ok: false, reason: `Tasks ${cycle.join(" and ")} depend on each other.` };
  // The plan is posted in the order listed and the board takes a dependency
  // only on a task already on it, so a task that waits on one listed AFTER it
  // was refused at posting — after the planner's asks were spent — and the
  // team failed with no worker started. Refused here instead, where the
  // planner is asked again.
  const forward = forwardDependencies(tasks, 0);
  if (forward.length) return { ok: false, reason: joinProblems(forward) };
  return { ok: true, tasks, shape, repoMap, ...(isObject(raw) && raw.title ? { name: { title: raw.title, subtitle: raw.subtitle } } : {}), ...(clipped.length ? { clipped } : {}), ...(dropped.length ? { droppedChecks: dropped } : {}) };
}

/** Every dependency of a task (numbered from `t{offset + 1}`) on one listed after it, as the fault the planner or lead must fix. */
function forwardDependencies(tasks: PlannedTask[], offset: number): string[] {
  return tasks.flatMap((t, k) => t.depends_on
    .filter((d) => Number(d.slice(1)) > offset + k + 1)
    .map((d) => `Task t${offset + k + 1} depends on ${d}, which is listed after it; list a task after the tasks it waits for.`));
}

/** A planner's shape, every field checked; all its faults at once. A rationale over its bound is cut, onto `clipped`. */
function parseShape(raw: unknown, clipped: ClippedField[]): { ok: true; shape: TeamShape } | { ok: false; problems: string[] } {
  if (!isObject(raw)) return { ok: false, problems: ["The shape is not an object."] };
  const problems: string[] = [];
  const parallelism = raw.parallelism;
  if (typeof parallelism !== "number" || !Number.isInteger(parallelism) || parallelism < 1 || parallelism > MAX_TEAM_WORKERS) {
    problems.push(`The shape's parallelism is ${JSON.stringify(parallelism ?? null)}; it must be a whole number from 1 to ${MAX_TEAM_WORKERS}.`);
  }
  const review = raw.review;
  if (!(REVIEW_MODES as readonly unknown[]).includes(review)) {
    problems.push(`The shape's review is ${JSON.stringify(review ?? null)}; it must be ${REVIEW_MODES.map((m) => `"${m}"`).join(", ")}.`);
  }
  let rationale = "";
  if (raw.rationale !== undefined && raw.rationale !== null) {
    if (typeof raw.rationale !== "string") problems.push("The shape's rationale is not text.");
    else {
      const full = raw.rationale.trim();
      rationale = clipAtBoundary(full, MAX_RATIONALE_CHARS);
      if (rationale !== full) clipped.push({ task_id: null, field: "rationale", from: full.length, to: rationale.length });
    }
  }
  if (problems.length) return { ok: false, problems };
  return { ok: true, shape: { parallelism: parallelism as number, review: review as ReviewMode, rationale } };
}

/**
 * Tasks as a plan (or the lead) listed them, numbered from `t{offset + 1}`,
 * with every fault pushed onto `problems`; only a task whose every field
 * checked out is returned, and the caller refuses the whole answer anyway
 * once anything was wrong. A description over its bound is not a fault: it
 * is cut, onto `clipped`. `checkDependency` says what is wrong with one
 * dependency (`n` is its number, null when the id is not canonical).
 */
function readTasks(items: unknown[], offset: number, problems: string[], clipped: ClippedField[], checkDependency: (d: string, n: number | null, i: number) => string | null, dropped: DroppedChecks[] = []): PlannedTask[] {
  const tasks: PlannedTask[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Record<string, unknown>;
    const id = `t${offset + i + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      problems.push(`Task ${id} is not an object.`);
      continue;
    }
    const full = typeof item.task_description === "string" ? item.task_description.trim() : "";
    // Cut, not refused: on the box a plan refused for ~300 characters too
    // many — and its re-ask, longer still — left a team with no task at all.
    const description = clipAtBoundary(full, MAX_TASK_DESCRIPTION_CHARS);
    if (!description) problems.push(`Task ${id} has no task_description.`);
    else if (description !== full) clipped.push({ task_id: id, field: "task_description", from: full.length, to: description.length });
    // No early exit on a bad field either: a task whose depends_on AND
    // files_hint are both malformed must report both, for the same reason the
    // plan reports every task — one fault per planner run is the bug.
    const depends = item.depends_on === undefined ? [] : item.depends_on;
    const validDepends = Array.isArray(depends) && depends.every((d) => typeof d === "string");
    if (!validDepends) problems.push(`Task ${id}'s depends_on is not a list of task ids.`);
    const depends_on = validDepends ? [...new Set(depends as string[])] : [];
    for (const d of depends_on) {
      const n = /^t([1-9][0-9]{0,2})$/.exec(d);
      const fault = checkDependency(d, n ? Number(n[1]) : null, offset + i);
      if (fault) problems.push(fault);
    }
    const hint = item.files_hint === undefined ? [] : item.files_hint;
    const validHint = Array.isArray(hint) && hint.every((f) => typeof f === "string");
    if (!validHint) problems.push(`Task ${id}'s files_hint is not a list of paths.`);
    if (!description || !validDepends || !validHint) continue;
    // A `role` the planner writes (the deleted bulk mark, a word it made up) is neither read nor a fault: every task is a worker's.
    // Nor is a `machine` that is not a placement: the pin is advice, the task is the plan.
    const machine = typeof item.machine === "string" ? item.machine.trim().toLowerCase() : null;
    const task: PlannedTask = {
      task_description: description,
      depends_on,
      files_hint: (hint as string[]).map((f) => f.trim()).filter(Boolean).slice(0, 40),
      ...(isPlacement(machine) ? { machine } : {}),
    };
    // Its checks through the one reader every list takes, held to the 3-5 a
    // draft is asked for; a list it refuses is dropped, never a fault.
    const checks = readAcceptanceInput(item.checks, "agent", { drafted: true });
    if (checks?.ok) task.checks = checks.checks;
    else if (checks) dropped.push({ task_id: id, reason: checks.error });
    tasks.push(task);
  }
  return tasks;
}

/** How many faults are named before the rest are only counted. */
const MAX_REPORTED_PROBLEMS = 6;

/** Every fault in one sentence the planner can act on, without an unbounded wall of text. */
function joinProblems(problems: string[]): string {
  if (problems.length <= MAX_REPORTED_PROBLEMS) return problems.join(" ");
  const rest = problems.length - MAX_REPORTED_PROBLEMS;
  return `${problems.slice(0, MAX_REPORTED_PROBLEMS).join(" ")} …and ${rest} further ${rest === 1 ? "fault" : "faults"} in the same plan.`;
}

/**
 * The first cycle among tasks' dependencies as their ids, or null: a cycle
 * would wait forever. Task `i` is `t{offset + i + 1}`; a dependency outside
 * the list (a task already on the board, which cannot wait on a new one) is
 * no edge.
 */
function dependencyCycle(dependsOn: string[][], offset: number): string[] | null {
  const state = new Array<0 | 1 | 2>(dependsOn.length).fill(0);
  const stack: number[] = [];
  const visit = (i: number): string[] | null => {
    if (state[i] === 2) return null;
    if (state[i] === 1) {
      const from = stack.indexOf(i);
      return stack.slice(from).map((k) => `t${offset + k + 1}`);
    }
    state[i] = 1;
    stack.push(i);
    for (const d of dependsOn[i]) {
      const k = Number(d.slice(1)) - offset - 1;
      if (k < 0 || k >= dependsOn.length) continue;
      const found = visit(k);
      if (found) return found;
    }
    stack.pop();
    state[i] = 2;
    return null;
  };
  for (let i = 0; i < dependsOn.length; i++) {
    const found = visit(i);
    if (found) return found;
  }
  return null;
}

// ─── The lead ────────────────────────────────────────────────────────────────

/** The lead's one-line reason, as the log keeps it. */
export const MAX_LEAD_NOTE_CHARS = 300;

export const REPLAN_BRIEF = [
  "You are the LEAD of a small coding team working unattended in this folder: the planner that wrote the team's plan, back for a moment because one or more workers have just finished their tasks. You decide ONE thing: does the rest of the plan still fit the goal?",
  "Read what you need, but change NOTHING: you may not edit, create, delete or run anything that writes.",
  'Answer with ONLY a JSON object, no prose before or after: {"add": [task, ...], "retire": ["t4", ...], "note": string}. Every field is optional; {} means the plan stands, and that is the usual answer — change the plan only for a concrete reason.',
  `add: new tasks, each {"task_description": string, "depends_on": ["t1", ...], "files_hint": ["path", ...]}, for work the goal needs that no task on the board covers — say, something a finished task revealed. They are numbered after the board's last task in the order you list them, and may depend on any task on the board or on a new one listed before them. The lead adds at most ${MAX_LEAD_ADDS} tasks over the whole team, and a team holds at most ${MAX_TEAM_TASKS}.`,
  `retire: tasks still PENDING that the goal no longer needs — a finished task already did that work, or it turned out to be unnecessary. At most ${MAX_LEAD_RETIRES} over the whole team; a task a worker has started cannot be retired.`,
  `note: why, in one line of at most ${MAX_LEAD_NOTE_CHARS} characters, for the team's log.`,
  "What the team's runs told the lead with team_message — a worker blocked on a missing file, a question only a new task can answer — is listed in full under \"Messages to the lead since your last turn:\", and older messages are among the latest lines of the board you are given: weigh them, and act on them only through add or retire.",
  ...TASK_RULES,
].join(" ");

/**
 * The board as the lead may judge it. A task a worker is being STARTED on
 * (the orchestrator dispatched it, its run is not up yet) still reads
 * `pending` on the board; the orchestrator marks it `in_progress` here, so
 * the lead cannot retire a task out from under the worker about to take it.
 */
export interface ReplanContext {
  tasks: ReadonlyArray<{ task_id: string; status: TaskStatus }>;
  /** Tasks the lead added so far, and retired so far, over the team's life. */
  added: number;
  retired: number;
}

export function replanContext(board: Pick<TeamBoard, "tasks">, starting: ReadonlySet<string> = new Set()): ReplanContext {
  return {
    tasks: board.tasks.map((t) => ({ task_id: t.task_id, status: t.status === "pending" && starting.has(t.task_id) ? "in_progress" : t.status })),
    added: board.tasks.filter((t) => t.origin === "lead").length,
    retired: board.tasks.filter((t) => t.status === "retired").length,
  };
}

/** How much the lead may still change: adds within both bounds, and retires with a pending task to spend them on. */
export function leadRoom(ctx: ReplanContext): { adds: number; retires: number; retirable: string[] } {
  const retirable = ctx.tasks.filter((t) => t.status === "pending").map((t) => t.task_id);
  return {
    adds: Math.max(0, Math.min(MAX_LEAD_ADDS - ctx.added, MAX_TEAM_TASKS - ctx.tasks.length)),
    retires: retirable.length ? Math.max(0, MAX_LEAD_RETIRES - ctx.retired) : 0,
    retirable,
  };
}

/**
 * Whether the lead is worth a run for `batch` — the tasks whose workers
 * settled since its last turn (`sinceTs`, or 0: since the team started). Only
 * where its answer can change the outcome: when a worker of the batch was
 * stopped by the team's budget (log `budget` after `sinceTs`) and its task is
 * offered again — is it still worth a worker? — or when nothing left can
 * start and the goal is not complete: a dependency chain broke, and only a
 * new task can mend it. Not for a rejection with a try left, a blocker in a
 * result or a message to the lead: on 28 live turns the plan stood every
 * time (8 of 9 retirements undid rule rejections), each turn 10–45k tokens
 * ahead of the next worker.
 */
export function leadShouldRun(board: TeamBoard, batch: readonly string[], sinceTs: number): { run: boolean; why: string } {
  const stopped = board.log.find((e) => e.type === "budget" && e.task_id !== undefined && batch.includes(e.task_id) && e.ts > sinceTs);
  if (stopped) return { run: true, why: `${stopped.task_id}'s worker was stopped by the budget and the task is offered again` };
  // A task whose worker settled but whose reviewer has not spoken is IN
  // FLIGHT, not settled: `isExhausted` (which the orchestrator also uses to
  // settle the team, so it is not changed here) counts only a running task,
  // and in team-ppwwpnzl the lead ran the moment t1 was accepted while t2 was
  // complete-but-unreviewed and t3 waited on both — 4 s and 11K tokens to
  // say "the plan stands". The verdict decides what runs next (t2 accepted
  // frees t3; rejected with a try left re-offers t2), and `workTask` queues
  // the lead again once it lands, so nothing is lost by waiting for it.
  const reviewing = board.tasks.find(underReview);
  if (reviewing) return { run: false, why: `${reviewing.task_id} is under review: its verdict decides what runs next` };
  if (isExhausted(board) && !allComplete(board)) return { run: true, why: "nothing left can start, and the goal is not complete" };
  return { run: false, why: "nothing a lead could change: the work goes on" };
}

/** Complete and not yet ruled on — `reviewTask` has not recorded a verdict (nor the rule a shape without a reviewer runs on). */
function underReview(task: Pick<TeamTask, "status" | "review">): boolean {
  return task.status === "complete" && task.review === null;
}

/** How much of a settled task's own result the lead is shown — alone; several share the room, never under the floor — and of the goal. */
const LEAD_RESULT_CHARS = 1_000;
const LEAD_MIN_RESULT_CHARS = 200;
const LEAD_GOAL_CHARS = 800;
/** The lead's inbox: each message whole up to here, the section as a whole up to MAX_LEAD_INBOX_CHARS, the newest kept. */
const LEAD_INBOX_MESSAGE_CHARS = 600;
export const MAX_LEAD_INBOX_CHARS = 2_000;
const INBOX_LABEL = "Messages to the lead since your last turn:";
const RESULT_LABEL = "Its worker's result:\n";

/**
 * Every message a run sent the lead since its last turn that gave a usable
 * answer (`board.lastLeadAt`),
 * oldest first, as `- <role> <run> (task tN): <text>` — the text whole up to
 * LEAD_INBOX_MESSAGE_CHARS, where the digest keeps a line of the last few
 * log entries. Over `maxChars` the OLDEST go, and a line says how many.
 */
/** A `team_message` a run sent to the lead after `sinceTs`. */
function isMessageToLead(e: LogEntry, sinceTs: number): boolean {
  return e.type === "message" && e.payload?.to === "lead" && typeof e.payload.text === "string" && e.ts > sinceTs;
}

function leadInbox(board: TeamBoard, maxChars: number): string {
  if (maxChars <= INBOX_LABEL.length + 1) return "";
  // `?? 0`: a board built before the inbox has no lastLeadAt, and every message is new to its lead.
  const since = board.lastLeadAt ?? 0;
  const lines = board.log
    .filter((e) => isMessageToLead(e, since))
    .map((e) => `- ${e.actor.kind} ${String(e.payload?.from)}${e.task_id ? ` (task ${e.task_id})` : ""}: ${clip(String(e.payload?.text).replace(/\s+/g, " ").trim(), LEAD_INBOX_MESSAGE_CHARS)}`);
  if (!lines.length) return clip(`${INBOX_LABEL} (none)`, maxChars);
  for (let dropped = 0; dropped < lines.length; dropped++) {
    const note = dropped ? [`(${dropped} older ${dropped === 1 ? "message" : "messages"} left out)`] : [];
    const text = [INBOX_LABEL, ...note, ...lines.slice(dropped)].join("\n");
    if (text.length <= maxChars) return text;
  }
  // Not even the newest fits whole: the newest, cut.
  return clip([INBOX_LABEL, lines[lines.length - 1]].join("\n"), maxChars);
}

/**
 * The lead's task text: every task of the batch that settled since its last
 * turn and how, each one's result, what it may still change, the goal, the
 * messages sent to the lead since its last turn, and the board's digest in
 * whatever room is left — all inside TEAM_TASK_CHARS. One settled task's
 * result is shown as it always was; several share the room the rest leaves.
 */
export function leadTask(board: TeamBoard, settledTaskIds: readonly string[], ctx: ReplanContext): string {
  const room = leadRoom(ctx);
  const settled = settledTaskIds.map((id) => {
    const task = board.tasks.find((t) => t.task_id === id);
    const verdict = task?.review ? `, ${task.review.verdict}${task.review.verdict === "rejected" && task.review.notes ? `: ${clip(task.review.notes, 300)}` : ""}` : "";
    return {
      line: task ? `Task ${task.task_id} just settled (${task.status}${verdict}): ${clip(task.task_description, 400)}` : `Task ${id} just settled.`,
      result: task?.result?.trim() || "",
    };
  });
  const tail = [
    `What you may change: add ${room.adds} more task(s)${room.adds ? ` (numbered from t${ctx.tasks.length + 1})` : ""}; retire ${room.retires} more${room.retires ? ` — pending now: ${room.retirable.join(", ")}` : ""}. Answer with ONLY the JSON object your brief describes; {} if the plan stands.`,
    `Team goal: ${clip(board.goal, LEAD_GOAL_CHARS)}`,
  ];
  const inbox = leadInbox(board, MAX_LEAD_INBOX_CHARS);
  const fixed = [...settled.map((s) => `${s.line}\n\n${RESULT_LABEL}`), ...tail, inbox].join("\n\n").length;
  const each = Math.max(LEAD_MIN_RESULT_CHARS, Math.min(LEAD_RESULT_CHARS, Math.floor((TEAM_TASK_CHARS - fixed) / Math.max(1, settled.length))));
  const head = [
    ...settled.flatMap((s) => [s.line, `${RESULT_LABEL}${s.result ? clip(s.result, each) : "(none)"}`]),
    ...tail,
  ].join("\n\n");
  // The inbox after the head, cut to the room the head leaves — oldest
  // messages first — so the final cut never takes the newest.
  const box = leadInbox(board, Math.min(MAX_LEAD_INBOX_CHARS, TEAM_TASK_CHARS - head.length - 2));
  const withInbox = box ? `${head}\n\n${box}` : head;
  const label = "\n\nThe board (every other task, then the latest alerts and messages):\n";
  const digest = boardDigest(board, settledTaskIds, Math.min(MAX_DIGEST_CHARS, TEAM_TASK_CHARS - withInbox.length - label.length));
  const text = digest ? `${withInbox}${label}${digest}` : withInbox;
  return clip(text, TEAM_TASK_CHARS);
}

export interface Replan {
  ok: true;
  add: PlannedTask[];
  retire: string[];
  note: string;
  /** Every added task's description cut to its bound; absent when none was. */
  clipped?: ClippedField[];
  /** An added task's checks list the reader refused, as a plan's (`PlanParse.droppedChecks`); absent when none was. */
  droppedChecks?: DroppedChecks[];
}

/**
 * The lead's answer, read as strictly as a plan: `{ add, retire, note }`,
 * every field optional, `{}` meaning no change. An added task's description
 * over its bound is cut, as a plan's is. Refused whole — never
 * trimmed to the part that fits — when it breaks a bound: more adds than the
 * team has left, a board over MAX_TEAM_TASKS, more retires than are left, a
 * retirement of a task that is not pending, a dependency on nothing or on a
 * task that failed, new tasks that wait on each other in a cycle, or one
 * that waits on a new task listed after it.
 */
export function parseReplan(text: string | null | undefined, ctx: ReplanContext): Replan | PlanFailure {
  if (!text || !text.trim()) return { ok: false, reason: "The lead answered nothing." };
  const candidate = extractJson(text, isObject);
  if (candidate === null) return { ok: false, reason: "The lead's answer holds no JSON object." };
  let raw: unknown;
  try {
    raw = JSON.parse(candidate);
  } catch {
    return { ok: false, reason: "The lead's answer is not valid JSON." };
  }
  if (!isObject(raw)) return { ok: false, reason: "The lead's answer is not a JSON object." };
  const keys = Object.keys(raw);
  // `{}` is "no change"; an object that says NONE of the three is an answer
  // to some other question (a plan, a verdict) and not a no.
  if (keys.length > 0 && !keys.some((k) => k === "add" || k === "retire" || k === "note")) {
    return { ok: false, reason: `The lead's answer has none of add, retire or note (it has ${keys.slice(0, 4).join(", ")}).` };
  }
  const problems: string[] = [];
  const addRaw = raw.add ?? [];
  if (!Array.isArray(addRaw)) problems.push("add is not a list of tasks.");
  const adds: unknown[] = Array.isArray(addRaw) ? addRaw : [];
  const retireRaw = raw.retire ?? [];
  const validRetire = Array.isArray(retireRaw) && retireRaw.every((r) => typeof r === "string");
  if (!validRetire) problems.push("retire is not a list of task ids.");
  const retire = validRetire ? [...new Set((retireRaw as string[]).map((r) => r.trim()))] : [];
  if (raw.note !== undefined && raw.note !== null && typeof raw.note !== "string") problems.push("note is not text.");
  const note = typeof raw.note === "string" ? clip(raw.note.trim(), MAX_LEAD_NOTE_CHARS) : "";

  const leftToAdd = Math.max(0, MAX_LEAD_ADDS - ctx.added);
  if (adds.length > leftToAdd) problems.push(`It adds ${adds.length} task(s); the lead adds at most ${MAX_LEAD_ADDS} over the team and has ${leftToAdd} left.`);
  if (ctx.tasks.length + adds.length > MAX_TEAM_TASKS) problems.push(`It adds ${adds.length} task(s) to the board's ${ctx.tasks.length}; a team holds at most ${MAX_TEAM_TASKS}.`);
  const leftToRetire = Math.max(0, MAX_LEAD_RETIRES - ctx.retired);
  if (retire.length > leftToRetire) problems.push(`It retires ${retire.length} task(s); a team retires at most ${MAX_LEAD_RETIRES} and has ${leftToRetire} left.`);

  const onBoard = new Map(ctx.tasks.map((t) => [t.task_id, t]));
  for (const id of retire) {
    const t = onBoard.get(id);
    if (!t) problems.push(`It retires ${id}, which is not on the board.`);
    else if (t.status !== "pending") problems.push(`It retires ${id}, which is ${t.status}; only a pending task may be retired.`);
  }

  // New tasks are numbered after the board's last, in the order listed, and
  // may wait on anything on the board or on each other — but not on a task
  // that failed or was rejected for good: that wait would never end.
  const base = ctx.tasks.length;
  const clipped: ClippedField[] = [];
  const dropped: DroppedChecks[] = [];
  const tasks = readTasks(adds, base, problems, clipped, (d, n, i) => {
    const id = `t${i + 1}`;
    if (n === null || n > base + adds.length || n === i + 1) return `Task ${id} depends on ${d}, which is not another task on the board or in this answer.`;
    if (n <= base) {
      const on = onBoard.get(d);
      if (on && (on.status === "failed" || on.status === "rejected")) return `Task ${id} depends on ${d}, which is ${on.status} and will never complete.`;
    }
    return null;
  }, dropped);
  if (problems.length) return { ok: false, reason: joinProblems(problems) };
  const cycle = dependencyCycle(tasks.map((t) => t.depends_on), base);
  if (cycle) return { ok: false, reason: `Tasks ${cycle.join(" and ")} depend on each other.` };
  // New tasks are posted in the order listed, and the board takes a
  // dependency only on a task already on it: one that waits on a task listed
  // AFTER it would be refused half-way through the change.
  const forward = forwardDependencies(tasks, base);
  if (forward.length) return { ok: false, reason: joinProblems(forward) };
  return { ok: true, add: tasks, retire, note, ...(clipped.length ? { clipped } : {}), ...(dropped.length ? { droppedChecks: dropped } : {}) };
}

// ─── Reading JSON out of prose ───────────────────────────────────────────────

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A sentence's end (its stop, and any closing quote or bracket, before a space) or a line break. */
const BOUNDARY = /[.!?]["')\]]*(?=\s)|\n/g;

/**
 * `text` within `max` characters, cut after the last sentence or before the
 * last line break inside the bound — or, when that would keep less than half
 * of it, cut hard and marked "…".
 */
function clipAtBoundary(text: string, max: number): string {
  if (text.length <= max) return text;
  // One character past the bound, so a stop right at it can see the space after it.
  const head = text.slice(0, max + 1);
  let cut = 0;
  BOUNDARY.lastIndex = 0;
  for (let m = BOUNDARY.exec(head); m; m = BOUNDARY.exec(head)) {
    const end = m[0] === "\n" ? m.index : m.index + m[0].length;
    if (end <= max) cut = end;
  }
  const kept = text.slice(0, cut).trimEnd();
  return kept.length >= max / 2 ? kept : clip(text, max);
}

/**
 * The first top-level JSON value in the text that parses and that `wanted`
 * accepts. A fenced block is tried first; otherwise every top-level `[`…`]`
 * and `{`…`}` is a candidate, paired in ONE string-aware pass over the text
 * (a stack of open brackets), so prose like "Plan [draft]:" or a "[note]"
 * after the plan does not swallow the real one the way first-`[` to last-`]`
 * did — and an unbalanced summary costs a single scan, not one per
 * candidate. Top-level only: a task object inside a plan that was cut short
 * is never taken for an answer.
 */
function extractJson(text: string, wanted: (value: unknown) => boolean): string | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const bodies = fenced ? [fenced[1], text] : [text];
  for (const body of bodies) {
    for (const [start, end] of bracketPairs(body)) {
      const candidate = body.slice(start, end + 1);
      try {
        if (wanted(JSON.parse(candidate))) return candidate;
      } catch {
        // Not this one; the next bracket may be the answer.
      }
    }
  }
  return null;
}

/** Every top-level `[` or `{` with the index of the bracket that closes it, in order, from one pass that skips strings. */
function bracketPairs(text: string): Array<[number, number]> {
  const pairs: Array<[number, number]> = [];
  const open: Array<{ at: number; ch: string }> = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "[" || ch === "{") open.push({ at: i, ch });
    else if (ch === "]" || ch === "}") {
      const top = open.pop();
      if (!top) continue;
      if ((ch === "]") !== (top.ch === "[")) { open.length = 0; continue; }
      if (open.length === 0) pairs.push([top.at, i]);
    }
  }
  pairs.sort((x, y) => x[0] - y[0]);
  return pairs;
}
