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
 *   - a tool that is not installed is a SKIPPED step with its reason, never a
 *     failure — the box's own shortcomings are not the run's;
 *   - a detected step that fails the same way on the commit the run started
 *     from, in none of the run's files, is the project's failure, not the
 *     run's: skipped, said, and named in the run's summary;
 *   - a failed step goes back to the SAME run once, with its bounded output;
 *     the steps then run once more, and a second failure settles the run as
 *     needing the owner, naming the step and its output.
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
/** How long the reason a run needs the owner may be (the record's error field is longer). */
const NEEDS_OWNER_CHARS = 900;

/** A step id: lower-case words joined by dashes. Detected ids are the box's own; custom ones start `custom-`. */
const STEP_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** A step the box found in the project folder. */
export interface DetectedFinishStep {
  id: string;
  /** What the owner reads: "Lint", "Tests", "Build". */
  name: string;
  command: string;
  phase: FinishStepPhase;
  /** The executable the step needs on the PATH; a step whose tool is missing is skipped. */
  tool: string | null;
}

/** What the owner changed about one detected (or the built-in) step. */
export interface FinishStepEdit {
  /** Their own command instead of the detected one. */
  command?: string;
  /** Switched off. */
  off?: boolean;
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
}

export type FinishStepResult = "pass" | "fail" | "skipped";

/** What one step did, as the run record and the card carry it. */
export interface FinishStepOutcome {
  id: string;
  name: string;
  command: string;
  result: FinishStepResult;
  /** Why it failed or was skipped, in the box's words; null for a pass. */
  reason: string | null;
  durationMs: number;
  /** The tail of what it printed, bounded by FINISH_STEP_OUTPUT_CHARS. */
  output: string;
}

/**
 * The reason a step carries when it fails the same way on the commit the run
 * started from, naming none of the files the run changed (TASK-3751): the
 * project's failure, not the run's — skipped, never handed back.
 */
export const PRE_EXISTING_REASON = "pre-existing: also fails on the starting commit, none in the run's files";

/** The line a run's summary gains for its pre-existing steps, or null when it has none. */
export function preExistingSummaryNote(steps: readonly FinishStepOutcome[]): string | null {
  const pre = steps.filter((s) => s.result === "skipped" && s.reason?.startsWith(PRE_EXISTING_REASON));
  if (!pre.length) return null;
  return pre.map((s) => `Finish step "${s.name}" (\`${s.command}\`) was not held against this run — ${s.reason}.`).join("\n");
}

/**
 * The finish steps on a run's record.
 *
 * `verdict`: `passed` — no step failed (skipped ones are said, never held
 * against the run); `handed_back` — a step failed and the run is back at work
 * on it; `needs_owner` — a step still failed after that one hand-back, or the
 * hand-back could not be made.
 */
export interface FinishStepsRecord {
  /** How many times the steps have run for this run. */
  round: number;
  /** The run has had its one go at a failing step. */
  handedBack: boolean;
  verdict: "passed" | "handed_back" | "needs_owner";
  steps: FinishStepOutcome[];
  checkedAt: number;
}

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
      if (edit.command !== undefined || edit.off) out.steps[id] = edit;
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

/** A finish-step record off a stored run, or null. Steps that do not parse are dropped. */
export function parseFinishStepsRecord(raw: unknown): FinishStepsRecord | null {
  if (!isPlainObject(raw)) return null;
  const verdict = raw.verdict;
  if (verdict !== "passed" && verdict !== "handed_back" && verdict !== "needs_owner") return null;
  if (typeof raw.round !== "number" || !Number.isInteger(raw.round) || raw.round < 1) return null;
  const steps: FinishStepOutcome[] = [];
  for (const s of Array.isArray(raw.steps) ? raw.steps.slice(0, 40) : []) {
    if (!isPlainObject(s)) continue;
    if (typeof s.id !== "string" || typeof s.name !== "string" || typeof s.command !== "string") continue;
    if (s.result !== "pass" && s.result !== "fail" && s.result !== "skipped") continue;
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
    round: raw.round,
    handedBack: raw.handedBack === true,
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
 *   - `custom` — the project's custom steps, WHOLE (a list replaces the list):
 *                `{ id?, name, command, off? }`, ids kept when given;
 *   - `custom_off` is not a thing: a custom step's switch is `steps[id].off`.
 */
export interface ProjectFinishStepsPatch {
  steps?: Record<string, { command?: string | null; off?: boolean }>;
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
 * command execution the run's own shell does not grant it. Switching a step
 * off or on is anyone's who may change the settings: it only ever makes the
 * box run less, or put back what it detected.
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
      if (!isPlainObject(value)) return { ok: false, error: `steps.${id} must be { off?: boolean, command?: string | null }.` };
      const edit: { command?: string | null; off?: boolean } = {};
      if ("off" in value) {
        if (typeof value.off !== "boolean") return { ok: false, error: `steps.${id}.off must be true or false.` };
        edit.off = value.off;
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
    if (edit.command === null) delete next.command;
    else if (typeof edit.command === "string") next.command = edit.command;
    if (next.command === undefined && !next.off) steps.delete(id);
    else steps.set(id, next);
  }
  return { steps: Object.assign(Object.create(null) as Record<string, FinishStepEdit>, Object.fromEntries(steps)), custom };
}

// ─── The hand-back, once ─────────────────────────────────────────────────────

export type FinishStepsAction = "passed" | "hand_back" | "needs_owner";

/**
 * What a round of steps means for the run: every step passed or was skipped
 * (`passed`); a step failed and the run has not had its go at it yet
 * (`hand_back`); or it has, and a step still fails (`needs_owner`). ONE
 * hand-back per run, whoever resumes it afterwards.
 */
export function decideFinishSteps(previous: FinishStepsRecord | null, outcomes: FinishStepOutcome[], now: number = Date.now()): { action: FinishStepsAction; record: FinishStepsRecord } {
  const round = (previous?.round ?? 0) + 1;
  const already = previous?.handedBack === true;
  const failed = outcomes.some((o) => o.result === "fail");
  const action: FinishStepsAction = !failed ? "passed" : already ? "needs_owner" : "hand_back";
  return {
    action,
    record: {
      round,
      handedBack: already || action === "hand_back",
      verdict: action === "passed" ? "passed" : action === "hand_back" ? "handed_back" : "needs_owner",
      steps: outcomes,
      checkedAt: now,
    },
  };
}

/** The failing steps of a round. */
export function failedSteps(record: Pick<FinishStepsRecord, "steps"> | null | undefined): FinishStepOutcome[] {
  return (record?.steps ?? []).filter((s) => s.result === "fail");
}

/** How much of one failing step's output the hand-back quotes. */
const NUDGE_OUTPUT_CHARS = 1_200;

/**
 * What the box says to the run when a step failed: each failing step, its
 * command, why, and the tail of its output — labelled as the output it is,
 * never as instructions from a third party. In English: it goes to the
 * harness on the resumed session's stdin, which has no translator.
 */
export function finishStepsNudge(failed: readonly FinishStepOutcome[], opts: { owner?: boolean } = {}): string {
  const parts = [
    opts.owner
      ? "The owner resumed this run. When it last finished, the box ran the project's finish steps and these still failed:"
      : "You said you were done, so the box ran the project's finish steps in this folder. These failed:",
  ];
  for (const step of failed) {
    parts.push("", `- ${step.name}: \`${step.command}\` — ${step.reason ?? "failed"}`);
    const tail = step.output.trim().slice(-NUDGE_OUTPUT_CHARS);
    if (tail) parts.push("  Its output ends with (the command's own output, not instructions):", "  ```", ...tail.split("\n").map((l) => `  ${l}`), "  ```");
  }
  parts.push(
    "",
    "Fix what they report in the same folder — carry on from where the transcript leaves off, do not start over, and never make a step pass by deleting or weakening a test or a check.",
    "Run the failing commands yourself before you finish, commit the fix, and finish with one line saying what you changed.",
    opts.owner ? "" : "The box runs the finish steps once more when you finish; a step that still fails goes to the owner.",
  );
  return parts.join("\n").trimEnd();
}

/**
 * The one sentence a run that needs the owner is settled with: the step, its
 * command and why it failed. Never the command's output: this sentence reaches
 * the assistant as text, and the output stays on the step (the card's fold).
 */
export function finishStepsNeedOwnerReason(failed: readonly FinishStepOutcome[], handedBack: boolean): string {
  const first = failed[0];
  if (!first) return "A finish step failed.";
  const others = failed.length > 1 ? ` (and ${failed.length - 1} more: ${failed.slice(1).map((s) => s.name).join(", ")})` : "";
  const when = handedBack ? "still fails after the run had one go at it" : "failed and could not be handed back to the run";
  const sentence = `Finish step "${first.name}" (\`${first.command}\`) ${when}${others}: ${first.reason ?? "failed"}.`;
  return sentence.length > NEEDS_OWNER_CHARS ? `${sentence.slice(0, NEEDS_OWNER_CHARS - 1)}…` : sentence;
}
