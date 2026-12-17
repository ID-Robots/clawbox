/**
 * The auto-PR flow's pure half: its types, its counters and its merge decision.
 *
 * Split from ./coding-pr because that module spawns `git` and `gh`, and the run
 * list in the desktop and the chat card both need `isPrPending` to know whether
 * to keep polling. Importing the subprocess module from a client component
 * pulls `child_process` into the browser bundle, which does not resolve — the
 * build fails outright. Same reason ./coding-agent-status.ts exists.
 */

// The merge guards the review loop and this module share. One direction only:
// ./coding-review-state imports nothing from here.
import { carriesHoldLabel, isProtectedMergeBase } from "./coding-review-state";

/** How often the checks are re-read. */
export const POLL_INTERVAL_MS = 15_000;

/**
 * How long a PR may sit with NO checks registered before we stop waiting.
 *
 * GitHub takes seconds to attach check runs to a fresh PR, so the first poll
 * after `gh pr create` routinely sees an empty rollup. Reading that as "this
 * repo has no CI, so everything passed" is the single most dangerous mistake
 * available here — it merges unreviewed code the instant the PR opens. The
 * grace period is what separates "not yet" from "never".
 */
export const NO_CHECKS_GRACE_MS = 120_000;

/** The ceiling on one PR's whole wait, after which it is the owner's problem. */
export const MAX_WAIT_MS = 30 * 60_000;

/** Check conclusions that count as passing. NEUTRAL and SKIPPED are a check
 *  that ran and declined to fail — not a check that is still running. */
const PASSING = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
/** Conclusions that are a definite no. */
const FAILING = new Set(["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

export type PrPhase =
  /** Branch pushed, PR being opened. */
  | "opening"
  /** PR open, waiting on checks. */
  | "waiting"
  /**
   * PR open, and the REVIEW LOOP owns it (src/lib/coding-review-state.ts):
   * checks, review threads and mergeability are read every few minutes and
   * handed back to the harness as follow-up turns. A separate phase from
   * "waiting" because the two are different watchers with different endings —
   * and because a box with the loop switched off (`coding_agent_review_rounds`
   * at 0) keeps "waiting" exactly as it was.
   */
  | "review"
  /** Merged by us. */
  | "merged"
  /** Open, and we will not merge it — the owner decides. `detail` says why. */
  | "blocked"
  /** The flow itself broke (no remote, gh missing, push refused). */
  | "failed";

/** Every phase a stored record may carry — the allow-list the reader of
 *  coding-agent-runs.json validates against, kept beside the type so the two
 *  cannot drift apart (the same reason RUN_STATUSES lives with its type). */
export const PR_PHASES: readonly PrPhase[] = ["opening", "waiting", "review", "merged", "blocked", "failed"];

export function isPrPhase(value: unknown): value is PrPhase {
  return typeof value === "string" && (PR_PHASES as readonly string[]).includes(value);
}

/**
 * HOW the box came by this pull request.
 *
 * `opened` — the auto-PR path opened it with `gh pr create`. `adopted` — the
 * RUN opened it itself, because its task said to, and the settle found it on
 * the run's own branch with `gh pr list --head`.
 *
 * Worth a field of its own, because the difference is the whole of a defect
 * this box shipped: the review loop engaged only for a pull request the box
 * had opened, so a run told to open its own left `pr: null` on the record and
 * was never watched at all. A record that says `adopted` is the evidence that
 * the loop now watches a pull request whoever opened it.
 */
export type PrFoundBy = "opened" | "adopted";

/** The allow-list a stored record is validated against, beside its type for
 *  the reason PR_PHASES is. */
export const PR_FOUND_BY: readonly PrFoundBy[] = ["opened", "adopted"];

export function isPrFoundBy(value: unknown): value is PrFoundBy {
  return typeof value === "string" && (PR_FOUND_BY as readonly string[]).includes(value);
}

export interface PrChecks {
  total: number;
  passed: number;
  failed: number;
  pending: number;
}

export interface PrState {
  phase: PrPhase;
  number: number | null;
  url: string | null;
  branch: string | null;
  base: string | null;
  checks: PrChecks;
  /** Why it is blocked or failed, in words meant for the owner. */
  detail: string | null;
  /** When the wait began, so the app can show a clock and the grace period can
   *  be measured against something the record itself carries. */
  startedAt: number;
  /** When it reached a settled phase. */
  endedAt: number | null;
  /**
   * The automatic review pass's verdict, recorded when the pull request is
   * opened: false when a review was due and did not complete. True when no
   * review was due, so the checks alone decide.
   *
   * ON THE RECORD, not in the watcher's closure: the watcher is rebuilt from
   * this file after a restart, and a verdict that lived only in memory came
   * back as "passed" — a suite going green after a reboot merged work the
   * review had rejected.
   */
  reviewOk: boolean;
  /**
   * How the box came by this pull request — see PrFoundBy.
   *
   * Null on a record written before the field, and on one that has no pull
   * request yet: "we do not know" rather than "we opened it", because the
   * whole point of the field is to tell the two apart.
   */
  foundBy: PrFoundBy | null;
  /**
   * When the box marked this pull request ready for review, or null. The box
   * opens its pull requests as drafts (see openPullRequest) and readies them
   * once the checks pass, which is when CodeRabbit gives its one review. On the
   * record for the reason `reviewOk` is: a watcher rebuilt after a restart
   * must not ready a pull request somebody turned back into a draft. Optional
   * because records written before the field lack it.
   */
  readyAt?: number | null;
  /**
   * When the box turned GitHub's auto-merge ON for this pull request, or null
   * when it has not (or has turned it off again) — see decideAutoMerge.
   *
   * On the record because "who turned it on" decides what the box may take
   * back: an owner who switches merging off has withdrawn the box's consent,
   * not the run's, and a watcher rebuilt after a restart has to know which of
   * the two it is looking at. Optional because records written before the
   * field lack it.
   */
  autoMergeAt?: number | null;
  /** When GitHub last refused to turn it on for the box, so the next attempt
   *  waits AUTO_MERGE_RETRY_MS instead of repeating the refusal every poll. */
  autoMergeFailedAt?: number | null;
}

export function emptyChecks(): PrChecks {
  return { total: 0, passed: 0, failed: 0, pending: 0 };
}

/** True while this PR is still something the box is watching. */
export function isPrPending(pr: PrState | null | undefined): boolean {
  return pr != null && (pr.phase === "opening" || pr.phase === "waiting" || pr.phase === "review");
}

interface RollupNode { state?: string | null; conclusion?: string | null; status?: string | null }

/**
 * Fold gh's statusCheckRollup into counts.
 *
 * Two shapes in one field, which is why this is a function and not an inline
 * `.filter()`: a CheckRun carries `status` (QUEUED/IN_PROGRESS/COMPLETED) plus
 * `conclusion`, while a StatusContext carries only `state`. And the whole field
 * is `null` — not an empty array — when a PR has no checks at all.
 * Exported for its test.
 */
export function foldChecks(rollup: unknown): PrChecks {
  const nodes: RollupNode[] = Array.isArray(rollup) ? (rollup as RollupNode[]) : [];
  const checks = emptyChecks();
  for (const node of nodes) {
    checks.total += 1;
    // A CheckRun that has not COMPLETED is pending whatever `conclusion` says.
    if (node.status && node.status !== "COMPLETED") { checks.pending += 1; continue; }
    const verdict = (node.conclusion || node.state || "").toUpperCase();
    if (PASSING.has(verdict)) checks.passed += 1;
    else if (FAILING.has(verdict)) checks.failed += 1;
    else checks.pending += 1;
  }
  return checks;
}

export interface PrSnapshot {
  state: string;
  mergeable: string;
  checks: PrChecks;
  /** True when the rollup field was absent — no checks are attached AT ALL,
   *  which is different from a check that is pending. */
  noChecks: boolean;
  /** True while the pull request is a draft. Optional so a snapshot from
   *  before the field reads as a ready one, as it always did. */
  isDraft?: boolean;
  /** The pull request's label names. Optional so a snapshot from before the
   *  field reads as it always did: unlabelled. */
  labels?: string[];
  /** The branch it targets NOW; absent when GitHub did not say. */
  base?: string;
}

/**
 * The merge decision, as a pure function of what was observed.
 *
 * The guardrails the owner asked for, each here for a measured reason:
 *  - `total >= 1`: an empty rollup is NOT a pass. A repo with no workflows, or
 *    with Actions disabled, satisfies "every check is green" vacuously, and
 *    that would merge everything on sight.
 *  - grace period: an empty rollup in the first two minutes is "not yet",
 *    because GitHub attaches check runs a few seconds after the PR opens.
 *  - `reviewOk`: when the automatic review pass is on, its verdict gates the
 *    merge as well — the check suite and the reviewer are different questions.
 *  - a draft is readied, never merged: once nothing is pending, `ready` has the
 *    watcher run `gh pr ready`. That starts CodeRabbit's one review, whose
 *    status then counts like any other check before the merge. A draft the
 *    box already readied once was put back by somebody, and is left to them.
 *  - a hold label (isHoldLabel) is never merged over, whatever the checks say.
 *
 * Exported for its test, which is where the vacuous-green case is pinned.
 */
export function decideMerge(input: {
  snapshot: PrSnapshot;
  waitedMs: number;
  reviewOk: boolean;
  /** How long ago the box marked this pull request ready (`PrState.readyAt`),
   *  or null when it never did. */
  sinceReadyMs?: number | null;
}): { action: "merge" } | { action: "wait" } | { action: "ready" } | { action: "block"; detail: string } {
  const { snapshot, waitedMs, reviewOk } = input;
  const sinceReadyMs = typeof input.sinceReadyMs === "number" ? input.sinceReadyMs : null;

  if (snapshot.state === "MERGED") return { action: "block", detail: "Already merged." };
  if (snapshot.state === "CLOSED") return { action: "block", detail: "The pull request was closed." };

  if (snapshot.checks.failed > 0) {
    return { action: "block", detail: `${snapshot.checks.failed} of ${snapshot.checks.total} checks failed. The branch is pushed and the pull request is open for you to look at.` };
  }
  // A review that did not pass is a definite no, so it is answered before any
  // waiting: polling a suite for half an hour to then refuse on the review
  // would have been thirty minutes of `gh` calls for an answer already known.
  if (!reviewOk) {
    return { action: "block", detail: "The automatic review pass did not finish cleanly, so this was not merged." };
  }
  // The owner's per-pull-request "not this one" — see isHoldLabel. A definite
  // no like the review's, so it is answered before any waiting too.
  if (carriesHoldLabel(snapshot.labels)) {
    return { action: "block", detail: "The pull request carries a hold label, so ClawBox leaves the merge to you." };
  }
  if (snapshot.noChecks || snapshot.checks.total === 0) {
    if (waitedMs < NO_CHECKS_GRACE_MS) return { action: "wait" };
    // Nothing will ever go green, so nothing is left to wait for before the
    // review. The owner is handed a pull request that is ready, not a draft.
    if (snapshot.isDraft && sinceReadyMs === null) return { action: "ready" };
    return {
      action: "block",
      detail: "No checks ran on this pull request, so there is nothing to go green. It is open and waiting for you — add a workflow under .github/workflows to have runs merge themselves.",
    };
  }
  // The ceiling comes BEFORE the pending branch: a check that never completes
  // (a stuck runner, a conclusion gh spells in a way foldChecks does not know)
  // answers "pending" on every poll, and tested the other way round it was
  // waited on forever.
  if (waitedMs >= MAX_WAIT_MS) {
    return { action: "block", detail: "Gave up waiting for GitHub Actions. The pull request is open." };
  }
  if (snapshot.checks.pending > 0) return { action: "wait" };
  if (snapshot.mergeable === "CONFLICTING") {
    return { action: "block", detail: "The pull request conflicts with its base branch." };
  }
  // A pull request readied moments ago still carries its draft's statuses: the
  // reviewer's "skipped: draft" reads as a pass until the review starts. The
  // grace covers that gap, and GitHub's own lag in reporting the draft flag.
  if (sinceReadyMs !== null && sinceReadyMs < NO_CHECKS_GRACE_MS) return { action: "wait" };
  if (snapshot.isDraft) {
    if (sinceReadyMs !== null) {
      return { action: "block", detail: "The pull request was turned back into a draft after ClawBox marked it ready, so it is left for you." };
    }
    return { action: "ready" };
  }
  if (snapshot.mergeable !== "MERGEABLE") return { action: "wait" };
  return { action: "merge" };
}

/**
 * How long after GitHub refused to turn auto-merge on the box asks again.
 *
 * A refusal is usually for good (the repository has auto-merge switched off)
 * and sometimes for a minute (a network fault), and neither is worth a failing
 * `gh` call on every poll. The box's own merge does not wait on it: a watcher
 * that sees the pull request green merges it itself, as it always did.
 */
export const AUTO_MERGE_RETRY_MS = 15 * 60_000;

/**
 * What GitHub says about a pull request's merge, for the auto-merge decision.
 *
 * Read over REST (`gh api repos/{owner}/{repo}/pulls/<n>`, see readAutoMergeFacts)
 * rather than `gh pr view --json`: the 2.4.0 gh on the box predates the
 * `autoMergeRequest` field, and one unknown field fails the whole read.
 */
export interface AutoMergeFacts {
  /** OPEN, CLOSED or MERGED. */
  state: string;
  draft: boolean;
  /** The branch it targets now. */
  base: string | null;
  labels: string[];
  /** REST's `mergeable_state`, upper-cased: BLOCKED, BEHIND, CLEAN, UNSTABLE,
   *  DIRTY, DRAFT, HAS_HOOKS or UNKNOWN. */
  mergeState: string;
  /** GitHub's auto-merge is on for it, whoever turned it on. */
  enabled: boolean;
  /** The head commit, absent when GitHub did not say: what a merge on the owner's answer is bound to. */
  headSha?: string;
}

export type AutoMergeStance =
  | { action: "enable" }
  | { action: "disable"; reason: string }
  | { action: "none" };

/**
 * `mergeable_state`s where GitHub itself is holding the merge back for a
 * requirement still to come — a required check or review. The ONLY states in
 * which auto-merge is turned on, and not an optimisation: a newer gh answers
 * `gh pr merge --auto` on a CLEAN or UNSTABLE pull request by merging it on the
 * spot, and on a branch with no protection that is every pull request, pending
 * checks and all. There the box's own watcher decides, as it always did.
 */
const GATED_MERGE_STATES = new Set(["BLOCKED", "BEHIND"]);

/**
 * Should GitHub's auto-merge be on for this pull request, as a pure function of
 * what was observed?
 *
 * Auto-merge is how a green pull request merges the moment its last required
 * check passes, instead of whenever a watcher next polls — or, once a watcher
 * has given up at its ceiling, the next morning. It hands the merge to GitHub,
 * so it is only ever on while the box would merge the pull request itself:
 *  - a hold label or a protected base (isProtectedMergeBase) turns it OFF
 *    whoever turned it on — those two are the owner's standing "never";
 *  - `refusal` (the box has no consent: the owner's switch is off, or the
 *    review pass failed) takes back only what the BOX turned on (`armedAt`).
 *    A run whose own task had it turned on is the task's call, not the box's;
 *  - a draft, or `outstanding` findings, turn it off whoever turned it on,
 *    because the box with consent is the one steward of this merge, and it
 *    comes back on once they clear;
 *  - `early` (the checks of a fresh head are still arriving) or `mayTry` false
 *    (a refusal a moment ago) only hold back turning it ON.
 * Exported for its test.
 */
export function decideAutoMerge(input: {
  facts: AutoMergeFacts;
  /** Why the box may not merge this pull request, or null when it may. */
  refusal: string | null;
  /** Something the box will not merge over (autoMergeOutstanding), or null. */
  outstanding: string | null;
  early: boolean;
  mayTry: boolean;
  /** `PrState.autoMergeAt`. */
  armedAt: number | null;
}): AutoMergeStance {
  const { facts, refusal, outstanding, early, mayTry, armedAt } = input;
  const none = { action: "none" } as const;
  const off = (reason: string): AutoMergeStance => (facts.enabled ? { action: "disable", reason } : none);

  if (facts.state !== "OPEN") return none;
  if (carriesHoldLabel(facts.labels)) return off("the pull request carries a hold label");
  // Normalised the way isProtectedMergeBase matched it, so what is said is one
  // of this code's own constants rather than GitHub's spelling of it.
  if (isProtectedMergeBase(facts.base)) return off(`it targets ${facts.base?.trim().toLowerCase()}, which ClawBox never merges into`);
  if (refusal !== null) return armedAt !== null ? off(refusal) : none;
  if (facts.draft) return off("the pull request is a draft");
  if (outstanding !== null) return off(`${outstanding}; it goes back on once that is cleared`);
  if (facts.enabled || early || !mayTry) return none;
  return GATED_MERGE_STATES.has(facts.mergeState) ? { action: "enable" } : none;
}


/** The branch a run's work goes on. One per run, so two runs never collide. */
export function runBranchName(runId: string): string {
  return `clawbox/${runId}`;
}
