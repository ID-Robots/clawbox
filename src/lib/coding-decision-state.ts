/**
 * The decision inbox's shapes and words: one entry for every point where a
 * Coding Agent run or team waits on a person — a pull request to merge, a cap
 * that ran out, a question the agent asked, an approval only the owner gives.
 *
 * PURE and browser-safe: types, vocabularies as exported const arrays (the
 * app keys its translations on `reason` and on choice ids), the defensive
 * parse of a stored entry, and the builders of the box's own entries. The
 * store is src/lib/coding-decisions.ts; what an answer does is
 * src/lib/coding-decision-effects.ts.
 *
 * WORDS. `ask`, `unblocks` and a choice's `label` are the box's own English
 * sentences, built from facts it holds (a run id, a pull request number, a
 * count). The one exception is an entry `askedBy: "agent"`, whose `ask` is
 * the run's own words — never put in front of the owner as the box's, and
 * never in a desktop notice (coding-decision-notify.ts). `params` carries
 * numbers and ids only, for the app to word the entry in the owner's language.
 */

import { HELP_ROUNDS_BEFORE_OWNER } from "./coding-help-rounds";
import { redactCredentialShapes } from "./incident-sanitize";

export const DECISION_KINDS = ["merge", "capped", "question", "approval"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export const DECISION_STATUSES = ["open", "closed"] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const DECISION_CLOSED_REASONS = ["answered", "superseded"] as const;
export type DecisionClosedReason = (typeof DECISION_CLOSED_REASONS)[number];

export const DECISION_ASKED_BY = ["box", "agent"] as const;
export type DecisionAskedBy = (typeof DECISION_ASKED_BY)[number];

/** `user`: a user of this box the owner picked to answer decisions (TASK-3892), always with their name. */
export const DECISION_ANSWER_BY = ["owner", "user", "assistant"] as const;
export type DecisionAnswerBy = (typeof DECISION_ANSWER_BY)[number];

export const DECISION_ANSWER_VIA = ["app", "desktop", "telegram", "assistant"] as const;
export type DecisionAnswerVia = (typeof DECISION_ANSWER_VIA)[number];

/**
 * Why an entry exists — what the app translates. Single runs (this module's
 * builders), then a coding team's. Another module may use a reason of its own
 * (any camelCase word, see isDecisionReason); the app words an unknown one
 * with `ask` as it is.
 */
export const DECISION_REASONS = [
  "reviewClean",
  "reviewRoundsOut",
  "reviewStalled",
  "reviewHeld",
  "reviewUnvouched",
  "deliverableMissing",
  "finishStepsFailed",
  "fixRoundsOut",
  "runQuestion",
  "teamPrGreen",
  "teamPrLeftOpen",
  "teamCiRoundsOut",
  "teamTaskRejected",
  "teamFixRoundsOut",
  "teamUnlanded",
  "teamQuestion",
] as const;
export type KnownDecisionReason = (typeof DECISION_REASONS)[number];
/** The single-run review endings a review loop decides (decideReviewRound) and settleReview records. */
export type ReviewDecisionReason = "reviewClean" | "reviewRoundsOut" | "reviewStalled" | "reviewHeld" | "reviewUnvouched";

/** What a person can answer. `leave` is everywhere and does nothing but close the entry; `assistant` hands a capped change back to the assistant (withHelp). */
export const DECISION_CHOICE_IDS = ["mergeNow", "anotherRound", "checkAgain", "tryAgain", "assistant", "reply", "leave"] as const;
export type DecisionChoiceId = (typeof DECISION_CHOICE_IDS)[number];

/**
 * What an answer does, as DATA on the entry so it survives a restart: the
 * dispatcher in coding-decision-effects.ts reads it with the chosen id.
 *  - none: nothing beyond closing the entry.
 *  - reviewLoop: a single run's review loop (mergeNow, anotherRound, checkAgain).
 *  - resumeRun: resume a paused or given-up run in place (tryAgain), or give
 *    a change the fix-round cap stopped one more round and resume it
 *    (anotherRound, coding-agent.ts `answerFixCapDecision`).
 *  - tellRun: the generic one — the typed reply, or the chosen label, goes to
 *    the run as a message, and a paused or given-up run is resumed (a run that
 *    ended with a resumable session gets a follow-up turn).
 *  - team: a coding team's (coding-team.ts `answerTeamDecision`), by reason —
 *    merge its pull request, bring it back to work, or tell the run that asked.
 */
export const DECISION_EFFECTS = ["none", "reviewLoop", "resumeRun", "tellRun", "team"] as const;
export type DecisionEffect = (typeof DECISION_EFFECTS)[number];

export interface DecisionChoice {
  id: DecisionChoiceId;
  label: string;
  recommended?: boolean;
}

export interface DecisionAnswer {
  choiceId: DecisionChoiceId;
  text: string | null;
  by: DecisionAnswerBy;
  via: DecisionAnswerVia;
  /** The signed-in person's name when the box knows it, else null. */
  name: string | null;
  at: number;
}

export interface DecisionOutcome {
  ok: boolean;
  /** The box's words on what the answer did, or why it could not. */
  detail: string | null;
  at: number;
}

export type DecisionParams = Record<string, number | string>;

export interface DecisionEntry {
  /** `dec-` + 8 of [a-z0-9]. */
  id: string;
  /** The waiting point: one OPEN entry per key (see openDecision). */
  key: string;
  kind: DecisionKind;
  /** A DECISION_REASONS word, or another module's camelCase one. */
  reason: string;
  /** Numbers and ids only. */
  params: DecisionParams;
  runId: string | null;
  teamId: string | null;
  taskId: string | null;
  projectId: string | null;
  ask: string;
  unblocks: string;
  askedBy: DecisionAskedBy;
  /** The recommended choice first. */
  choices: DecisionChoice[];
  /** Whether a typed answer is offered (the `reply` choice carries it). */
  freeText: boolean;
  status: DecisionStatus;
  createdAt: number;
  closedAt: number | null;
  closedReason: DecisionClosedReason | null;
  /**
   * The answer that closed it. On an OPEN entry with `outcome.ok === false`,
   * the last answer whose effect failed — the entry was re-opened so it can be
   * answered again.
   */
  answer: DecisionAnswer | null;
  outcome: DecisionOutcome | null;
  effect: DecisionEffect;
  /** A capped change the assistant helped with (withHelp): what it told the run, the newest last. A model's words, shown as quoted. */
  tried?: string[];
  /** …and what is still open, in one sentence: a checker's words, shown as quoted. */
  stillOpen?: string;
  /**
   * The SHA-256 (hex) of the secret its chat buttons carry
   * (coding-decision-notify.ts): a tap answers only with that secret. Absent
   * on an entry from before it, whose buttons then answer nothing.
   */
  tapHash?: string;
}

/** What a module hands openDecision. Everything not given takes its empty value. */
export interface OpenDecisionInput {
  key: string;
  kind: DecisionKind;
  reason: string;
  params?: DecisionParams;
  runId?: string | null;
  teamId?: string | null;
  taskId?: string | null;
  projectId?: string | null;
  ask: string;
  unblocks: string;
  askedBy?: DecisionAskedBy;
  choices: DecisionChoice[];
  freeText?: boolean;
  effect?: DecisionEffect;
  tried?: string[];
  stillOpen?: string;
}

export const DECISION_ID_RE = /^dec-[a-z0-9]{8}$/;
/** Run, team, task and project ids, and a key's parts: no spaces, nothing a path or a shell reads. */
export const DECISION_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
const PARAM_NAME_RE = /^[a-z][A-Za-z0-9]{0,39}$/;
const PARAM_STRING_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
const REASON_RE = /^[a-z][A-Za-z0-9]{2,39}$/;
export const MAX_DECISION_ASK_CHARS = 2_000;
export const MAX_DECISION_UNBLOCKS_CHARS = 500;
export const MAX_DECISION_LABEL_CHARS = 80;
/** A typed answer: room for the frame the box puts around it inside a run message (MAX_RUN_MESSAGE_CHARS). */
export const MAX_DECISION_ANSWER_CHARS = 3_500;
const MAX_PARAMS = 12;
/** What was tried and what is open, as a card quotes them. */
const MAX_TRIED = 3;
const MAX_TRIED_CHARS = 300;

function isOneOf<T extends string>(list: readonly T[], v: unknown): v is T {
  return typeof v === "string" && (list as readonly string[]).includes(v);
}

export const isDecisionKind = (v: unknown): v is DecisionKind => isOneOf(DECISION_KINDS, v);
export const isDecisionChoiceId = (v: unknown): v is DecisionChoiceId => isOneOf(DECISION_CHOICE_IDS, v);
export const isDecisionEffect = (v: unknown): v is DecisionEffect => isOneOf(DECISION_EFFECTS, v);
export const isDecisionAnswerVia = (v: unknown): v is DecisionAnswerVia => isOneOf(DECISION_ANSWER_VIA, v);
export const isKnownDecisionReason = (v: unknown): v is KnownDecisionReason => isOneOf(DECISION_REASONS, v);
/** A known reason, or any camelCase word another module chose. */
export function isDecisionReason(v: unknown): v is string {
  return typeof v === "string" && REASON_RE.test(v);
}

/** One line of the box's own words: control characters out, whitespace folded, bounded. */
function oneLine(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/** One line of a card's quote; what does not fit ends in an ellipsis, never mid-word as if it were all. */
function quoted(v: unknown): string {
  const line = oneLine(v, MAX_TRIED_CHARS + 1);
  return line.length > MAX_TRIED_CHARS ? `${line.slice(0, MAX_TRIED_CHARS - 1).trimEnd()}…` : line;
}

/** A run's words keep their line breaks; nothing else that is not plain text. */
function plainText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  return v.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim().slice(0, max);
}

function ref(v: unknown): string | null {
  return typeof v === "string" && DECISION_REF_RE.test(v) ? v : null;
}

/** Numbers and ids only — anything else is dropped, never stored. */
export function cleanDecisionParams(raw: unknown): DecisionParams {
  const out: DecisionParams = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_PARAMS) break;
    if (!PARAM_NAME_RE.test(name)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[name] = value;
    else if (typeof value === "string" && PARAM_STRING_RE.test(value)) out[name] = value;
  }
  return out;
}

/**
 * The choices as stored: known ids, each once, labels bounded, at most one
 * recommended — and that one FIRST, whatever order the caller gave.
 */
export function cleanDecisionChoices(raw: unknown): DecisionChoice[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: DecisionChoice[] = [];
  let recommended = false;
  for (const c of raw) {
    if (!c || typeof c !== "object") continue;
    const { id, label } = c as { id?: unknown; label?: unknown; recommended?: unknown };
    if (!isDecisionChoiceId(id) || seen.has(id)) continue;
    const text = oneLine(label, MAX_DECISION_LABEL_CHARS);
    if (!text) continue;
    seen.add(id);
    const rec = (c as { recommended?: unknown }).recommended === true && !recommended;
    if (rec) recommended = true;
    out.push(rec ? { id, label: text, recommended: true } : { id, label: text });
  }
  const first = out.findIndex((c) => c.recommended);
  if (first > 0) out.unshift(...out.splice(first, 1));
  return out;
}

/** A new entry's fields from a caller's input, or null when it is not one. Pure: no id, no clock. */
export function normalizeOpenDecision(input: OpenDecisionInput): Omit<DecisionEntry, "id" | "createdAt"> | null {
  if (!input || typeof input !== "object") return null;
  const key = typeof input.key === "string" && input.key.length <= 200 && DECISION_REF_RE.test(input.key) ? input.key : null;
  if (!key || !isDecisionKind(input.kind) || !isDecisionReason(input.reason)) return null;
  const askedBy: DecisionAskedBy = input.askedBy === "agent" ? "agent" : "box";
  const ask = askedBy === "agent" ? plainText(input.ask, MAX_DECISION_ASK_CHARS) : oneLine(input.ask, MAX_DECISION_ASK_CHARS);
  const unblocks = oneLine(input.unblocks, MAX_DECISION_UNBLOCKS_CHARS);
  const choices = cleanDecisionChoices(input.choices);
  if (!ask || choices.length === 0) return null;
  const freeText = input.freeText === true;
  const tried = Array.isArray(input.tried) ? input.tried.map(quoted).filter(Boolean).slice(-MAX_TRIED) : [];
  const stillOpen = quoted(input.stillOpen);
  return {
    key,
    kind: input.kind,
    reason: input.reason,
    params: cleanDecisionParams(input.params),
    runId: ref(input.runId),
    teamId: ref(input.teamId),
    taskId: ref(input.taskId),
    projectId: ref(input.projectId),
    ask,
    unblocks,
    askedBy,
    choices,
    freeText,
    status: "open",
    closedAt: null,
    closedReason: null,
    answer: null,
    outcome: null,
    effect: isDecisionEffect(input.effect) ? input.effect : "none",
    ...(tried.length ? { tried } : {}),
    ...(stillOpen ? { stillOpen } : {}),
  };
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** A stored entry read defensively: a damaged one is dropped rather than shown half. */
export function parseDecisionEntry(raw: unknown): DecisionEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || !DECISION_ID_RE.test(r.id)) return null;
  const createdAt = num(r.createdAt);
  if (createdAt === null) return null;
  const base = normalizeOpenDecision(r as unknown as OpenDecisionInput);
  if (!base) return null;
  // Stored choices are kept as stored (they were cleaned on the way in).
  const status: DecisionStatus = r.status === "closed" ? "closed" : "open";
  const a = r.answer as Record<string, unknown> | null | undefined;
  const answer: DecisionAnswer | null = a && typeof a === "object" && isDecisionChoiceId(a.choiceId) && num(a.at) !== null
    ? {
      choiceId: a.choiceId,
      text: typeof a.text === "string" ? a.text : null,
      by: a.by === "assistant" || a.by === "user" ? a.by : "owner",
      via: isDecisionAnswerVia(a.via) ? a.via : "app",
      name: typeof a.name === "string" ? a.name : null,
      at: num(a.at)!,
    }
    : null;
  const o = r.outcome as Record<string, unknown> | null | undefined;
  const outcome: DecisionOutcome | null = o && typeof o === "object" && typeof o.ok === "boolean"
    ? { ok: o.ok, detail: typeof o.detail === "string" ? o.detail : null, at: num(o.at) ?? createdAt }
    : null;
  return {
    ...base,
    id: r.id,
    createdAt,
    status,
    closedAt: status === "closed" ? num(r.closedAt) ?? createdAt : null,
    closedReason: status === "closed" ? (r.closedReason === "superseded" ? "superseded" : "answered") : null,
    answer,
    outcome,
    ...(typeof r.tapHash === "string" && /^[0-9a-f]{64}$/.test(r.tapHash) ? { tapHash: r.tapHash } : {}),
  };
}

// ── The other agents' approvals (TASK-3701) ─────────────────────────────────
//
// The Approvals app shows the inbox above together with every action another
// agent waits on: an OpenClaw or Hermes exec, an e-mail to send or a draft to
// approve. Those are NOT inbox entries: each keeps its own store and rules,
// and src/lib/approvals-center.ts lists them as rows through one adapter per
// source and sends an answer back through that source's own decide path.

export const APPROVAL_SOURCES = ["openclaw-exec", "hermes-exec", "email-send", "email-draft"] as const;
export type ApprovalSource = (typeof APPROVAL_SOURCES)[number];

export const APPROVAL_CHOICES = ["approve", "reject"] as const;
export type ApprovalChoice = (typeof APPROVAL_CHOICES)[number];

/** What an OpenClaw request is (the gateway's approval kinds): only an `exec` runs a command. */
export const APPROVAL_REQUEST_KINDS = ["exec", "plugin", "system-agent"] as const;
export type ApprovalRequestKind = (typeof APPROVAL_REQUEST_KINDS)[number];

export const isApprovalSource = (v: unknown): v is ApprovalSource => isOneOf(APPROVAL_SOURCES, v);
export const isApprovalChoice = (v: unknown): v is ApprovalChoice => isOneOf(APPROVAL_CHOICES, v);

/** One action an agent waits on, as its source lists it. */
export interface ApprovalRow {
  source: ApprovalSource;
  /** The source's own id: what its decide path is answered with. */
  id: string;
  /** Who asks — the agent's name or id as the source knows it; "" when it does not. */
  agent: string;
  /**
   * What it wants to do, in one line as the source words it: an exec's
   * command as it would run (shown whole — its own line breaks are kept,
   * never folded), an e-mail's recipient and subject.
   */
  action: string;
  /** More of it — the working folder, a message's body — or null. */
  detail: string | null;
  /** When it was asked, ms since the epoch. */
  createdAt: number;
  /** When the source gives up on it unanswered, or null. */
  expiresAt: number | null;
  /**
   * An OpenClaw row's request kind: a `plugin` or `system-agent` request runs
   * no command and is never shown as one. Absent on the other sources (a
   * Hermes row is always a command).
   */
  kind?: ApprovalRequestKind;
  /** The detail holds facts an approve covers (a payment's amount, a message's recipients): the view draws it unfolded. */
  detailOpen?: true;
  /**
   * False when the owner cannot be shown all of what Approve would allow — a
   * mailbox draft that could not be read just now, a command or text longer
   * than the view shows — so the view offers Reject only. Absent means it may
   * be approved.
   */
  approvable?: false;
}

/**
 * What an answer came to. `already`: it was no longer pending in its source —
 * answered elsewhere (a chat card, Telegram, the terminal) or expired — so
 * nothing ran a second time. A refusal carries the HTTP status and the code
 * the route answers with.
 */
export type ApprovalAnswer =
  | { ok: true; already: boolean }
  | { ok: false; status: number; code: string; error: string };

/** A source id: one token of printable characters. */
export const APPROVAL_ID_RE = /^[^\s\u0000-\u001f\u007f]{1,200}$/;
export const MAX_APPROVAL_AGENT_CHARS = 80;
/**
 * Room for a long command; anything past it is cut with a visible "…", never
 * silently — and a row cut anywhere may only be rejected from the view: an
 * approve must never cover text the owner was not shown.
 */
export const MAX_APPROVAL_ACTION_CHARS = 8_000;
/** Room for the detail of a whole 8,000-character command: the command again, with its facts or reason. */
export const MAX_APPROVAL_DETAIL_CHARS = 16_000;

/**
 * Characters that show as nothing or reorder the text around them: controls
 * (not tab or line feed), bidi overrides and isolates, zero-width spaces, tags.
 * The joiners and direction marks that ordinary text in many scripts needs stay.
 */
const HIDDEN_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u200b\u2028-\u202e\u2060-\u206f\ufeff\u{e0000}-\u{e007f}]/gu;

/** The text as the view shows it: a hidden character is spelled out (`\u{202E}`), as OpenClaw's own approval text does, never dropped. */
function keptPlain(v: string): string {
  return v
    .replace(/\r\n?/g, "\n")
    .replace(HIDDEN_CHARS_RE, (c) => `\\u{${c.codePointAt(0)!.toString(16).toUpperCase()}}`)
    .trim();
}

/** Whether the view shows this text whole (`parseApprovalRow` cuts nothing of it). */
export function shownWhole(text: string, max: number): boolean {
  return keptPlain(text).length <= max;
}

/** Text that keeps its line breaks and tabs: nothing else that is not plain text, bounded with a visible cut. */
export function keptText(v: unknown, max: number): string {
  if (typeof v !== "string") return "";
  const text = keptPlain(v);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A row as an adapter or the route hands it over, read defensively: a damaged one is dropped rather than shown half. */
export function parseApprovalRow(raw: unknown): ApprovalRow | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (!isApprovalSource(r.source)) return null;
  if (typeof r.id !== "string" || !APPROVAL_ID_RE.test(r.id)) return null;
  const createdAt = num(r.createdAt);
  if (createdAt === null) return null;
  const action = keptText(r.action, MAX_APPROVAL_ACTION_CHARS);
  if (!action) return null;
  const detail = keptText(r.detail, MAX_APPROVAL_DETAIL_CHARS);
  const cut = !shownWhole(r.action as string, MAX_APPROVAL_ACTION_CHARS)
    || (typeof r.detail === "string" && !shownWhole(r.detail, MAX_APPROVAL_DETAIL_CHARS));
  return {
    source: r.source,
    id: r.id,
    agent: oneLine(r.agent, MAX_APPROVAL_AGENT_CHARS),
    action,
    detail: detail || null,
    createdAt,
    expiresAt: num(r.expiresAt),
    ...(isOneOf(APPROVAL_REQUEST_KINDS, r.kind) ? { kind: r.kind } : {}),
    ...(r.detailOpen === true ? { detailOpen: true as const } : {}),
    ...(r.approvable === false || cut ? { approvable: false as const } : {}),
  };
}

// ── The single run's entries ────────────────────────────────────────────────
//
// Built here rather than inline in the run engine so the words are in one
// pure place, pinned by the unit tests, and the engine's hooks stay one line.

/** The review loop's entry for a run: one open at a time. */
export function reviewDecisionKey(runId: string): string {
  return `review:${runId}`;
}

export function deliverableDecisionKey(runId: string): string {
  return `deliverable:${runId}`;
}

/** One entry per distinct question of a run: the same words asked again are the same entry. */
export function runQuestionDecisionKey(runId: string, text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `question:${runId}:${(h >>> 0).toString(36)}`;
}

/** A branch name the box may say, or null — what GitHub hands back is not the box's to repeat otherwise. */
function sayableBranch(base: string | null | undefined): string | null {
  return typeof base === "string" && PARAM_STRING_RE.test(base) ? base : null;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export interface ReviewDecisionFacts {
  runId: string;
  projectId: string | null;
  prNumber: number;
  base: string | null;
  round: number;
  maxRounds: number;
  reason: ReviewDecisionReason;
  /** For reviewHeld: whether the base is protected (else a hold label holds it). */
  protectedBase?: boolean;
}

/**
 * The entry a single run's review loop leaves when it ends without a merge.
 * `mergeNow` is never offered over a protected base: the box does not merge
 * there, on an answer or otherwise.
 */
export function reviewDecision(f: ReviewDecisionFacts): OpenDecisionInput {
  const pr = `pull request #${f.prNumber}`;
  const base = sayableBranch(f.base);
  const params: DecisionParams = { prNumber: f.prNumber, round: f.round, maxRounds: f.maxRounds };
  if (base) params.base = base;
  const common = {
    key: reviewDecisionKey(f.runId),
    reason: f.reason,
    params,
    runId: f.runId,
    projectId: f.projectId,
    askedBy: "box" as const,
    effect: "reviewLoop" as const,
  };
  const leave = (label: string, recommended = false): DecisionChoice => (recommended ? { id: "leave", label, recommended } : { id: "leave", label });
  switch (f.reason) {
    case "reviewClean":
      return {
        ...common,
        kind: "merge",
        ask: `The ${pr} of run ${f.runId} is green and nothing on it is unresolved. Merge it now?`,
        unblocks: `Merging lands the run's work on ${base ?? "its base branch"}.`,
        choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, leave("Leave it open")],
      };
    case "reviewRoundsOut":
      return {
        ...common,
        kind: "capped",
        ask: `${plural(f.round, "review round", "review rounds")} did not clear the ${pr} of run ${f.runId}. Give it one more round?`,
        unblocks: "One more round hands what is still wrong back to the run to fix, then watches the pull request again.",
        choices: [{ id: "anotherRound", label: "One more round", recommended: true }, leave("Leave it to me")],
      };
    case "reviewUnvouched":
      return {
        ...common,
        kind: "approval",
        ask: `Nothing is outstanding on the ${pr} of run ${f.runId}, but its automatic review pass did not finish cleanly, so it was not merged. Merge it anyway?`,
        unblocks: "Merging it anyway is your call; left alone, the pull request stays open.",
        choices: f.protectedBase
          ? [leave("Leave it open", true)]
          : [leave("Leave it open", true), { id: "mergeNow", label: "Merge it anyway" }],
      };
    case "reviewHeld":
      params.heldBy = f.protectedBase ? "base" : "label";
      return {
        ...common,
        kind: "merge",
        ask: f.protectedBase
          ? `The ${pr} of run ${f.runId} is ready, but it targets ${base ?? "a protected branch"} and ClawBox never merges into that branch. Merge it yourself on GitHub.`
          : `The ${pr} of run ${f.runId} is ready, but it carries a hold label, so ClawBox leaves the merge to you. Merge it yourself on GitHub.`,
        unblocks: "Nothing on this box waits on it; the merge is yours to make.",
        choices: [leave("I will merge it myself", true)],
      };
    case "reviewStalled":
    default:
      return {
        ...common,
        reason: "reviewStalled",
        kind: "merge",
        ask: `The review loop of the ${pr} of run ${f.runId} stopped before a merge and needs you to look at it. Check it again?`,
        unblocks: "Checking again watches the pull request's checks and review afresh, as the loop did.",
        choices: [{ id: "checkAgain", label: "Check again", recommended: true }, leave("Leave it to me")],
      };
  }
}

/** A run that worked, said it was done, and did not leave its deliverable behind (giveUp). */
export function deliverableDecision(f: { runId: string; projectId: string | null; attempts: number }): OpenDecisionInput {
  return {
    key: deliverableDecisionKey(f.runId),
    kind: "capped",
    reason: "deliverableMissing",
    params: { attempts: f.attempts },
    runId: f.runId,
    projectId: f.projectId,
    askedBy: "box",
    effect: "resumeRun",
    ask: `Run ${f.runId} stopped after ${plural(f.attempts, "attempt", "attempts")} without leaving its deliverable. Try again?`,
    unblocks: "Trying again resumes the run in the same session, with everything it did still on disk.",
    choices: [{ id: "tryAgain", label: "Try again", recommended: true }, { id: "leave", label: "Leave it" }],
  };
}

/**
 * A run whose project finish steps still fail after its go at them
 * (settleFinishSteps' needs_owner verdict). A given-up run waits on one thing,
 * so it shares the deliverable's key. Counts only: a step's name, command or
 * output is never in the words.
 */
export function finishStepsFailedDecision(f: { runId: string; projectId: string | null; steps: number }): OpenDecisionInput {
  return {
    key: deliverableDecisionKey(f.runId),
    kind: "capped",
    reason: "finishStepsFailed",
    params: { steps: f.steps },
    runId: f.runId,
    projectId: f.projectId,
    askedBy: "box",
    effect: "resumeRun",
    ask: `Run ${f.runId} finished its work, but ${plural(f.steps, "finish step", "finish steps")} still ${f.steps === 1 ? "fails" : "fail"} after it had its go at them. Try again?`,
    unblocks: "Trying again resumes the run in the same session, and the finish steps judge its work again when it finishes.",
    choices: [{ id: "tryAgain", label: "Try again", recommended: true }, { id: "leave", label: "Leave it to me" }],
  };
}

/**
 * A run with no review loop that the fix-round cap stopped (TASK-3448's
 * `recordFixRound`): one entry per change, under the review key — a run's
 * change waits on one thing at a time. Counts and ids only: the open point
 * can be a checker's words and is never put in `ask`.
 */
export function fixRoundsOutDecision(f: { runId: string; projectId: string | null; rounds: number; max: number }): OpenDecisionInput {
  return {
    key: reviewDecisionKey(f.runId),
    kind: "capped",
    reason: "fixRoundsOut",
    params: { round: f.rounds, maxRounds: f.max },
    runId: f.runId,
    projectId: f.projectId,
    askedBy: "box",
    effect: "resumeRun",
    ask: `Run ${f.runId} stopped at the fix-round cap: ${plural(f.rounds, "fix round", "fix rounds")} of ${f.max} did not clear it. Give it one more round?`,
    unblocks: "One more round resumes the run in the same session with what is still open, and checks its work again when it finishes.",
    choices: [{ id: "anotherRound", label: "One more round", recommended: true }, { id: "leave", label: "Leave it to me" }],
  };
}

/** What a capped change's card says of the assistant's help (withHelp). */
export interface CappedHelpFacts {
  /** The help rounds that did not clear it, since the owner was last told. */
  rounds: readonly { guidance: string }[];
  stillOpen: string;
  /** The assistant handed it over: only the owner can decide. */
  handedOver?: boolean;
  /** The run said itself that there is nothing to fix, or that a check cannot be met. */
  nothingToFix?: boolean;
}

/**
 * A capped change's card with the assistant's help on it (TASK-4088): how
 * often it helped, what it said and what is open. An alert, not a hold: the
 * assistant is still asked. Where the run said itself that another round
 * cannot help, that is not what the card recommends: the assistant is.
 */
export function withHelp(input: OpenDecisionInput, f: CappedHelpFacts): OpenDecisionInput {
  const subject = input.teamId ? `coding team ${input.teamId}` : `run ${input.runId}`;
  const help = f.rounds.length;
  const told: { params: DecisionParams; ask: string } | null = f.handedOver
    ? { params: { handed: 1 }, ask: `Your assistant asks you to decide about ${subject}: its checks still fail, and only you can say what to do.` }
    : help >= HELP_ROUNDS_BEFORE_OWNER
      ? { params: { help }, ask: `Your assistant helped ${subject} ${plural(help, "time", "times")} and it is still not cleared. It keeps trying; this is only so you know.` }
      : null;
  return {
    ...input,
    ...(told ? { ask: told.ask } : {}),
    params: { ...input.params, ...told?.params, ...(f.nothingToFix ? { nothingToFix: 1 } : {}) },
    ...(f.nothingToFix
      ? {
        unblocks: "The run itself says there is nothing to fix or that a check cannot be met, so another try would not help.",
        choices: [{ id: "assistant" as const, label: "Leave it to the assistant", recommended: true }, ...input.choices.map(({ id, label }) => ({ id, label }))],
      }
      : {}),
    tried: f.rounds.map((r) => r.guidance),
    stillOpen: redactCredentialShapes(f.stillOpen),
  };
}

/** The catalogue keys (under `codingAgent.decisions.`) of an entry's two sentences, by what withHelp put on it. */
export function decisionWordKeys(e: Pick<DecisionEntry, "reason" | "params">): { ask: string; unblocks: string } {
  return {
    ask: `reason.${e.params.handed ? "assistantHandedOver" : e.params.help ? "assistantHelped" : e.reason}`,
    unblocks: `unblocks.${e.params.nothingToFix ? "nothingToFix" : e.reason}`,
  };
}

/** A question or blocker a single run sent the assistant (coding-run-report.ts). `text` is the run's own. */
export function runQuestionDecision(f: { runId: string; projectId: string | null; text: string }): OpenDecisionInput {
  return {
    key: runQuestionDecisionKey(f.runId, f.text),
    kind: "question",
    reason: "runQuestion",
    params: {},
    runId: f.runId,
    projectId: f.projectId,
    askedBy: "agent",
    effect: "tellRun",
    freeText: true,
    ask: f.text,
    unblocks: `Your answer goes to run ${f.runId} as its next message.`,
    choices: [{ id: "reply", label: "Reply", recommended: true }, { id: "leave", label: "Leave it" }],
  };
}

// ── A coding team's entries ─────────────────────────────────────────────────
//
// Opened when a team settles (coding-team.ts), one per waiting point, and
// answered there too (effect "team"). A team waits on one thing at a time: its
// pull request, its rejected tasks, or work that did not land.

/** What an entry is about: its team, also where it carries one of the team's runs (their work is the team's, and they have no title of their own), else its run. */
export function decisionAbout(entry: Pick<DecisionEntry, "runId" | "teamId">): { kind: "run" | "team"; id: string } | null {
  return entry.teamId ? { kind: "team", id: entry.teamId } : entry.runId ? { kind: "run", id: entry.runId } : null;
}

export type TeamDecisionWait = "pr" | "tasks" | "unlanded" | "fixcap";

export function teamDecisionKey(teamId: string, wait: TeamDecisionWait): string {
  return `team:${teamId}:${wait}`;
}

export interface TeamPrDecisionFacts {
  teamId: string;
  projectId: string | null;
  prNumber: number;
  base: string | null;
  reason: "teamPrGreen" | "teamPrLeftOpen" | "teamCiRoundsOut";
  /** teamCiRoundsOut: the rounds it had, and the most it could. */
  round?: number;
  maxRounds?: number;
  /** teamPrGreen: the base is one the box never merges into — no merge offered. */
  protectedBase?: boolean;
}

/** The team's pull request, waiting on the owner: green, left open, or still red after its rounds. */
export function teamPrDecision(f: TeamPrDecisionFacts): OpenDecisionInput {
  const pr = `pull request #${f.prNumber} of coding team ${f.teamId}`;
  const base = sayableBranch(f.base);
  const params: DecisionParams = { prNumber: f.prNumber };
  if (base) params.base = base;
  const common = { key: teamDecisionKey(f.teamId, "pr"), reason: f.reason, params, teamId: f.teamId, projectId: f.projectId, askedBy: "box" as const, effect: "team" as const };
  if (f.reason === "teamPrLeftOpen") {
    return {
      ...common,
      kind: "merge",
      ask: `The ${pr} was left open without a merge. Check it again?`,
      unblocks: "Checking again brings the team back to watch the pull request's checks afresh; failing checks go back to the tasks they point at.",
      choices: [{ id: "checkAgain", label: "Check again", recommended: true }, { id: "leave", label: "Leave it to me" }],
    };
  }
  if (f.reason === "teamCiRoundsOut") {
    const round = f.round ?? 0;
    params.round = round;
    params.maxRounds = f.maxRounds ?? round;
    return {
      ...common,
      kind: "capped",
      ask: `The checks on the ${pr} are still red after ${plural(round, "round", "rounds")} of fixes. Give it one more round?`,
      unblocks: "One more round offers the tasks the failure points at once more, then watches the pull request again.",
      choices: [{ id: "anotherRound", label: "One more round", recommended: true }, { id: "leave", label: "Leave it to me" }],
    };
  }
  if (f.protectedBase) {
    params.heldBy = "base";
    return {
      ...common,
      kind: "merge",
      ask: `Every check on the ${pr} passed, but it targets ${base ?? "a protected branch"} and ClawBox never merges into that branch. Merge it yourself on GitHub.`,
      unblocks: "Nothing on this box waits on it; the merge is yours to make.",
      choices: [{ id: "leave", label: "I will merge it myself", recommended: true }],
    };
  }
  return {
    ...common,
    kind: "merge",
    ask: `Every check on the ${pr} passed. Merge it now?`,
    unblocks: `Merging lands the team's work on ${base ?? "its base branch"}.`,
    choices: [{ id: "mergeNow", label: "Merge now", recommended: true }, { id: "leave", label: "Leave it open" }],
  };
}

/** The tasks a team ended with rejected after their two tries. `taskIds` in board order. */
export function teamTasksDecision(f: { teamId: string; projectId: string | null; taskIds: readonly string[] }): OpenDecisionInput {
  const ids = f.taskIds.filter((id) => PARAM_STRING_RE.test(id));
  const which = ids.length === 1 ? `task ${ids[0]}` : `tasks ${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
  return {
    key: teamDecisionKey(f.teamId, "tasks"),
    kind: "capped",
    reason: "teamTaskRejected",
    // Joined with "/": a parameter holds no comma or space.
    params: { taskIds: ids.join("/"), count: ids.length },
    teamId: f.teamId,
    taskId: ids.length === 1 ? ids[0] : null,
    projectId: f.projectId,
    askedBy: "box",
    effect: "team",
    ask: `Coding team ${f.teamId} ended with ${which} rejected after ${ids.length === 1 ? "its" : "their"} two tries. Try again?`,
    unblocks: `Trying again offers ${ids.length === 1 ? "it" : "them"} to a worker once more and brings the team back to work on the rest of its plan.`,
    choices: [{ id: "tryAgain", label: "Try again", recommended: true }, { id: "leave", label: "Leave it" }],
  };
}

/**
 * A team the fix-round cap stopped on one task (`board.fixCap`, TASK-3448).
 * Counts and ids only: the open point is a reviewer's or a check's words.
 */
export function teamFixRoundsOutDecision(f: { teamId: string; projectId: string | null; taskId: string | null; rounds: number; max: number }): OpenDecisionInput {
  const task = typeof f.taskId === "string" && PARAM_STRING_RE.test(f.taskId) ? f.taskId : null;
  const params: DecisionParams = { round: f.rounds, maxRounds: f.max };
  if (task) params.taskId = task;
  return {
    key: teamDecisionKey(f.teamId, "fixcap"),
    kind: "capped",
    reason: "teamFixRoundsOut",
    params,
    teamId: f.teamId,
    taskId: task,
    projectId: f.projectId,
    askedBy: "box",
    effect: "team",
    ask: `Coding team ${f.teamId} stopped at the fix-round cap: ${task ? `task ${task}` : "a task"} used ${plural(f.rounds, "fix round", "fix rounds")} of ${f.max} and still was not accepted. Give it one more round?`,
    unblocks: `One more round offers ${task ? `task ${task}` : "that task"} once more and brings the team back to work; every other task keeps its cap.`,
    choices: [{ id: "anotherRound", label: "One more round", recommended: true }, { id: "leave", label: "Leave it to me" }],
  };
}

/** A team's finished work that did not land in the project: on a branch, the owner's to merge. */
export function teamUnlandedDecision(f: { teamId: string; projectId: string | null; runId: string | null; branch: string }): OpenDecisionInput {
  const branch = sayableBranch(f.branch);
  return {
    key: teamDecisionKey(f.teamId, "unlanded"),
    kind: "merge",
    reason: "teamUnlanded",
    params: branch ? { branch } : {},
    teamId: f.teamId,
    runId: f.runId,
    projectId: f.projectId,
    askedBy: "box",
    effect: "team",
    ask: `The work of coding team ${f.teamId} finished, but it did not land in the project folder: it is on ${branch ? `branch ${branch}` : "a branch of its own"}. Whether to merge it is your call.`,
    unblocks: "Nothing on this box waits on it; merge the branch yourself, or leave it.",
    choices: [{ id: "leave", label: "I will look at it myself", recommended: true }],
  };
}

/** A run of a team asked the box's assistant something (team_message to the owner's agent). `text` is the run's own. */
export function teamQuestionDecision(f: { teamId: string; projectId: string | null; runId: string; taskId: string | null; text: string }): OpenDecisionInput {
  return {
    key: runQuestionDecisionKey(f.runId, f.text),
    kind: "question",
    reason: "teamQuestion",
    params: {},
    teamId: f.teamId,
    runId: f.runId,
    taskId: f.taskId,
    projectId: f.projectId,
    askedBy: "agent",
    effect: "team",
    freeText: true,
    ask: f.text,
    unblocks: `Your answer goes to run ${f.runId} of coding team ${f.teamId} as its next message.`,
    choices: [{ id: "reply", label: "Reply", recommended: true }, { id: "leave", label: "Leave it" }],
  };
}
