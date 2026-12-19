/**
 * FINISH STEPS: the checks the box runs ITSELF once a single run's agent says
 * it is done — the project's own format/lint, tests and typecheck/build, the
 * owner's custom commands, and the built-in commit-identity check.
 *
 * A run used to be judged on the harness's word that the work was done: the
 * box looked at nothing but the deliverable it was held to (if any). Finish
 * steps put the project's own verification between "the agent says done" and
 * the verdict, as code, for every project, with nothing to configure:
 *
 *   - the steps are DETECTED from the project folder
 *     (./coding-finish-steps-detect.ts); nothing detected is no steps, which
 *     is exactly the behaviour before this feature;
 *   - a detected step judges the run's OWN change (TASK-3760): lint only the
 *     files it changed, tests only those related to them; a step that cannot
 *     be limited so (a build, a make target) runs whole only where the
 *     project marks it cheap, and is otherwise NOT JUDGED;
 *   - a tool or node_modules that is not there is a step NOT JUDGED with its
 *     reason, never a pass and never a failure — the box's own shortcomings
 *     are not the run's;
 *   - the steps are ADVISORY: one round, its results (passed, failed, not
 *     judged, skipped) on the run's record. A failing step never sends the
 *     run back to work and never settles it as given up.
 *
 * PURE, like ./coding-deliverable: the run's page and the project's settings
 * card import the types, the parsers and the wording from here, and a client
 * component that imported the half that spawns commands would pull
 * `child_process` into the browser bundle.
 */

import { isDeniedDeliverableCommand } from "./coding-deliverable";

/** The three kinds of step, in the order they run. */
export const FINISH_STEP_PHASES = ["lint", "test", "build"] as const;
export type FinishStepPhase = (typeof FINISH_STEP_PHASES)[number];

/** Where a step comes from: the folder, the owner, or the box itself. */
export type FinishStepSource = "detected" | "custom" | "builtin";

/** The built-in step: the run's commits carry the box's git identity. */
export const GIT_IDENTITY_STEP_ID = "git-identity";

/** How long a step's command may be — the deliverable command's bound. */
export const MAX_FINISH_STEP_COMMAND_CHARS = 300;
/** How long a custom step's name may be. */
export const MAX_FINISH_STEP_NAME_CHARS = 60;
/** How many steps of one project may carry the owner's changes (a command, a switch). */
export const MAX_FINISH_STEP_EDITS = 32;
/** How many custom steps one project may add. */
export const MAX_CUSTOM_FINISH_STEPS = 8;
/** How much of a step's output the record keeps: its tail, where a runner's summary is. */
export const FINISH_STEP_OUTPUT_CHARS = 1_500;
/** How many workers a test step may start: the box runs other work beside it. */
export const FINISH_STEP_TEST_WORKERS = 2;
/** The most changed files a scoped step names on its command line; past it the step is not judged. */
export const MAX_SCOPED_FILES = 400;

/** A step id: lower-case words joined by dashes. Detected ids are the box's own; custom ones start `custom-`. */
const STEP_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/**
 * How a detected step is limited to the files the run changed (TASK-3760):
 * the linter on those files, the test runner on the tests related to them, or
 * the changed test files alone. A step with none cannot be limited so.
 */
export type FinishStepScope = "eslint" | "ruff" | "flake8" | "vitest" | "jest" | "bun-test" | "unittest" | "unittest-top" | "unittest-tests";

/** A step the box found in the project folder. */
export interface DetectedFinishStep {
  id: string;
  /** What the owner reads: "Lint", "Tests", "Build". */
  name: string;
  command: string;
  phase: FinishStepPhase;
  /** The executable the step needs on the PATH; a step whose tool is missing is not judged. */
  tool: string | null;
  /** How it is limited to the run's changed files; absent where it cannot be. */
  scope?: FinishStepScope;
}

/** What the owner changed about one detected (or the built-in) step. */
export interface FinishStepEdit {
  /** Their own command instead of the detected one. */
  command?: string;
  /** Switched off. */
  off?: boolean;
  /** Cheap enough to run whole: a typecheck, a build or another step that cannot be limited to the run's changed files runs only then. */
  cheap?: boolean;
}

/** A step the owner added: a name and a command, run after the detected ones. */
export interface CustomFinishStep {
  id: string;
  name: string;
  command: string;
  off?: boolean;
}

/** A project's finish-step settings, as stored with the project's other settings. */
export interface ProjectFinishSteps {
  steps: Record<string, FinishStepEdit>;
  custom: CustomFinishStep[];
}

/** One step as it will run (or not) for a project: detection and the owner's edits, merged. */
export interface FinishStepPlan {
  id: string;
  name: string;
  command: string;
  phase: FinishStepPhase;
  source: FinishStepSource;
  tool: string | null;
  enabled: boolean;
  /** The command the box found, when the owner replaced it; null otherwise. */
  detectedCommand: string | null;
  /** How a detected step is limited to the run's changed files; null or absent where it is not (an owner's command runs as given). */
  scope?: FinishStepScope | null;
  /** The project marked it cheap enough to run whole. */
  cheap?: boolean;
}

/**
 * `not_judged`: the box could not judge the run's change with it — a tool or
 * node_modules missing, a step that cannot be limited to the changed files, a
 * time-out — never a pass and never held against the run.
 */
export type FinishStepResult = "pass" | "fail" | "not_judged" | "skipped";

/** What one step did, as the run record and the card carry it. */
export interface FinishStepOutcome {
  id: string;
  name: string;
  command: string;
  result: FinishStepResult;
  /** Why, in the box's words: a short reason for every result but a plain pass. */
  reason: string | null;
  durationMs: number;
  /** The tail of what it printed, bounded by FINISH_STEP_OUTPUT_CHARS. */
  output: string;
}

/**
 * The finish steps on a run's record: ADVISORY (TASK-3760). `failed` when a
 * step failed, `passed` otherwise; neither holds the run back. A record
 * written before (verdict `handed_back` or `needs_owner`) reads as `failed`.
 */
export interface FinishStepsRecord {
  verdict: "passed" | "failed";
  steps: FinishStepOutcome[];
  checkedAt: number;
}

/** The reason a planned step carries while its round is still on its way. */
export const FINISH_STEP_PENDING_REASON = "not run yet";

/** What kind of check a detected (or the built-in) step is — the word a card translates. */
const KIND_BY_ID: Readonly<Record<string, string>> = {
  "node-lint": "lint", "make-lint": "lint", "python-ruff": "lint", "python-flake8": "lint", "cargo-clippy": "lint",
  "cargo-fmt": "format", "go-vet": "vet",
  "node-test": "tests", "make-test": "tests", "python-unittest": "tests", "python-unittest-tests": "tests", "bun-test": "tests", "cargo-test": "tests", "go-test": "tests",
  "node-typecheck": "typecheck", "node-build": "build", "make-check": "check",
  [GIT_IDENTITY_STEP_ID]: "identity",
};

/** The kind of a step the box names itself, or null for an owner's custom step (its name is theirs). */
export function finishStepKind(id: string): string | null {
  return Object.prototype.hasOwnProperty.call(KIND_BY_ID, id) ? KIND_BY_ID[id] : null;
}

// ─── Reading what is stored ──────────────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Is this a command the box will run as a finish step? One line, bounded, and
 * not one of the names that once took the box's own server down — the rule a
 * deliverable command is held to, for the same reason: the box runs it in the
 * harness's sandbox but outside Claude Code's permission layer.
 */
export function isAcceptableFinishStepCommand(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const command = raw.trim();
  if (!command || command.length > MAX_FINISH_STEP_COMMAND_CHARS) return false;
  if (/[\u0000-\u001f\u007f]/.test(command)) return false;
  return !isDeniedDeliverableCommand(command);
}

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().replace(/\s+/g, " ");
  if (!name || name.length > MAX_FINISH_STEP_NAME_CHARS || /[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

/**
 * A project's stored settings, read leniently: an entry that does not parse is
 * DROPPED, never repaired — a dropped command edit falls back to the detected
 * command, a dropped custom step does not run. A command this box would not
 * accept is never handed to a shell, however it got into the file.
 */
export function parseProjectFinishSteps(raw: unknown): ProjectFinishSteps {
  const out: ProjectFinishSteps = { steps: Object.create(null) as Record<string, FinishStepEdit>, custom: [] };
  if (!isPlainObject(raw)) return out;
  if (isPlainObject(raw.steps)) {
    for (const [id, value] of Object.entries(raw.steps)) {
      if (Object.keys(out.steps).length >= MAX_FINISH_STEP_EDITS) break;
      if (!STEP_ID_RE.test(id) || !isPlainObject(value)) continue;
      const edit: FinishStepEdit = {};
      if (isAcceptableFinishStepCommand(value.command)) edit.command = value.command.trim();
      if (value.off === true) edit.off = true;
      if (value.cheap === true) edit.cheap = true;
      if (edit.command !== undefined || edit.off || edit.cheap) out.steps[id] = edit;
    }
  }
  if (Array.isArray(raw.custom)) {
    for (const entry of raw.custom) {
      if (out.custom.length >= MAX_CUSTOM_FINISH_STEPS) break;
      if (!isPlainObject(entry)) continue;
      const name = cleanName(entry.name);
      if (!name || typeof entry.id !== "string" || !entry.id.startsWith("custom-") || !STEP_ID_RE.test(entry.id)) continue;
      if (!isAcceptableFinishStepCommand(entry.command)) continue;
      if (out.custom.some((c) => c.id === entry.id)) continue;
      out.custom.push({ id: entry.id, name, command: entry.command.trim(), ...(entry.off === true ? { off: true } : {}) });
    }
  }
  return out;
}

/**
 * A finish-step record off a stored run, or null. Steps that do not parse are
 * dropped. A record from before the steps were advisory reads as it ended:
 * `handed_back` and `needs_owner` were a step that failed.
 */
export function parseFinishStepsRecord(raw: unknown): FinishStepsRecord | null {
  if (!isPlainObject(raw)) return null;
  const verdict = raw.verdict === "passed" ? "passed"
    : raw.verdict === "failed" || raw.verdict === "handed_back" || raw.verdict === "needs_owner" ? "failed"
      : null;
  if (!verdict) return null;
  const steps: FinishStepOutcome[] = [];
  for (const s of Array.isArray(raw.steps) ? raw.steps.slice(0, 40) : []) {
    if (!isPlainObject(s)) continue;
    if (typeof s.id !== "string" || typeof s.name !== "string" || typeof s.command !== "string") continue;
    if (s.result !== "pass" && s.result !== "fail" && s.result !== "not_judged" && s.result !== "skipped") continue;
    steps.push({
      id: s.id.slice(0, 48),
      name: s.name.slice(0, MAX_FINISH_STEP_NAME_CHARS),
      command: s.command.slice(0, MAX_FINISH_STEP_COMMAND_CHARS),
      result: s.result,
      reason: typeof s.reason === "string" ? s.reason.slice(0, 400) : null,
      durationMs: typeof s.durationMs === "number" && Number.isFinite(s.durationMs) && s.durationMs >= 0 ? s.durationMs : 0,
      output: typeof s.output === "string" ? s.output.slice(-FINISH_STEP_OUTPUT_CHARS) : "",
    });
  }
  return {
    verdict,
    steps,
    checkedAt: typeof raw.checkedAt === "number" && Number.isFinite(raw.checkedAt) ? raw.checkedAt : 0,
  };
}

// ─── Detection and the owner's edits, merged ────────────────────────────────

/**
 * The steps that will run for a project, in order: the detected ones (lint,
 * then tests, then typecheck/build) with the owner's edits, then the owner's
 * custom steps, then the built-in identity check when the box has an identity
 * to hold the commits to. Switched-off steps stay in the list, disabled, so
 * the owner sees them and can switch them back on.
 */
export function planFinishSteps(detected: readonly DetectedFinishStep[], stored: ProjectFinishSteps, opts: { identity: string | null }): FinishStepPlan[] {
  const ordered = [...detected].sort((a, b) => FINISH_STEP_PHASES.indexOf(a.phase) - FINISH_STEP_PHASES.indexOf(b.phase));
  const plan: FinishStepPlan[] = ordered.map((step) => {
    const edit = stored.steps[step.id];
    const command = edit?.command ?? step.command;
    return {
      id: step.id,
      name: step.name,
      command,
      phase: step.phase,
      source: "detected",
      // The owner's own command may need another tool: theirs is run as given,
      // and a missing tool shows up as the shell's "not found" (skipped) instead.
      tool: edit?.command ? null : step.tool,
      enabled: edit?.off !== true,
      detectedCommand: edit?.command ? step.command : null,
      scope: edit?.command ? null : step.scope ?? null,
      cheap: edit?.cheap === true,
    };
  });
  for (const custom of stored.custom) {
    plan.push({ id: custom.id, name: custom.name, command: custom.command, phase: "build", source: "custom", tool: null, enabled: custom.off !== true, detectedCommand: null });
  }
  if (opts.identity) {
    plan.push({
      id: GIT_IDENTITY_STEP_ID,
      name: "Commit identity",
      command: `commits authored as ${opts.identity}`,
      phase: "build",
      source: "builtin",
      tool: null,
      enabled: stored.steps[GIT_IDENTITY_STEP_ID]?.off !== true,
      detectedCommand: null,
    });
  }
  return plan;
}

// ─── Changing a project's settings ───────────────────────────────────────────

/**
 * A change to one project's finish steps, as the settings route takes it:
 *
 *   - `steps`  — per step id: `off` switches it off or on; `command` replaces
 *                the detected command, `null` or `""` puts the detected one back;
 *                `cheap` lets a step that cannot be limited to the run's
 *                changed files (a typecheck, a build) run whole;
 *   - `custom` — the project's custom steps, WHOLE (a list replaces the list):
 *                `{ id?, name, command, off? }`, ids kept when given;
 *   - `custom_off` is not a thing: a custom step's switch is `steps[id].off`.
 */
export interface ProjectFinishStepsPatch {
  steps?: Record<string, { command?: string | null; off?: boolean; cheap?: boolean }>;
  custom?: Array<{ id?: string; name: string; command: string; off?: boolean }>;
}

export type ProjectFinishStepsPatchCheck =
  | { ok: true; patch: ProjectFinishStepsPatch }
  | { ok: false; error: string; ownerOnly?: true };

/**
 * Is this a change this caller may make? Checked WHOLE before anything is
 * written.
 *
 * A COMMAND is the owner's alone — editing one or adding a custom step — the
 * rule a command deliverable is held to: the box runs it outside Claude Code's
 * permission layer, so a caller on the MCP bearer able to name one would hold
 * command execution the run's own shell does not grant it. So is marking a
 * step cheap: it makes the box run a whole build where it ran none. Switching
 * a step off or on is anyone's who may change the settings: it only ever makes
 * the box run less, or put back what it detected.
 */
export function readProjectFinishStepsPatch(raw: unknown, owner: boolean): ProjectFinishStepsPatchCheck {
  if (!isPlainObject(raw)) return { ok: false, error: "Finish steps take { steps?: { <id>: { off?, command? } }, custom?: [{ name, command }] }." };
  const unknown = Object.keys(raw).filter((k) => k !== "steps" && k !== "custom" && k !== "project");
  if (unknown.length) return { ok: false, error: `Unknown finish-step field "${unknown[0]}". Use steps or custom.` };
  const patch: ProjectFinishStepsPatch = {};
  const ownerOnly = (): ProjectFinishStepsPatchCheck => ({
    ok: false,
    ownerOnly: true,
    error: "Only the owner can set a finish step's command or add a step; the assistant may switch steps off and on.",
  });
  if ("steps" in raw) {
    if (!isPlainObject(raw.steps)) return { ok: false, error: "steps must be an object of step ids." };
    const steps: NonNullable<ProjectFinishStepsPatch["steps"]> = {};
    for (const [id, value] of Object.entries(raw.steps)) {
      if (!STEP_ID_RE.test(id)) return { ok: false, error: `"${id.slice(0, 48)}" is not a finish step id.` };
      if (!isPlainObject(value)) return { ok: false, error: `steps.${id} must be { off?: boolean, command?: string | null, cheap?: boolean }.` };
      const edit: { command?: string | null; off?: boolean; cheap?: boolean } = {};
      if ("off" in value) {
        if (typeof value.off !== "boolean") return { ok: false, error: `steps.${id}.off must be true or false.` };
        edit.off = value.off;
      }
      if ("cheap" in value) {
        if (typeof value.cheap !== "boolean") return { ok: false, error: `steps.${id}.cheap must be true or false.` };
        if (!owner) return ownerOnly();
        edit.cheap = value.cheap;
      }
      if ("command" in value) {
        if (!owner) return ownerOnly();
        if (id === GIT_IDENTITY_STEP_ID) return { ok: false, error: "The commit-identity step has no command to change; switch it off instead." };
        if (value.command === null || value.command === "") edit.command = null;
        else if (!isAcceptableFinishStepCommand(value.command)) return { ok: false, error: commandRefusal(value.command) };
        else edit.command = value.command.trim();
      }
      steps[id] = edit;
    }
    patch.steps = steps;
  }
  if ("custom" in raw) {
    if (!owner) return ownerOnly();
    if (!Array.isArray(raw.custom)) return { ok: false, error: "custom must be a list of { name, command }." };
    if (raw.custom.length > MAX_CUSTOM_FINISH_STEPS) return { ok: false, error: `A project may add at most ${MAX_CUSTOM_FINISH_STEPS} finish steps.` };
    const custom: NonNullable<ProjectFinishStepsPatch["custom"]> = [];
    for (const entry of raw.custom) {
      if (!isPlainObject(entry)) return { ok: false, error: "Each custom step is { name, command }." };
      const name = cleanName(entry.name);
      if (!name) return { ok: false, error: `A custom step needs a name of at most ${MAX_FINISH_STEP_NAME_CHARS} characters.` };
      if (!isAcceptableFinishStepCommand(entry.command)) return { ok: false, error: commandRefusal(entry.command) };
      const id = typeof entry.id === "string" && entry.id.startsWith("custom-") && STEP_ID_RE.test(entry.id) ? entry.id : undefined;
      if (entry.off !== undefined && typeof entry.off !== "boolean") return { ok: false, error: "A custom step's off must be true or false." };
      custom.push({ ...(id ? { id } : {}), name, command: entry.command.trim(), ...(entry.off === true ? { off: true } : {}) });
    }
    patch.custom = custom;
  }
  if (!patch.steps && !patch.custom) return { ok: false, error: "Nothing to change: give steps or custom." };
  return { ok: true, patch };
}

function commandRefusal(raw: unknown): string {
  if (typeof raw === "string" && isDeniedDeliverableCommand(raw)) {
    return "That command kills processes by name, which is refused here: it is how a run once took this box's own web server down.";
  }
  return `A finish step's command is one line of at most ${MAX_FINISH_STEP_COMMAND_CHARS} characters.`;
}

/** A custom step's id from its name: `custom-` and the name's letters and digits, made unique. */
function customId(name: string, taken: Set<string>): string {
  const slug = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "step";
  let id = `custom-${slug}`;
  for (let n = 2; taken.has(id); n += 1) id = `custom-${slug}-${n}`;
  taken.add(id);
  return id;
}

/** The stored settings with a checked patch applied. Pure: the caller writes the answer. */
export function applyProjectFinishStepsPatch(stored: ProjectFinishSteps, patch: ProjectFinishStepsPatch): ProjectFinishSteps {
  // A Map while the ids come from the patch: a step id never names a property being written.
  const steps = new Map<string, FinishStepEdit>();
  for (const [id, edit] of Object.entries(stored.steps)) steps.set(id, { ...edit });
  let custom = stored.custom.map((c) => ({ ...c }));
  if (patch.custom) {
    const taken = new Set<string>();
    custom = patch.custom.map((c) => {
      const id = c.id && !taken.has(c.id) ? (taken.add(c.id), c.id) : customId(c.name, taken);
      return { id, name: c.name, command: c.command, ...(c.off ? { off: true } : {}) };
    });
    // A custom step that is gone takes its switch with it.
    for (const id of [...steps.keys()]) if (id.startsWith("custom-") && !custom.some((c) => c.id === id)) steps.delete(id);
  }
  for (const [id, edit] of Object.entries(patch.steps ?? {})) {
    const target = custom.find((c) => c.id === id);
    if (target) {
      // A custom step's switch lives on the step itself; its command changes through `custom`.
      if (edit.off !== undefined) {
        if (edit.off) target.off = true;
        else delete target.off;
      }
      continue;
    }
    const next: FinishStepEdit = { ...(steps.get(id) ?? {}) };
    if (edit.off === true) next.off = true;
    if (edit.off === false) delete next.off;
    if (edit.cheap === true) next.cheap = true;
    if (edit.cheap === false) delete next.cheap;
    if (edit.command === null) delete next.command;
    else if (typeof edit.command === "string") next.command = edit.command;
    if (next.command === undefined && !next.off && !next.cheap) steps.delete(id);
    else steps.set(id, next);
  }
  return { steps: Object.assign(Object.create(null) as Record<string, FinishStepEdit>, Object.fromEntries(steps)), custom };
}

// ─── The record: advisory, one round ─────────────────────────────────────────

/**
 * The record a round of steps leaves on the run (TASK-3760): `failed` when a
 * step failed, `passed` otherwise. Advisory — the run is never sent back to
 * work on it, nor settled as given up over it.
 */
export function finishStepsRecord(outcomes: FinishStepOutcome[], now: number = Date.now()): FinishStepsRecord {
  return { verdict: outcomes.some((o) => o.result === "fail") ? "failed" : "passed", steps: outcomes, checkedAt: now };
}

/** The failing steps of a round. */
export function failedSteps(record: Pick<FinishStepsRecord, "steps"> | null | undefined): FinishStepOutcome[] {
  return (record?.steps ?? []).filter((s) => s.result === "fail");
}

// ─── Scoped to the run's own change (TASK-3760) ─────────────────────────────

/** The files a JavaScript/TypeScript linter or test runner takes. */
const JS_SOURCE = /\.[cm]?[jt]sx?$/;
/** A test file by name, the way bun's runner finds one. */
const JS_TEST = /[._](?:test|spec)\.[cm]?[jt]sx?$/;
/** unittest's own default pattern, `test*.py`, on the file's name. */
const PY_TEST = /(?:^|\/)test[^/]*\.py$/;

/** What a scoped step does with the run's changed files: the command to run, or why it runs none. */
export type ScopedFinishStep =
  | { command: string; files: number }
  | { result: "skipped" | "not_judged"; reason: string };

/** One path as one shell word, `./`-led: no file reads as an option, and bun's runner takes it as a path, not a filter. */
function shellWord(text: string, lead = "./"): string {
  return `'${lead}${text.replace(/'/g, "'\\''")}'`;
}

/**
 * The command a scoped step runs on the files the run changed (paths relative
 * to its folder): the linter on the changed files of its kind, the test runner
 * on the tests related to them (at most FINISH_STEP_TEST_WORKERS workers), or
 * the changed test files alone. None of its kind changed is a SKIPPED step;
 * more than MAX_SCOPED_FILES is not judged — never the whole project instead.
 */
export function scopeFinishStep(scope: FinishStepScope, changed: readonly string[]): ScopedFinishStep {
  const workers = `--maxWorkers=${FINISH_STEP_TEST_WORKERS}`;
  const js = "JavaScript or TypeScript";
  const kinds: Record<FinishStepScope, { takes: (f: string) => boolean; kind: string; head: string }> = {
    eslint: { takes: (f) => JS_SOURCE.test(f), kind: js, head: "node_modules/.bin/eslint" },
    ruff: { takes: (f) => /\.pyi?$/.test(f), kind: "Python", head: "ruff check --force-exclude" },
    flake8: { takes: (f) => f.endsWith(".py"), kind: "Python", head: "flake8" },
    vitest: { takes: (f) => JS_SOURCE.test(f), kind: js, head: `node_modules/.bin/vitest related --run --passWithNoTests ${workers}` },
    jest: { takes: (f) => JS_SOURCE.test(f), kind: js, head: `node_modules/.bin/jest --ci --passWithNoTests ${workers} --findRelatedTests` },
    "bun-test": { takes: (f) => JS_TEST.test(f), kind: "test", head: "bun test" },
    unittest: { takes: (f) => PY_TEST.test(f), kind: "test", head: "python3 -m unittest" },
    // Beside a `-s tests` step (tests/ is no package): only the top's own test files are this one's.
    "unittest-top": { takes: (f) => PY_TEST.test(f) && !f.includes("/"), kind: "test", head: "python3 -m unittest" },
    // `discover -s tests` imports them from inside tests/: by module name, tests/ FIRST on the path —
    // `-m unittest` would put the folder itself first, and a same-named module at the top would load instead.
    "unittest-tests": { takes: (f) => PY_TEST.test(f) && f.startsWith("tests/"), kind: "test", head: `python3 -c 'import sys; sys.path.insert(0, "tests"); import unittest; unittest.main(module=None)'` },
  };
  const { takes, kind, head } = kinds[scope];
  const files = changed.filter(takes);
  if (!files.length) return { result: "skipped", reason: `the run changed no ${kind} files` };
  if (files.length > MAX_SCOPED_FILES) return { result: "not_judged", reason: `the run changed ${files.length} ${kind} files, more than ${MAX_SCOPED_FILES} to name one by one` };
  const words = scope === "unittest-tests"
    ? files.map((f) => shellWord(f.slice("tests/".length, -".py".length).split("/").join("."), ""))
    : files.map((f) => shellWord(f));
  return { command: `${head} ${words.join(" ")}`, files: files.length };
}

/**
 * Why a scoped step that passed says so: a lint names what it did not look
 * at — the problems the project already has elsewhere are not the run's.
 */
export function scopedPassReason(scope: FinishStepScope, files: number): string {
  const n = `${files} changed file${files === 1 ? "" : "s"}`;
  if (scope === "eslint" || scope === "ruff" || scope === "flake8") return `checked the ${n} only; problems elsewhere are pre-existing, not in changed files`;
  if (scope === "vitest" || scope === "jest") return `ran the tests related to the ${n} only`;
  return `ran the ${files} changed test file${files === 1 ? "" : "s"} only`;
}
