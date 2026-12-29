/**
 * What DONE means for a coding run, decided before it builds and checked by
 * someone else after it.
 *
 * WHY THIS EXISTS. A run was held to ONE deliverable (./coding-deliverable):
 * a pull request, a list of files, or one command. That is a question about
 * the folder, not about the task — a run could fail on a file name while a
 * real gap in the work passed. So before it builds, a run holds a short list
 * of checks that define done, each naming the evidence it needs; after it, a
 * FRESH checker agent that never saw the builder's reasoning gathers that
 * evidence and reports pass or fail per check; and the run's verdict comes
 * from the list. A failed check goes back to the builder once.
 *
 * PURE on purpose, like ./coding-deliverable: the app renders the list and
 * its results, and mcp/ reads it, so nothing here may pull in `fs`,
 * `child_process` or the runner. Relative imports only for the same reason.
 * The side-effecting half (reading the builder's draft, the checker's
 * throwaway checkout, the round hook) is ./coding-acceptance-check.
 */

import { NOTHING_TO_FIX_ASK } from "./coding-help-rounds";

/**
 * The evidence a check needs — what the checker has to produce to judge it.
 *
 * - `test`       — a test (or the project's suite) that must pass.
 * - `command`    — a command whose result must show something.
 * - `screenshot` — a page or a screen that must look a certain way.
 * - `file`       — a file that must exist and hold something.
 */
export const ACCEPTANCE_EVIDENCE = ["test", "command", "screenshot", "file"] as const;
export type AcceptanceEvidence = (typeof ACCEPTANCE_EVIDENCE)[number];

/** Who wrote a check: the owner, the assistant (the MCP bearer), or the builder agent that drafted it. */
export const ACCEPTANCE_ORIGINS = ["owner", "assistant", "agent"] as const;
export type AcceptanceOrigin = (typeof ACCEPTANCE_ORIGINS)[number];

/** What the checker found. `unverified` — the evidence could not be gathered — never fails a run. */
export const ACCEPTANCE_RESULTS = ["pass", "fail", "unverified"] as const;
export type AcceptanceResultValue = (typeof ACCEPTANCE_RESULTS)[number];

/**
 * Where a run's list stands.
 *
 * - `drafting`  — the feature is on and no list is held yet: the builder is
 *                 asked for one at its settle, when the run will be checked.
 * - `ready`     — a list is held and has not been checked.
 * - `checking`  — the checker is at work; the list can no longer be edited.
 * - `fixing`    — checks failed and the builder is in its fix round.
 * - `passed`    — the checker answered and nothing failed.
 * - `failed`    — the checker answered and something failed.
 * - `unchecked` — the checker could not start, ended without an answer, or the
 *                 run ended before it could be checked: neither pass nor fail.
 * - `accepted`  — it failed, the run gave up, and the owner or the assistant
 *                 took it as it is (`accepted`): completed, the results kept.
 *                 A state of its own, so a restart never replays the failed
 *                 verdict of a run that reads completed (TASK-4087).
 */
export const ACCEPTANCE_STATES = ["drafting", "ready", "checking", "fixing", "passed", "failed", "unchecked", "accepted"] as const;
export type AcceptanceState = (typeof ACCEPTANCE_STATES)[number];

/** How many checks the builder is asked to draft. */
export const MIN_DRAFTED_CHECKS = 3;
export const MAX_DRAFTED_CHECKS = 5;
/** How many checks a GIVEN list (the owner's, the assistant's) may hold. */
export const MIN_GIVEN_CHECKS = 1;
export const MAX_CHECKS = 5;
/** One check is one line: long enough to say what to run and what it must show. */
export const MAX_CHECK_TEXT_CHARS = 300;
/** What the checker's evidence for one check may run to on the record. */
export const MAX_EVIDENCE_CHARS = 600;
/** A note on the record (why it was not checked, the round hook's detail). */
export const MAX_ACCEPTANCE_NOTE_CHARS = 300;
/** How much of the run's own task the checker is quoted; the files it was given are read whole (`given`). */
export const MAX_CHECKER_TASK_QUOTE_CHARS = 4_000;
/** How many changed files the checker is told about by name; the rest are counted. */
export const MAX_CHECKER_FILES = 40;
/** How much of the run's final diff (its review pass's changes included) the checker is quoted. */
export const MAX_CHECKER_DIFF_CHARS = 12_000;
/** How many changes outside the list the record keeps, and how long each one's line may be. */
export const MAX_OUTSIDE = 10;
export const MAX_OUTSIDE_CHARS = 300;
/**
 * How many times a run with no list is asked for one at its settle: once, and
 * once more with the reason its list was refused. Refused again, the run is
 * not checked — and says so.
 */
export const MAX_DRAFT_ROUNDS = 2;

/** The file in the run's evidence folder the builder drafts its list into. */
export const ACCEPTANCE_DRAFT_FILE = "acceptance.json";
/** The largest draft file the box reads. Five one-line checks are a few hundred bytes. */
export const MAX_ACCEPTANCE_DRAFT_BYTES = 16_384;

/**
 * The owner's size: a list the builder DRAFTED is checked only when the run
 * changed at least this many files (`filesTouched.length`). A list that was
 * given is checked whatever the size.
 */
export const DEFAULT_ACCEPTANCE_MIN_FILES = 3;
export const MIN_ACCEPTANCE_MIN_FILES = 1;
export const MAX_ACCEPTANCE_MIN_FILES = 100;

/** The box's own rule when no round hook decides: one fix round. */
export const ACCEPTANCE_FIX_ROUNDS = 1;

/** The id the run's given deliverable carries among the results, judged by the box itself. */
export const DELIVERABLE_CHECK_ID = "deliverable";

export interface AcceptanceCheck {
  /** `c1`…`c5`, by position: what the checker's answer names. */
  id: string;
  text: string;
  evidence: AcceptanceEvidence;
  origin: AcceptanceOrigin;
}

/** A change in the run's final diff that no check covers, as the checker named it. */
export interface AcceptanceOutside {
  file: string;
  change: string;
}

export interface AcceptanceResult {
  /** A check's id, or DELIVERABLE_CHECK_ID. */
  id: string;
  result: AcceptanceResultValue;
  /** What the checker ran or looked at and what it showed — bounded and redacted. */
  evidence: string;
  checkedAt: number;
}

/**
 * The acceptance record a run carries. Null on a run with the feature off when
 * it was made (the owner's switch, frozen like `reviewPass`), and on the runs
 * that are never held to a list of their own: a review pass, a review-loop
 * turn, a checker, a read-only run, a team's planner, lead or reviewer.
 */
export interface RunAcceptance {
  /** The owner's size as it stood when the run was made — see DEFAULT_ACCEPTANCE_MIN_FILES. */
  minFiles: number;
  /** The list came from the caller or was set by the owner or the assistant, rather than drafted by the builder. */
  given: boolean;
  checks: AcceptanceCheck[];
  state: AcceptanceState;
  /** The latest checker's answer, one per check (and the deliverable's, when one was given). */
  results: AcceptanceResult[];
  /** How many times a checker was started for this run. */
  rounds: number;
  /** How many fix rounds the builder was handed. */
  fixRounds: number;
  /** How many times the builder was asked at its settle to write its list (MAX_DRAFT_ROUNDS). Absent on an older record: 0. */
  drafts: number;
  /**
   * What the latest checker found in the final diff — the review pass's
   * changes included — that no check covers. Flagged on the card and in the
   * status; it does not fail the run. Absent on an older record: none.
   */
  outside: AcceptanceOutside[];
  /** The latest checker's run id. */
  checkerRunId: string | null;
  /** That checker's answer was passed over unread after a restart: nothing is merged on it. Here, not only on the checker's record, which the owner's Clear removes. */
  checkerUnread?: boolean;
  checkedAt: number | null;
  /** Why it was not checked, what the round hook said, why a draft was not taken. */
  note: string | null;
  /**
   * Internal, while a checker works: the record whose settle started it (the
   * run itself, or its review pass) and what became of the review pass — the
   * chain the checker's own settle carries on. Set when a draft round is asked
   * for the list too, so the draft round's settle carries the same chain on.
   */
  chain: { runId: string; review: "skipped" | "refused" } | null;
  /** Internal, while a checker works: its throwaway checkout of the run's branch, removed at its settle. */
  checkout: { path: string; project: string } | null;
  /**
   * Internal: the draft round on the record, so a restart knows it (TASK-3514).
   * `pending` from its ask until its resume starts; `running` while the
   * builder's turn is that round's, until a resume of another kind. Absent: null.
   */
  draftTurn?: "pending" | "running" | null;
  /** Who took the run as it is, why and when: on an `accepted` one, and on no other. */
  accepted?: AcceptedAsIs;
}

/** A failed run taken as it is (TASK-4087). `reason` is required of the assistant, the owner may leave it out. */
export interface AcceptedAsIs {
  by: "owner" | "assistant";
  reason: string | null;
  at: number;
}

/** What the round hook is told when checks failed, and what it may answer. */
export interface AcceptanceRoundPoint {
  source: "checker";
  /** The failed checks, in one line. */
  openPoint: string;
}

export type AcceptanceRoundDecision =
  | { action: "off" }
  | { action: "fix"; round: number; max: number }
  | { action: "stop"; rounds: number; max: number; detail: string };

/** A round-cap module's hook: asked before the box hands failed checks back to the builder. */
export type AcceptanceRoundHook = (runId: string, point: AcceptanceRoundPoint) => Promise<AcceptanceRoundDecision>;

/**
 * Why a list was refused. A stable code beside the English, as every refusal
 * in this family has: the card words it in the owner's language, the MCP tool
 * advises on the right thing.
 */
export const ACCEPTANCE_REFUSAL_CODES = [
  "bad_list",
  "too_few",
  "too_many",
  "bad_check",
  "bad_text",
  "bad_evidence",
] as const;
export type AcceptanceRefusalCode = (typeof ACCEPTANCE_REFUSAL_CODES)[number];

export type AcceptanceInput =
  | { ok: true; checks: AcceptanceCheck[] }
  | { ok: false; code: AcceptanceRefusalCode; error: string };

/** Any C0 control character or DEL: a check is one line, and it travels into prompts. */
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function isEvidence(value: unknown): value is AcceptanceEvidence {
  return typeof value === "string" && (ACCEPTANCE_EVIDENCE as readonly string[]).includes(value);
}

function isOrigin(value: unknown): value is AcceptanceOrigin {
  return typeof value === "string" && (ACCEPTANCE_ORIGINS as readonly string[]).includes(value);
}

/** `c1`…`c5`: the ids the box gives a list, by position. */
function checkId(index: number): string {
  return `c${index + 1}`;
}

/**
 * Read a list off UNTRUSTED input — a start request, the edit route, the
 * builder's draft file — or say why not.
 *
 * Absent (`undefined` or `null`) is not a refusal: it is null, a run with no
 * list given. A list is an array of `{ text, evidence }`, or an object holding
 * one as `checks`. Each text is trimmed, one line, at most
 * MAX_CHECK_TEXT_CHARS, with no control character — it is interpolated into
 * the builder's brief, the checker's task and the fix-round nudge, where a
 * line break would let a check forge a line of the box's own prompt. An exact
 * repeat is dropped rather than counted twice. Ids are given here, by
 * position; a caller's own ids are ignored.
 *
 * @param origin   who is giving the list: each check is recorded as theirs
 * @param opts.drafted the builder's draft: held to the 3-5 it was asked for
 * @param opts.previous the list being replaced: a check whose text and
 *        evidence are unchanged keeps the origin it had
 */
export function readAcceptanceInput(
  raw: unknown,
  origin: AcceptanceOrigin,
  opts: { drafted?: boolean; previous?: readonly AcceptanceCheck[] } = {},
): AcceptanceInput | null {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && Array.isArray((raw as { checks?: unknown }).checks)
      ? (raw as { checks: unknown[] }).checks
      : null;
  if (list === null) {
    return { ok: false, code: "bad_list", error: 'Acceptance checks are a list of { "text": string, "evidence": "test" | "command" | "screenshot" | "file" }.' };
  }
  const min = opts.drafted ? MIN_DRAFTED_CHECKS : MIN_GIVEN_CHECKS;
  const max = opts.drafted ? MAX_DRAFTED_CHECKS : MAX_CHECKS;
  const checks: AcceptanceCheck[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return { ok: false, code: "bad_check", error: 'Each acceptance check is an object: { "text": string, "evidence": string }.' };
    }
    const value = entry as Record<string, unknown>;
    if (typeof value.text !== "string") {
      return { ok: false, code: "bad_text", error: "Each acceptance check needs its text." };
    }
    const text = value.text.trim();
    if (!text || text.length > MAX_CHECK_TEXT_CHARS || CONTROL_RE.test(text)) {
      return {
        ok: false,
        code: "bad_text",
        error: `Each acceptance check is one line of at most ${MAX_CHECK_TEXT_CHARS} characters, with no line breaks or control characters.`,
      };
    }
    if (!isEvidence(value.evidence)) {
      return { ok: false, code: "bad_evidence", error: `A check's evidence must be one of ${ACCEPTANCE_EVIDENCE.join(", ")}.` };
    }
    const evidence = value.evidence;
    if (checks.some((c) => c.text === text && c.evidence === evidence)) continue;
    if (checks.length >= max) {
      return { ok: false, code: "too_many", error: `A run holds at most ${max} acceptance checks.` };
    }
    const kept = opts.previous?.find((c) => c.text === text && c.evidence === evidence);
    checks.push({ id: checkId(checks.length), text, evidence, origin: kept?.origin ?? origin });
  }
  if (checks.length < min) {
    return {
      ok: false,
      code: "too_few",
      error: opts.drafted ? `The draft must hold ${MIN_DRAFTED_CHECKS} to ${MAX_DRAFTED_CHECKS} checks.` : `Give at least ${min} acceptance check.`,
    };
  }
  return { ok: true, checks };
}

/** One stored check, or null — exactly what `readAcceptanceInput` writes, nothing else. */
function parseCheck(raw: unknown, index: number): AcceptanceCheck | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (value.id !== checkId(index)) return null;
  if (typeof value.text !== "string") return null;
  const text = value.text;
  if (!text || text !== text.trim() || text.length > MAX_CHECK_TEXT_CHARS || CONTROL_RE.test(text)) return null;
  if (!isEvidence(value.evidence) || !isOrigin(value.origin)) return null;
  return { id: value.id, text, evidence: value.evidence, origin: value.origin };
}

function parseResult(raw: unknown, ids: ReadonlySet<string>): AcceptanceResult | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !ids.has(value.id)) return null;
  if (typeof value.result !== "string" || !(ACCEPTANCE_RESULTS as readonly string[]).includes(value.result)) return null;
  if (typeof value.evidence !== "string" || value.evidence.length > MAX_EVIDENCE_CHARS || CONTROL_RE.test(value.evidence)) return null;
  if (typeof value.checkedAt !== "number" || !Number.isFinite(value.checkedAt)) return null;
  return { id: value.id, result: value.result as AcceptanceResultValue, evidence: value.evidence, checkedAt: value.checkedAt };
}

function countField(raw: unknown): number | null {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 1_000 ? raw : null;
}

/**
 * The acceptance record off a STORED run, or null.
 *
 * Strict, the way `parseDeliverable` is: a hand-edited runs file, or one a
 * newer build wrote, degrades to "this run has no list" — which settles the
 * way a run did before this existed — rather than to a list no surface here
 * can word or a result the checker never gave. Nothing is repaired: a list
 * that is not what the box wrote is no list.
 */
export function parseRunAcceptance(raw: unknown): RunAcceptance | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const minFiles = value.minFiles;
  if (typeof minFiles !== "number" || !Number.isInteger(minFiles) || minFiles < MIN_ACCEPTANCE_MIN_FILES || minFiles > MAX_ACCEPTANCE_MIN_FILES) return null;
  if (typeof value.given !== "boolean") return null;
  if (!Array.isArray(value.checks) || value.checks.length > MAX_CHECKS) return null;
  const checks: AcceptanceCheck[] = [];
  for (let i = 0; i < value.checks.length; i++) {
    const check = parseCheck(value.checks[i], i);
    if (!check) return null;
    checks.push(check);
  }
  if (typeof value.state !== "string" || !(ACCEPTANCE_STATES as readonly string[]).includes(value.state)) return null;
  const state = value.state as AcceptanceState;
  // A state that needs a list with no list under it was not written here.
  if (state !== "drafting" && state !== "unchecked" && checks.length === 0) return null;
  if (!Array.isArray(value.results) || value.results.length > MAX_CHECKS + 1) return null;
  const ids = new Set([...checks.map((c) => c.id), DELIVERABLE_CHECK_ID]);
  const results: AcceptanceResult[] = [];
  for (const entry of value.results) {
    const result = parseResult(entry, ids);
    if (!result || results.some((r) => r.id === result.id)) return null;
    results.push(result);
  }
  const rounds = countField(value.rounds);
  const fixRounds = countField(value.fixRounds);
  if (rounds === null || fixRounds === null) return null;
  const drafts = value.drafts === undefined ? 0 : countField(value.drafts);
  if (drafts === null || drafts > MAX_DRAFT_ROUNDS) return null;
  const outside = value.outside === undefined ? [] : parseOutside(value.outside);
  if (outside === null) return null;
  const checkerRunId = value.checkerRunId === null ? null : typeof value.checkerRunId === "string" && /^run-[0-9a-z]{8}$/.test(value.checkerRunId) ? value.checkerRunId : undefined;
  if (checkerRunId === undefined) return null;
  const checkedAt = value.checkedAt === null ? null : typeof value.checkedAt === "number" && Number.isFinite(value.checkedAt) ? value.checkedAt : undefined;
  if (checkedAt === undefined) return null;
  const note = value.note === null ? null : typeof value.note === "string" && value.note.length <= MAX_ACCEPTANCE_NOTE_CHARS && !CONTROL_RE.test(value.note) ? value.note : undefined;
  if (note === undefined) return null;
  const chain = parseChain(value.chain);
  const checkout = parseCheckout(value.checkout);
  if (chain === undefined || checkout === undefined) return null;
  const draftTurn = value.draftTurn === "pending" || value.draftTurn === "running" ? value.draftTurn : null;
  const accepted = state === "accepted" ? parseAccepted(value.accepted) : null;
  if (state === "accepted" && !accepted) return null;
  return { minFiles, given: value.given, checks, state, results, rounds, fixRounds, drafts, outside, checkerRunId, checkedAt, note, chain, checkout, ...(value.checkerUnread === true ? { checkerUnread: true } : {}), ...(draftTurn ? { draftTurn } : {}), ...(accepted ? { accepted } : {}) };
}

function parseAccepted(raw: unknown): AcceptedAsIs | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { by, reason, at } = raw as Record<string, unknown>;
  if ((by !== "owner" && by !== "assistant") || typeof at !== "number" || !Number.isFinite(at)) return null;
  if (reason !== null && (typeof reason !== "string" || !reason || reason.length > MAX_EVIDENCE_CHARS || CONTROL_RE.test(reason))) return null;
  return { by, reason, at };
}

/** One change outside the list, as the record keeps it: one line each, bounded. */
function outsideLine(raw: unknown): string | null {
  return typeof raw === "string" && raw && raw.length <= MAX_OUTSIDE_CHARS && !CONTROL_RE.test(raw) && raw === raw.trim() ? raw : null;
}

/** The stored `outside` list, exactly as the box writes it, or null. */
function parseOutside(raw: unknown): AcceptanceOutside[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_OUTSIDE) return null;
  const out: AcceptanceOutside[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) return null;
    const file = outsideLine((entry as { file?: unknown }).file);
    const change = outsideLine((entry as { change?: unknown }).change);
    if (file === null || change === null) return null;
    out.push({ file, change });
  }
  return out;
}

function parseChain(raw: unknown): RunAcceptance["chain"] | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.runId !== "string" || !/^run-[0-9a-z]{8}$/.test(value.runId)) return undefined;
  if (value.review !== "skipped" && value.review !== "refused") return undefined;
  return { runId: value.runId, review: value.review };
}

function parseCheckout(raw: unknown): RunAcceptance["checkout"] | undefined {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  // Both reach `git worktree remove`: only the shape the box makes is taken.
  if (typeof value.path !== "string" || typeof value.project !== "string") return undefined;
  if (!isCheckCheckoutPath(value.path) || !value.path.startsWith(`${value.project.replace(/\/+$/, "")}/`)) return undefined;
  return { path: value.path, project: value.project };
}

/** A fresh record for a run the feature is on for: `checks` given, or none yet (the builder drafts them). */
export function newRunAcceptance(minFiles: number, checks: readonly AcceptanceCheck[] | null): RunAcceptance {
  return {
    minFiles,
    given: checks !== null && checks.length > 0,
    checks: checks ? checks.map((c) => ({ ...c })) : [],
    state: checks && checks.length > 0 ? "ready" : "drafting",
    results: [],
    rounds: 0,
    fixRounds: 0,
    drafts: 0,
    outside: [],
    checkerRunId: null,
    checkedAt: null,
    note: null,
    chain: null,
    checkout: null,
  };
}

/** A deep copy, for a clone a route may hold without writing the record. */
export function cloneRunAcceptance(a: RunAcceptance): RunAcceptance {
  return {
    ...a,
    checks: a.checks.map((c) => ({ ...c })),
    results: a.results.map((r) => ({ ...r })),
    outside: (a.outside ?? []).map((o) => ({ ...o })),
    chain: a.chain ? { ...a.chain } : null,
    checkout: a.checkout ? { ...a.checkout } : null,
    ...(a.accepted ? { accepted: { ...a.accepted } } : {}),
  };
}

/** Whether the list may still be edited: before the checker first looks at it. */
export function acceptanceEditable(a: RunAcceptance): boolean {
  // Not while the run is on its way to be asked for its list (its draft round waiting for a slot included).
  return (a.state === "drafting" || a.state === "ready") && a.draftTurn !== "pending";
}

/** The owner's size off a stored config value: absent or out of range is the default. */
export function acceptanceMinFilesFrom(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= MIN_ACCEPTANCE_MIN_FILES && raw <= MAX_ACCEPTANCE_MIN_FILES
    ? raw
    : DEFAULT_ACCEPTANCE_MIN_FILES;
}

/** The switch off a stored config value: absent is ON — only an explicit `false` turns it off. */
export function acceptanceChecksOnFrom(raw: unknown): boolean {
  return raw !== false;
}

/**
 * The throwaway checkout a checker works in: `<project>/.clawbox/worktrees/check-<runId>-<n>`.
 * Recognised by shape, because it is the one path on an acceptance record that
 * reaches `git worktree remove`.
 */
export function checkCheckoutName(runId: string, round: number): string {
  return `check-${runId}-${round}`;
}

export function isCheckCheckoutPath(p: string): boolean {
  return /(^|\/)\.clawbox\/worktrees\/check-run-[0-9a-z]{8}-[1-9][0-9]{0,2}$/.test(p) && !p.split("/").includes("..");
}

// ── What the builder is told ─────────────────────────────────────────────────

function listLines(checks: readonly AcceptanceCheck[]): string {
  return checks.map((c) => `- ${c.id} (${c.evidence}): ${c.text}`).join("\n");
}

/** How a drafted list is written: the file's shape and what makes a check one. */
function draftRules(draftFile: string): string {
  return [
    `Write the ${MIN_DRAFTED_CHECKS} to ${MAX_DRAFTED_CHECKS} checks that show this task is done to ${draftFile} as JSON:`,
    '{"checks": [{"text": "…", "evidence": "test" | "command" | "screenshot" | "file"}]}.',
    `Each is one line (at most ${MAX_CHECK_TEXT_CHARS} characters) that someone who never saw your work can verify: what to run or look at, and what it must show`,
    "(test: a test that must pass; command: a command and the result it must give; screenshot: a page or screen to capture and what it must show; file: a file that must exist and hold something).",
    "A check is about the files and what the project does, never about which branch the work is on, whether it is committed, or what git status shows: the box moves the work between branches and commits it itself.",
  ].join(" ");
}

/**
 * The builder's instruction, appended to its system prompt.
 *
 * With no list: nothing to draft up front (TASK-3514) — a list is asked for
 * at the settle, and only from a run that will be checked (`acceptanceDraftNudge`);
 * the builder is told so in one line. A team's worker (`draftFile` given)
 * still drafts FIRST, into its evidence folder: its team reads the list from
 * there, and its run never reaches that settle. With a list (given, or
 * drafted and read back): work to it.
 */
export function acceptanceBrief(input: { checks: readonly AcceptanceCheck[]; minFiles: number; draftFile?: string | null }): string {
  if (input.checks.length === 0 && input.draftFile) {
    return [
      `Acceptance checks: before you change anything, write the ${MIN_DRAFTED_CHECKS} to ${MAX_DRAFTED_CHECKS} checks that will show this task is done to ${input.draftFile} as JSON:`,
      '{"checks": [{"text": "…", "evidence": "test" | "command" | "screenshot" | "file"}]}.',
      "Each is one line (at most 300 characters) that someone who never saw your work can verify: what to run or look at, and what it must show",
      "(test: a test that must pass; command: a command and the result it must give; screenshot: a page or screen to capture and what it must show; file: a file that must exist and hold something).",
      "A check is about the files and what the project does, never about which branch the work is on, whether it is committed, or what git status shows: the box moves the work between branches and commits it itself.",
      "When you finish, a separate checker verifies every check and any check it fails comes back to you — so make them the real definition of done, then work to them.",
    ].join(" ");
  }
  if (input.checks.length === 0) {
    return `Acceptance checks: when you finish, if this run changed at least ${input.minFiles} files, you will be asked to write the checks that show it is done, and a separate checker verifies them.`;
  }
  return [
    "Acceptance checks: this run is done when these checks hold. When you finish, a separate checker verifies each one, and any check it fails comes back to you. Work to them; do not rewrite them.",
    listLines(input.checks),
  ].join("\n");
}

/**
 * What a finished run with no list is told when it WILL be checked (TASK-3514:
 * a list is drafted only then). It travels on the resumed session's stdin, like
 * the fix round's nudge. `refused` is why the list it wrote was not taken
 * (TASK-3513): it is told the reason and rewrites the list, and the last round
 * says that a list refused again leaves the run unchecked.
 */
export function acceptanceDraftNudge(input: { draftFile: string; files: number; refused: string | null; round: number; max: number }): string {
  const last = input.round >= input.max;
  return [
    input.refused
      ? `Your acceptance checks were not taken: ${input.refused}`
      : `Your work changed ${input.files} files, so a separate checker will now verify it against acceptance checks you write.`,
    `${input.refused ? "Rewrite them." : ""} ${draftRules(input.draftFile)}`.trim(),
    "Write only that file: do not change the project, and do not start over. Then finish with one line.",
    ...(last ? ["This is the last go: a list that is not taken this time leaves the run unchecked."] : []),
  ].join("\n");
}

// ── What the checker is told ─────────────────────────────────────────────────

/** The checker's role, appended to its system prompt. */
export const CHECKER_BRIEF = [
  "You are the CHECKER of a coding run that has finished. A separate agent built it and you did not see its reasoning: judge only what you can see and run yourself, never its claims.",
  "For each acceptance check in your task, gather the evidence it names — run the test or the command, capture the screenshot with your browser tools, read the file — and judge it.",
  "Never change the project: you have no editing tools, and nothing you write is kept.",
  'Answer with ONE JSON object: {"checks": [{"id": "c1", "result": "pass" | "fail" | "unverified", "evidence": "what you ran or looked at, and what it showed"}]} — one entry for every check, by its id.',
  "fail when the evidence shows the check does not hold; unverified only when the evidence could not be gathered at all, saying why.",
  "The object is the LAST thing you write, after your last tool call: no summary or other prose follows it.",
].join(" ");

/** Where the checker stands: a throwaway checkout of the run's branch, a throwaway copy of its folder, or the run's own folder, read-only. */
export interface CheckerPlace {
  folder: string;
  /** Set for a throwaway checkout: the branch it holds and the project it was cut from. */
  checkout: { branch: string; project: string } | null;
  /** Set for a throwaway copy: the run's folder it was copied from. */
  copyOf?: string | null;
}

/** The run's final diff as the checker is shown it: `git diff <base>` of the finished work, review pass included. */
export interface CheckerDiff {
  /** The commit the diff is taken against: where the folder stood when the run began. */
  base: string;
  text: string;
}

/**
 * The checker's task text: the checks, where the work is, what changed — the
 * builder's files and its review pass's, and the final diff (TASK-3515: the
 * checker judges the work as it will ship, not as the builder left it) — and
 * the run's own task for context.
 */
export function checkerTask(input: {
  runId: string;
  task: string;
  checks: readonly AcceptanceCheck[];
  files: readonly string[];
  place: CheckerPlace;
  /** The files the run's review pass changed: named among the files, and marked. */
  reviewFiles?: readonly string[];
  diff?: CheckerDiff | null;
  /** The commit the run started from, where a failure can be shown to be older than its change (TASK-4084); absent for a team's task, whose branch holds the tasks before it. */
  base?: string | null;
  /** Ask for the changes no check covers (`outside`): a single run's checker, not a team's. */
  askOutside?: boolean;
  /** The files the run was given (TASK-4087), by the names they have in the checker's own inputs folder, those the run itself was refused, and those in that folder that changed or came `since`: the run may have written them. */
  given?: { files: readonly string[]; refused: readonly string[]; since?: readonly string[] };
  /** What the look before failed (TASK-4087): judged first, so the target does not move between looks. Never the box's own deliverable check. */
  earlier?: readonly FailedCheck[];
  /** What the assistant said as it sent the run back past its fix-round cap (TASK-4088): a claim for the checker to test. */
  guidance?: string;
}): string {
  const task = input.task.trim();
  const quoted = task.length > MAX_CHECKER_TASK_QUOTE_CHARS ? `${task.slice(0, MAX_CHECKER_TASK_QUOTE_CHARS - 1)}…` : task;
  const reviewFiles = input.reviewFiles ?? [];
  const files = [...input.files, ...reviewFiles.filter((f) => !input.files.includes(f))];
  const named = files.slice(0, MAX_CHECKER_FILES);
  const more = files.length - named.length;
  const diff = input.diff && input.diff.text.trim() ? input.diff : null;
  const diffText = diff && diff.text.length > MAX_CHECKER_DIFF_CHARS ? `${diff.text.slice(0, MAX_CHECKER_DIFF_CHARS)}\n… cut here: read the changed files for the rest.` : diff?.text;
  const where = input.place.checkout
    ? `Your folder: ${input.place.folder} — a throwaway checkout of the run's branch ${input.place.checkout.branch}, with the project's node_modules linked in when it has one. The project itself is at ${input.place.checkout.project}. Nothing you write here is kept.`
    : input.place.copyOf
      ? `Your folder: ${input.place.folder} — a throwaway copy of the run's folder ${input.place.copyOf}, with its node_modules linked in when it has one. Nothing you write here is kept.`
      : `Your folder: ${input.place.folder} — the run's own folder, which you may only read: you can run nothing here, so a check that needs a run is unverified — say so.`;
  // Said here, not in CHECKER_BRIEF: a team's checker is known by that brief's exact words.
  const { checkout, copyOf } = input.place;
  const notTheRuns = [
    ...(input.base ? [`the same command gives the same errors on the commit the run started from, ${input.base} (${checkout ? `git checkout --detach ${input.base} in your folder, run it, then git checkout -` : `mkdir start-commit && git -C '${copyOf?.replaceAll("'", "'\\''")}' archive ${input.base} | tar -x -C start-commit in your folder, and run it there`})`] : []),
    "a package the run's change did not bring in is missing from the linked node_modules, or a tool refuses it because it is a link out of your folder",
  ].join("; or ");
  const given = input.given ?? { files: [], refused: [] };
  const since = given.since ?? [];
  const earlier = input.earlier ?? [];
  return [
    `Acceptance check of ${input.runId}. Check each of these against the finished work and answer with the JSON object your brief describes:`,
    listLines(input.checks),
    // Said in words the runner's tool decision reads (looksVisual): a checker
    // that has to capture a page is given the browser tools to do it with.
    ...(input.checks.some((c) => c.evidence === "screenshot") ? ["For a screenshot check, open the page in the browser and capture it with your browser tools."] : []),
    where,
    ...(checkout || copyOf ? [`One exception to your brief: a failed check is "unverified", not "fail", only when you have SHOWN that the run's change is not the cause: ${notTheRuns}. Put that proof in the evidence: ${input.base ? "the command, the commit and the errors on both sides, or " : ""}the package and what shows it. A failure the run's change causes or adds to, or whose cause you did not establish, is "fail": an error in a file the run did not touch is no proof by itself. So is anything the run was asked to add, change or fix that is still missing or broken, whatever the code before it shows.`] : []),
    // Beside the brief, not in it, for the same reason (TASK-4087).
    [
      `What fails a check: its own words, read with the run's task${given.files.length ? " and the files it was given" : ""}, SHOWN not to hold. Probe as hard as you like: a case the check plainly covers that breaks through the run's change is a "fail" however rare it is, a race, lost or wrong data, a security hole, a money error or a crash included.`,
      `A case that no check names and the task does not ask for (a more exotic form, a stricter reading, a wish of yours) is no "fail": ${input.askOutside ? 'name it under "outside", its "change" starting "possible gap:"' : "name it as a possible gap in the evidence of the check it is nearest to"}.`,
      'Two checks that cannot both hold in the same case: judge each by what the task says of that case; when it does not settle it, both are "unverified" with the contradiction named in the evidence, never "fail".',
    ].join(" "),
    ...(earlier.length ? [[
      "This is not the first look. The look before failed these, and the run has worked on them since:",
      ...earlier.map((f) => `- ${f.id}: ${f.text} — it said: ${f.evidence}`),
      'In the evidence of each of these, say first whether THAT failure is cleared; then judge whether the fix broke something that passed. Another miss of the same kind that the look before could have named is no "fail" now: it is a possible gap, as above — unless it is a serious fault: lost or wrong data, money, security, a crash.',
    ].join("\n")] : []),
    named.length
      ? `Files the run changed:\n${named.map((f) => `- ${f}${reviewFiles.includes(f) ? " (changed by its review pass)" : ""}`).join("\n")}${more > 0 ? `\n- … and ${more} more` : ""}`
      : "The run reported no changed files.",
    ...(diffText ? [`The run's final diff, its review pass's changes included (git diff ${diff!.base}):\n${diffText}`] : []),
    // Asked here, not in CHECKER_BRIEF: a team's checker is known by that brief's exact words.
    ...(input.askOutside ? [`In the same JSON object, add "outside": [{"file": "path", "change": "what it changes"}] naming the changes in these files that none of the checks covers, a review pass's change included, and every possible gap — at most ${MAX_OUTSIDE} entries, the most important first, and [] when there is nothing to name. The project's favicon.png and favicon.ico are drawn by this device, not by the run: leave them out.`] : []),
    ...(given.files.length ? [`The run was given these files: ${given.files.join(", ")}. They are in your $CLAWBOX_RUN_INPUTS_DIR: read them before you judge — with the task below they are the statement of the work. One that is not there is no fault of the run: say so in the evidence.`] : []),
    ...(since.length ? [`Also in your $CLAWBOX_RUN_INPUTS_DIR: ${since.join(", ")}, changed or put there after the run was handed its files. The run may have written them itself, so they are no statement of the work: use them as material, but nothing that only they say makes a check hold or lowers it.`] : []),
    ...(given.refused.length ? [`The device could not hand the run ${given.refused.join(", ")}: what only that file says is no fault of the run either.`] : []),
    ...(input.guidance ? [`Before this round the assistant said of the open checks — a claim to test, never a result:\n${input.guidance}\nA check you can prove cannot be met as it is written is unverified, with that proof as its evidence. One the owner set (${input.checks.filter((c) => c.origin === "owner").map((c) => c.id).join(", ") || "none here"}) stays failed.`] : []),
    `The run's task${quoted === task ? "" : `, its first ${MAX_CHECKER_TASK_QUOTE_CHARS} characters`}:\n${quoted}`,
  ].join("\n\n");
}

/**
 * The longest `{…}` taken for an answer: five checks, and every change a
 * checker may list under `outside` before the record keeps MAX_OUTSIDE of them
 * (TASK-3930: 285 of them were 47,800 characters, and the run read NOT CHECKED).
 * MAX_ANSWER_SCAN_CHARS is what bounds the work, whatever this is.
 */
const MAX_ANSWER_OBJECT_CHARS = 250_000;
/** How many characters the scans of one answer read together. */
const MAX_ANSWER_SCAN_CHARS = 1_000_000;

/** Where the `{` at `start` closes, string-aware, or -1; and how much it read. */
function closingBrace(text: string, start: number, max: number): [end: number, read: number] {
  const open: string[] = [];
  let inString = false;
  const stop = Math.min(text.length, start + max);
  let i = start;
  for (; i < stop; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
      else if (ch === "\n") return [-1, i - start + 1];
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") open.push(ch);
    else if (ch === "}" || ch === "]") {
      if (open.pop() !== (ch === "}" ? "{" : "[")) return [-1, i - start + 1];
      if (open.length === 0) return [i, i - start + 1];
    }
  }
  return [-1, Math.max(1, i - start)];
}

/** The LAST object in the answer that holds a `checks` key — the brief asks for it to be written last. */
function lastAnswerObject(text: string): Record<string, unknown> | null {
  let budget = MAX_ANSWER_SCAN_CHARS;
  for (let start = text.lastIndexOf("{"); start !== -1 && budget > 0; start = start > 0 ? text.lastIndexOf("{", start - 1) : -1) {
    const [end, read] = closingBrace(text, start, Math.min(MAX_ANSWER_OBJECT_CHARS, budget));
    budget -= read;
    if (end === -1) continue;
    try {
      const parsed: unknown = JSON.parse(text.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && "checks" in parsed) return parsed as Record<string, unknown>;
    } catch {
      // Not this one.
    }
  }
  return null;
}

/** Evidence as the record keeps it: one line, bounded. */
export function boundEvidence(text: string): string {
  const flat = text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return flat.length > MAX_EVIDENCE_CHARS ? `${flat.slice(0, MAX_EVIDENCE_CHARS - 1)}…` : flat;
}

export type CheckerAnswer =
  | { ok: true; results: { id: string; result: AcceptanceResultValue; evidence: string }[]; outside: AcceptanceOutside[] }
  | { ok: false; reason: string };

/** One line of an `outside` entry: flattened, redacted, bounded. */
function boundOutside(text: string, redact: (text: string) => string): string {
  const flat = redact(text).replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim();
  return flat.length > MAX_OUTSIDE_CHARS ? `${flat.slice(0, MAX_OUTSIDE_CHARS - 1)}…` : flat;
}

/**
 * The answer's `outside` list (TASK-3515), read leniently where the checks
 * are read strictly: it is a flag beside the verdict, never the verdict, so an
 * entry that is not `{ file, change }` is left out rather than costing the run
 * its whole answer. No list is none.
 */
function readOutside(raw: unknown, redact: (text: string) => string): AcceptanceOutside[] {
  if (!Array.isArray(raw)) return [];
  const out: AcceptanceOutside[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_OUTSIDE) break;
    if (typeof entry !== "object" || entry === null) continue;
    const value = entry as Record<string, unknown>;
    if (typeof value.file !== "string" || typeof value.change !== "string") continue;
    const file = boundOutside(value.file, redact);
    const change = boundOutside(value.change, redact);
    if (file && change) out.push({ file, change });
  }
  return out;
}

/**
 * The checker's answer read as one result per check — strict, the way the team
 * reviewer's verdict is read (`parseVerdict`). An answer that is not what the
 * checker said is never repaired into one: no object, an unknown or repeated
 * id, a check left out, a result that is not pass, fail or unverified, or a
 * result with no evidence is NO answer — and a run with no answer is neither
 * passed nor failed by the list.
 */
export function parseCheckerAnswer(text: string | null | undefined, checks: readonly AcceptanceCheck[], redact: (text: string) => string = (t) => t): CheckerAnswer {
  if (!text || !text.trim()) return { ok: false, reason: "The checker answered nothing." };
  const obj = lastAnswerObject(text);
  if (!obj) return { ok: false, reason: "The checker's answer holds no JSON object with its checks." };
  if (!Array.isArray(obj.checks)) return { ok: false, reason: "The checker's answer has no list of checks." };
  const ids = new Set(checks.map((c) => c.id));
  const results: { id: string; result: AcceptanceResultValue; evidence: string }[] = [];
  for (const entry of obj.checks) {
    if (typeof entry !== "object" || entry === null) return { ok: false, reason: "An entry of the checker's answer is not an object." };
    const value = entry as Record<string, unknown>;
    if (typeof value.id !== "string" || !ids.has(value.id)) return { ok: false, reason: `The checker answered for a check this run does not hold (${JSON.stringify(value.id)}).` };
    if (results.some((r) => r.id === value.id)) return { ok: false, reason: `The checker answered twice for ${value.id}.` };
    if (typeof value.result !== "string" || !(ACCEPTANCE_RESULTS as readonly string[]).includes(value.result)) {
      return { ok: false, reason: `The checker's result for ${value.id} is not pass, fail or unverified (${JSON.stringify(value.result)}).` };
    }
    // Redacted (`redact`: the run's secrets) BEFORE it is bounded: a secret cut
    // at the limit would leave a fragment the redaction no longer matches.
    const evidence = typeof value.evidence === "string" ? boundEvidence(redact(value.evidence)) : "";
    if (!evidence) return { ok: false, reason: `The checker gave no evidence for ${value.id}.` };
    results.push({ id: value.id, result: value.result as AcceptanceResultValue, evidence });
  }
  const missing = checks.filter((c) => !results.some((r) => r.id === c.id)).map((c) => c.id);
  if (missing.length) return { ok: false, reason: `The checker did not answer for ${missing.join(", ")}.` };
  return { ok: true, results, outside: readOutside(obj.outside, redact) };
}

// ── After the verdict ────────────────────────────────────────────────────────

/** A failed check and what showed it, for the nudge and the reason. */
export interface FailedCheck {
  id: string;
  /** The check's own text, or the deliverable's description. */
  text: string;
  evidence: string;
}

/** The failed results of a record, each with its check's text. */
export function failedChecks(a: RunAcceptance, deliverableText: string | null): FailedCheck[] {
  const out: FailedCheck[] = [];
  for (const r of a.results) {
    if (r.result !== "fail") continue;
    const text = r.id === DELIVERABLE_CHECK_ID ? deliverableText ?? "the run's deliverable" : a.checks.find((c) => c.id === r.id)?.text;
    if (text) out.push({ id: r.id, text, evidence: r.evidence });
  }
  return out;
}

/** The failed checks on one line: what the round hook is told. */
export function acceptanceOpenPoint(failed: readonly FailedCheck[]): string {
  return failed.map((f) => `${f.id}: ${f.text}`).join("; ");
}

/**
 * What the builder is told for its fix round: only the failed checks and what
 * showed them. It travels on the resumed session's stdin — "do not start over"
 * is load-bearing for the reason it is in `completionNudge`: the transcript of
 * the work is still there, and a builder told only "this failed" rewrote it.
 * The check texts are one line by construction; the evidence is flattened and
 * bounded before it reaches the record.
 */
export function acceptanceNudge(failed: readonly FailedCheck[], round?: { round: number; max: number }): string {
  return [
    `Not all of this run's acceptance checks passed. A separate checker looked at your finished work${round ? ` (fix round ${round.round} of ${round.max})` : ""} and these failed:`,
    ...failed.map((f) => `- ${f.id}: ${f.text} — checker: ${f.evidence}`),
    "",
    "Carry on in the same folder from where the transcript leaves off — do not start over, and do not re-do work that is already done.",
    "Fix what failed, verify each of these checks yourself, and then finish with one line saying what you fixed. The checker looks again when you finish.",
    NOTHING_TO_FIX_ASK,
  ].join("\n");
}

/** The reason a run whose checks still fail is recorded with. */
export function acceptanceGaveUpReason(failed: readonly FailedCheck[], fixRounds: number, detail: string | null): string {
  const named = failed.map((f) => `${f.id} (${f.text})`).join(", ");
  const after = fixRounds === 0 ? "" : fixRounds === 1 ? " after a fix round" : ` after ${fixRounds} fix rounds`;
  return `Acceptance checks still failing${after}: ${named}.${detail ? ` ${detail}` : ""} This is not finished. Resume it to carry on in the same session, or accept it as it is; both are on its page.`;
}

/**
 * A round hook's answer, read strictly. Anything that is not one of the three
 * shapes is no answer — the box's own one-round rule then decides — never a
 * guess at what the hook meant.
 */
export function readRoundDecision(raw: unknown): AcceptanceRoundDecision | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1_000;
  if (value.action === "off") return { action: "off" };
  if (value.action === "fix" && whole(value.round) && whole(value.max) && value.round >= 1) return { action: "fix", round: value.round, max: value.max };
  if (value.action === "stop" && whole(value.rounds) && whole(value.max)) {
    const detail = typeof value.detail === "string" ? value.detail.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, MAX_ACCEPTANCE_NOTE_CHARS) : "";
    return { action: "stop", rounds: value.rounds, max: value.max, detail };
  }
  return null;
}
