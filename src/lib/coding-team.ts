/**
 * A coding TEAM: the multi-agent shape of the coding agent (owner's brief,
 * 2026-09-04), v0.
 *
 *   Planner  → posts tasks to the Blackboard (coding-team-board.ts)
 *   Workers  → take tasks, execute, post results
 *   Reviewer → checks each result (v0: a rule; v1: the review pass)
 *   Bus      → the one way any of them changes the board (coding-team-bus.ts)
 *
 * Every agent here IS a coding run (src/lib/coding-agent.ts) — the sandbox
 * the device already has: capability drop, Bash allow/deny lists, file deny
 * rules, folder containment, step ceiling. The planner is a run
 * that may only read; a worker is an ordinary run whose task is one board
 * task with the team's context around it. The orchestrator is this module,
 * in the web server: it starts runs one at a time (the runner's own rule on
 * a Jetson), listens for them to settle, and speaks on the bus in the role
 * the message belongs to — as the planner when posting the plan it parsed,
 * as the worker when relaying that worker's outcome, as the reviewer when
 * ruling, as the system when assigning and when a guardrail spoke.
 *
 * Guardrails (v0): the board refuses any message its sender's role may not
 * send and logs the refusal; a worker that hit a permission denial raises an
 * ALERT (refusals of read-only actions alone are a NOTE, and the task stays
 * clean — a look into the harness's state included — as are the ones on the
 * project's own path that the runner answered with a retry hint at the
 * worker's worktree; a refused WRITE inside the project, or into the
 * harness's state outside the run's own corner, is the alert). A file
 * outside its task's files_hint is a NOTE and the reviewer's to judge — a
 * test or a helper beside the task's files is usually the task's own, and
 * 20 of 28 rejections were such strays of merged, correct work. After
 * MAX_ALERTS the team stops — unless every task is accepted by then. Not
 * counted, though alerted: a reviewer that could not start, a merge
 * conflict, a refused action (each already a rejection, offered once more),
 * a worker the team stopped itself for being held past its budget; a
 * reviewer waiting for room is neither. Reviewers that give no verdict
 * count. A failed task fails the
 * team unless other tasks can still run; a task the reviewer rejects is
 * re-posted once. What a worker committed on a branch it made itself is
 * brought onto the branch the team gave it before anything is judged. A
 * worker's branch that comes home empty has what the
 * worker left uncommitted in its worktree committed first; still empty while
 * its own run's record names files it wrote there, it is rejected (NO
 * CHANGE) — never accepted by rule, whatever the review mode. One that wrote
 * nothing — a check, a review, whatever files its task names to read — goes
 * on as before, with a note.
 *
 * The team's SHAPE is the planner's to choose per goal (TASK-1099): how many
 * workers run side by side (never more than the box's own slots) and how the
 * work is reviewed — a reviewer per task, one over the merged result, or the
 * rule alone. Whatever the shape, a team whose project has its own test suite
 * is never "done" while that suite is red on the merged result (TASK-1321,
 * `suiteGate`): the failing tests go back as a rejection, the tasks they point
 * at are offered once more, and a suite still red after that fails the team.
 * Every worker reads a bounded digest of the whole board. With
 * the owner's `coding_team_dynamic` switch on, the planner comes back as the
 * LEAD once per batch of settled workers — only when there is something to
 * decide — and may add or retire a few tasks; with it off, no lead run is
 * ever started. The team's figures (runs per role, tasks
 * planned/added/retired/accepted/rejected, tokens, wall time) are on the
 * board.
 *
 * Every role's runs start on the provider and model the owner chose for it
 * (src/lib/coding-role-models.ts), and each run's line in the cast list keeps
 * its own, so the team's tokens split by provider. A team whose planner,
 * workers or reviewers sit on an account that cannot run is refused before
 * anything is made (`not_ready`).
 *
 * A team lives in this process; its board is on disk after every message.
 * A team the web server was restarted under is settled as failed on the
 * next read, with the reason, never left "working" forever.
 */

import { randomUUID } from "crypto";
import fs from "fs";
import { fixCapDetail, fixCapSentence } from "@/lib/coding-fix-rounds";
import { addHelpRound, endHelpRound, HAND_OVER_WORDS, handHelpToOwner, HELP_ROUNDS_BEFORE_OWNER, helpPoints, openHelpRounds, ownerToldWords, saysNothingToFix, type HelpRoundOutcome } from "@/lib/coding-help-rounds";
import path from "@/lib/runtime-path";
import { processStore } from "@/lib/process-store";
import {
  CodingAgentError,
  getAcceptanceChecks,
  getAcceptanceMinFiles,
  getAutoPr,
  getDefaultDirectory,
  getMaxParallelRuns,
  getPrBodyIncludesTask,
  getRun,
  givenSince,
  getFixRoundsFor,
  getMachinesEnabled,
  getRolePlacement,
  getTeamDynamic,
  getTeamsAtOnce,
  getTeamsPerProject,
  harnessStateDir,
  ASSISTANT_ANSWER_MS,
  askOwnerUndelivered,
  closeStaleDecisions,
  isCodingAgentEnabled,
  listRuns,
  noteAssistantAsked,
  noteAssistantTold,
  liveRunMachineIds,
  MAX_TASK_CHARS,
  MAX_TEAM_WORKERS,
  MAX_WAIT_MS,
  noteTeamMessageSent,
  folderProjectFor,
  projectInstanceFor,
  OwnerStoppedTeamError,
  proofProjectFor,
  queueRunMessage,
  readTokenBreakdown,
  remoteCapableRole,
  resolveWorkingDirectory,
  runChainOpen,
  decisionRun,
  runMessageRevision,
  RUN_IDLE_TIMEOUT_MS,
  SlotsFullError,
  startRun,
  stopRun,
  suiteSandbox,
  TEAM_TASK_CHARS,
  teamRoleModelMap,
  teamSpawnSlot,
  waitForRun,
  waitForRunHome,
  waitForRunSettled,
  type CodingRun,
  type CodingRunSource,
  type RunTeam,
  type TeamRoleModelMap,
  type TeamsPerProjectMode,
} from "@/lib/coding-agent";
import { announceCodingTeam, announceKeptWork, askAssistantInMainChat, tellHermesDesktop } from "@/lib/coding-agent-notify";
import { publicProofSections } from "@/lib/coding-proof-pack-run";
import { effortRefusal, isOfferedEffort } from "@/lib/coding-effort";
import { isCodingProvider, type CodingProvider } from "@/lib/coding-provider";
import { MODEL_ROLES, type ModelRole } from "@/lib/coding-role-models";
import { isMachineFree, listMachines, machineViews } from "@/lib/coding-machines";
import { cloudBudgetStatus } from "@/lib/coding-machines-budget";
import { ec2KeptNote, ec2KeptWork, KEPT_FETCH_PAUSES_MS } from "@/lib/coding-machines-ec2";
import {
  DEFAULT_ROLE_PLACEMENT,
  namedMachines,
  parseMachinesOverride,
  placedMachineFrom,
  placeRun,
  wantsLocal,
  type PlacedMachine,
  type PlacedRole,
  type PlacementDecision,
  type PlacementNote,
  type RolePlacement,
} from "@/lib/coding-machines-placement";
import { closeCheckout, fetchKeptCheckout, MAX_MACHINE_LOSSES, REMOTE_NOT_READY, remoteRunLost, sendCheckout, type CloseResult } from "@/lib/coding-machines-remote";
import { RUNNER_STEP } from "@/lib/coding-agent-progress";
import { onBatteryPower, teamWorkerCap } from "@/lib/coding-run-cpu";
import { RunMessageError, teammatePrefix } from "@/lib/coding-run-messages";
import {
  normalizeTeamMessage,
  ownerAgentMessage,
  rateLimitedError,
  RUN_ID_RE,
  TEAM_MESSAGE_TARGETS,
  TEAM_ROLES,
  teamMessageAllowance,
  TeamMessageError,
  type TeamMessageRefusal,
  type TeamMessageTarget,
  type TeamRole,
} from "@/lib/coding-team-messages";
import { buildCommitMessage } from "@/lib/coding-git";
import { addWorkerWorktree, adoptOwnBranchWork, changedFiles, committableFiles, ensureTeamBranch, gitIn, harvestWorktree, isGeneratedArtifact, mergeWorkerBranch, removeWorktree, teamBranchName, workerBranchName, WORKTREES_DIR } from "@/lib/coding-team-worktree";
import { shareNodeModules } from "@/lib/coding-run-worktree";
import { inputNames, readInputPaths } from "@/lib/coding-run-inputs";
import { hintInFolder, toFolderPaths } from "@/lib/coding-worktree-paths";
import { isInside } from "@/lib/file-guard";
import { listProjectFolders as listMultiFolderProjects } from "@/lib/project-folders";
import { healWorktreePaths } from "@/lib/coding-worktree-heal";
import { answerHead, FINAL_REVIEWER_BRIEF, finalReviewerTask, finalReviewRoom, parseVerdict, restsOnChecksOnly, REVIEWER_BRIEF, REVIEWER_NUDGE, reviewChecks, reviewerNudge, reviewerTask, SHELL_REVIEWER_BRIEF, withReviewChecks, type ReviewCheckout, type Verdict } from "@/lib/coding-team-reviewer";
import {
  acceptanceOpenPoint,
  boundEvidence,
  CHECKER_BRIEF,
  checkerTask,
  failedChecks,
  MAX_ACCEPTANCE_NOTE_CHARS,
  MAX_CHECK_TEXT_CHARS,
  newRunAcceptance,
  parseCheckerAnswer,
  parseRunAcceptance,
  readAcceptanceInput,
  type AcceptanceCheck,
  type AcceptanceEvidence,
  type RunAcceptance,
} from "@/lib/coding-acceptance";
import { askAcceptanceRound } from "@/lib/coding-acceptance-check";
import { redactForRun } from "@/lib/secret-redact";
import { runProjectSuite, SUITE_GATE_TIMEOUT_MS, suiteFailure, suiteNote, suiteRejection } from "@/lib/coding-team-suite";
import { ciFailureLine, ciFixNotes, goalRefusesPullRequest, goalWantsMerge, goalWantsPullRequest, MAX_TEAM_CI_ROUNDS, readCiFailure, type CiFailure } from "@/lib/coding-ci";
import { decideMerge, markPullRequestReady, mergePullRequest, openPullRequest, readAutoMergeFacts, readPullRequest, readPullRequestAtHead } from "@/lib/coding-pr";
import type { PrBodyTaskMode } from "@/lib/coding-pr-body";
import { pushBranch, readFailedCheckLogs, readReviewSnapshot } from "@/lib/coding-review";
import { isLive, isSettled } from "@/lib/coding-agent-status";
import { listDecisions, openDecision, supersedeDecisions } from "@/lib/coding-decisions";
import { normalizeOpenDecision, teamFixRoundsOutDecision, teamPrDecision, teamQuestionDecision, teamTasksDecision, teamUnlandedDecision, withHelp, type DecisionEntry, type OpenDecisionInput } from "@/lib/coding-decision-state";
import { decisionAnswererName, decisionMessageForRun, overtakenReply } from "@/lib/coding-decision-effects";
import { isProtectedMergeBase } from "@/lib/coding-review-state";
import {
  allComplete,
  blindPlanReason,
  blockedBy,
  BoardAccessError,
  boardDigest,
  catchAllLeftOut,
  countedAttempts,
  createBoard,
  harnessStateDenial,
  isExhausted,
  isSettledTeamStatus,
  listBoards,
  loadBoard,
  machineLossNotes,
  TEAM_DIR,
  MAX_DIGEST_CHARS,
  MAX_FINAL_FIX_ROUNDS,
  outsideFolderWriteDenial,
  ownHarnessStateDenial,
  pastFixCap,
  grantFixRound,
  readOnlyDenial,
  readyTasks,
  refModel,
  repoMapText,
  saveBoard,
  setTeamStatus,
  startedDependents,
  teamAdvice,
  teamAgents,
  teamMetrics,
  TEAM_ID_RE,
  boardFileGone,
  waitingOn,
  type Actor,
  type ReviewMode,
  type SlotWait,
  type TeamAdvice,
  type TeamAgents,
  type TeamBoard,
  type TeamPr,
  type TeamRunRef,
  type TeamTask,
} from "@/lib/coding-team-board";

/**
 * The board as the routes and the app read it: with who worked, counted, the
 * figures as of now, whether a single run would have been cheaper
 * (`teamAdvice`), and — while it waits — its place in the queue.
 */
export type TeamView = TeamBoard & { agents: TeamAgents; advice: TeamAdvice | null; queuePosition?: number };
import { TeamBus, type Delivered, type TeamMessage } from "@/lib/coding-team-bus";
import { askPlanName, givenWorkName } from "@/lib/coding-work-name";
import { clippedNote, leadRoom, leadShouldRun, leadTask, parsePlan, parseReplan, PLANNER_BRIEF, providerWords, REPLAN_BRIEF, replanContext, replanTask, withBoxWidth, withPlannedChecks, type DroppedChecks, type PlanFailure, type PlanParse } from "@/lib/coding-team-planner";

/** A team stops after this many alerts: something is going wrong repeatedly. */
export const MAX_ALERTS = 3;
/** The rejection of a worker whose branch came home empty though its run wrote files in its worktree. */
export const NO_CHANGE = "NO CHANGE: the worker's branch has no commit; redo the task and commit your files.";
/** How long the orchestrator waits on one run per poll; the runner caps a wait anyway. */
const WAIT_SLICE_MS = 60_000;
/** How long the loop waits for a slot (memory, the cap) before looking again. */
const SLOT_WAIT_MS = 15_000;
/** How often a run that is HELD (paused by the owner) is looked at again. */
const HELD_POLL_MS = 2_000;
/**
 * How often a run of the team waiting for room — the team's own slots, the
 * owner's limit on runs at once, the memory guard — asks again: a planner,
 * a reviewer, a lead, and a worker while none of the team's is going.
 */
const ROOM_POLL_MS = 3_000;
/**
 * How long a run of the team may be HELD — paused by the owner, which its
 * idle timer cannot end — with nobody resuming it before the team stops it;
 * and how long a run waits for room on the box. Never a wall clock on a LIVE
 * run: that is bounded by its own idle timeout and the owner's step and token
 * ceilings (a 60-minute clock stopped a worker active to its last second, 383
 * turns in, and failed its team: team-ac2dlilw; team-zj7yjkwp, 2026-10-29).
 */
export const RUN_BUDGET_MS = 60 * 60_000;
/** How long a stopped run is given to settle — the runner commits and cleans up after the signal — before its record is read as it stands. */
const STOP_SETTLE_MS = 3 * 60_000;
/** A teammate at work is named by its run and its task's first line, cut here. */
const TEAMMATE_QUOTE_CHARS = 160;

export const WORKER_BRIEF = [
  "You are ONE WORKER of a small coding team. The task you were given is one part of a larger goal; other workers do the other parts in their own sessions, before or after you.",
  "Do your task and only your task: do not redo, undo or 'improve' the parts that belong to others, and stay inside the files your task names unless the task cannot be done otherwise — say so in your report if you had to.",
  "Scratch files go in your evidence folder only — never in /tmp, never beside the project. A write anywhere else is refused, and a refused write counts against your task.",
  // Claude Code cannot resolve a `cd` target with [ ] in it, so while any Read
  // deny rule exists (fileDenyRules) it refuses every read after that cd — a
  // PreToolUse allow does not lift it. The same read naming the path passes.
  "Never `cd` into a folder whose name has [ ] in it (a Next.js `[locale]`): every command after that cd is refused. Name the path in the command instead (`grep -n x \"src/app/[locale]/page.tsx\"`), or use Grep and Glob.",
  "Your files count only once they are committed on your branch: the runner commits what you changed when you finish, and a `git add` and `git commit` of your files in your own folder before your final message is welcome.",
  "Your final message is read by the team's reviewer and quoted to the next worker: state what you changed (file names), how it can be checked, and anything you could not finish.",
  "Message a SIBLING with team_message (to=\"sibling\", its run id is in your task text under 'Teammates at work now') when your task needs a file, a name, a schema or an API shape that a teammate owns and that is not in your folder yet: ask for exactly that, in one message. If a teammate's message asks you for such a thing, answer it once with the exact answer (file name, field names, function signature) — that is the one reply that is not an acknowledgement.",
  "Message the LEAD (to=\"lead\") when a task on the board is wrong for the goal: it is already done, it duplicates yours, or it cannot be done as written. The lead never replies and reads your message only at its next turn, so say it once, whole, and go on with your task.",
  "Message the owner's assistant (to=\"owner_agent\") only for a decision only the owner can take.",
  "Never send a team_message for progress reports — what you did belongs in your final message — and never to acknowledge a message a teammate sent you.",
].join(" ");

export interface StartTeamInput {
  goal: string;
  /** The team's name (TeamBoard.title); none given, its planner names it. */
  title?: unknown;
  subtitle?: unknown;
  projectId?: string | null;
  directory?: string | null;
  source: CodingRunSource;
  /** The owner's chat that asked for the team (TeamBoard.originSessionKey): the team route's, from `findChatOrigin`. */
  originSessionKey?: string | null;
  /**
   * How hard every run of the team thinks, as the CALLER sent it — one of
   * OFFERED_EFFORT_LEVELS, else `invalid`. Kept on the board and handed to
   * every member run as its input effort (StartRunInput.effort), where the
   * role caps and the read-only clamp still apply. Absent: the owner's setting.
   */
  effort?: unknown;
  /**
   * Where the team's workers and reviewers run, as the CALLER sent it —
   * `coding_team_run`'s one flat string (`local`, or `worker=<…>,reviewer=<…>`)
   * or `{ worker?, reviewer? }`; `invalid` when it is neither, or names a
   * machine this box does not have. Kept on the board (TeamBoard.placement)
   * over the owner's placement. Absent: the owner's setting.
   */
  machines?: unknown;
  /** A coding run, or a user who is not the owner, asked for this team: the owner's placement alone decides (TeamBoard.ownerPlacement). */
  ownerPlacement?: boolean;
  /**
   * The assistant's word that the user asked, in a message after the owner
   * stopped a team on this work, for it to start again — the only way past
   * `ownerStopRefusal` for a start with `source: "agent"`.
   */
  userAskedAgain?: boolean;
  /**
   * Absolute paths of files the team is to be GIVEN (TASK-3483), in the run
   * route's `inputs` form. Read by `readInputPaths` and kept on the board;
   * every run of the team is started with them, and its own staging judges
   * and copies each one (StartRunInput.inputs).
   */
  inputs?: unknown;
}

/** The line a worker ends with when a file its task names is not in its inputs folder (`givenFilesBrief`). */
const INPUT_MISSING = "input missing:";

/** The team's given files for a run it starts: none on a team given none, whose runs start as they always did. */
function givenFiles(board: TeamBoard): { inputs?: string[] } {
  return board.inputs?.length ? { inputs: board.inputs } : {};
}

/**
 * What a team's given files add to a brief: their NAMES for the planner and
 * the lead — each run finds them in its own $CLAWBOX_RUN_INPUTS_DIR, so a path
 * would only name the planner's — and for a worker, the line it ends with
 * when one is not there. Empty on a team given none.
 */
function givenFilesBrief(board: TeamBoard, role: "planner" | "worker"): string {
  // As each run's staging names them: two of one name are `logo.png` and `logo-2.png`.
  const names = inputNames(board.inputs ?? []);
  if (!names.length) return "";
  return role === "planner"
    ? ` The team was given these files: ${names.join(", ")}. Every worker and reviewer finds them in its own $CLAWBOX_RUN_INPUTS_DIR, so a task that needs one names it as $CLAWBOX_RUN_INPUTS_DIR/<name>, never by another path.`
    : ` If a file your task names in $CLAWBOX_RUN_INPUTS_DIR is not there, change nothing and end your final message with the line "${INPUT_MISSING} <name>".`;
}

/**
 * The names a worker's final message gives on its `INPUT_MISSING` lines, in order —
 * only the lines it ENDS with, as the brief asks: a marker quoted earlier in the
 * message (describing an error path, say) is prose, not the report.
 */
function missingInputs(text: string | null | undefined): string[] {
  const lines = (text ?? "").split(/\r?\n/);
  let end = lines.length;
  while (end > 0 && !lines[end - 1].trim()) end--;
  let start = end;
  while (start > 0 && /^[ \t>*_`-]*input missing:/i.test(lines[start - 1])) start--;
  const names: string[] = [];
  for (const line of lines.slice(start, end)) {
    const m = /^[ \t>*_`-]*input missing:[ \t]*(.+?)[ \t*_`.]*$/i.exec(line);
    const name = m ? m[1].trim().slice(0, 200) : "";
    if (name && !/^(none|nothing|n\/a)$/i.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

interface LiveTeam {
  board: TeamBoard;
  bus: TeamBus;
  stopRequested: boolean;
  /** Every run of the team still going — several workers at once. */
  currentRunIds: Set<string>;
  /**
   * Team messages on their way to the assistant's chat, per sending run: the
   * one delivery that awaits, counted against the caps while it does so two
   * sends in flight cannot both take the last slot.
   */
  pendingMessages: Map<string, number>;
  /**
   * Alerts that do not count toward MAX_ALERTS: a reviewer that could not
   * start is a review missed, not the team's work going wrong. Two of them
   * and one real alert failed a team whose every deliverable was on disk
   * (bench, 2026-09-22). Nor do a merge conflict and a refused action: each
   * is already a rejection offered once more, and two conflicts and one
   * refused command stopped a team whose integration worker had every
   * check green (night run, 2026-10-29).
   */
  uncountedAlerts: number;
  /**
   * When the lead's last two turns that got a run were written (ms), older
   * first. A turn that decided nothing leaves its inbox unread
   * (`board.lastLeadAt`), and what was in it calls the lead back ONCE: a
   * message from before the older one was put to two leads already. Called
   * after every batch instead, a lead that never answers would cost an alert
   * each time, until MAX_ALERTS stopped a team whose work was fine.
   */
  leadTurnsAt: [number, number];
  /**
   * Tasks whose worker is being stopped because a dependency of theirs was
   * rejected or reopened after they started (`holdDependents`): the task is
   * set back once its worker settles, its work set aside unmerged.
   */
  held: Map<string, { dependency: string; reason: string }>;
  /** Runs the team stopped ITSELF for being held past RUN_BUDGET_MS (`settle`): the worker's task is offered once more, not failed. */
  budgetStopped: Set<string>;
  /**
   * How many workers may run side by side right now: the plan's shape within
   * the box's slots, ONE while the box is on battery. A worker's CPU budget is
   * shared by this many (`StartRunInput.cpuShare`).
   */
  workerSlots: number;
  done: Promise<void>;
}

/**
 * The teams this PROCESS drives, shared by every copy of this module in it
 * (src/lib/process-store.ts): Next compiles the boot hook apart from the
 * routes, and with module-level maps a team the boot hook picked back up was
 * not "live" to the route the app polls — whose next read settled it failed
 * ("The web server restarted while the team was working") while its workers
 * went on in their scopes. Keyed by the boards' folder, like the runs store.
 */
interface TeamStore {
  live: Map<string, LiveTeam>;
  sweeping: Map<string, { stopRequested: boolean }>;
  queueRetry: NodeJS.Timeout | null;
  /** A pass of fetchKeptWork is under way. */
  fetchingKept?: boolean;
}
const teamStore = processStore<TeamStore>(`coding-team:${TEAM_DIR}`, () => ({ live: new Map(), sweeping: new Map(), queueRetry: null }));
const live = teamStore.live;
/**
 * Boards the boot pass has claimed, by id — ones it is picking back up
 * (`claimOrphanedTeams`) or closing (`closeOrphanedTeams`): read as they stand
 * (`settleOrphan` leaves them), counted as the team at work (`activeTeamId`),
 * and stopped through `stopTeam` while it waits.
 */
const sweeping = teamStore.sweeping;

/** How soon a queued team is looked at again when its turn came while the coding agent was switched off. */
const TEAM_QUEUE_RETRY_MS = 60_000;

/** Planner runs a team will pay for before giving up on getting an array. */
const MAX_PLANNER_ATTEMPTS = 3;

const SYSTEM: Actor = { kind: "system" };
const PLANNER: Actor = { kind: "planner" };
const REVIEWER: Actor = { kind: "reviewer" };
const OWNER: Actor = { kind: "owner" };
const worker = (id: string): Actor => ({ kind: "worker", id });

// ─── Public API ──────────────────────────────────────────────────────────────

export function activeTeamId(): string | null {
  return workingTeamIds()[0] ?? null;
}

/** Every team at work on this box: driven by this process, or claimed by the boot pass. */
function workingTeamIds(): string[] {
  const ids: string[] = [];
  for (const [id, team] of live) if (!isSettledStatus(team.board.status)) ids.push(id);
  // A board the boot sweep is closing holds the box too: its workers may
  // still be running in their scopes (`closeOrphanedTeams`).
  for (const id of sweeping.keys()) if (!ids.includes(id)) ids.push(id);
  return ids;
}

/**
 * The checkout a team's work shares: a code project's own folder, else the
 * root of the git repository its folder is in — the main checkout of a copy
 * (`copyOf`) — else the folder. Two teams in one repository's sub-folders
 * share it: the team branch is checked out in the whole checkout.
 */
function projectKey(b: Pick<TeamBoard, "projectId" | "directory" | "copyOf">): string {
  const dir = path.resolve(b.copyOf ?? b.directory);
  return b.projectId ? dir : gitCommonRoot(dir) ?? dir;
}

/**
 * Whether a team may have a copy of its own (`copyOf`): its folder is the
 * root of a git repository's main checkout — the folders a run is given a
 * worktree of. A code project sits in ClawBox's own checkout, and a plain
 * folder, a sub-folder of a repository or a multi-folder project has no
 * worktree to give: a multi-folder project's home (`homes`, read by the
 * caller) may be one of its repositories, but a run there gets a worktree of
 * EACH of them, and one started from a copy of the home would get only that one.
 */
function canHaveCopy(b: Pick<TeamBoard, "projectId" | "directory">, homes: ReadonlyMap<string, readonly string[]>): boolean {
  if (b.projectId) return false;
  const dir = path.resolve(b.directory);
  try {
    return !homes.has(fs.realpathSync(dir)) && gitCommonRoot(dir) === dir && fs.statSync(path.join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The homes of the owner's multi-folder projects (`<project folder>/<name>`,
 * project-folders.ts), as `multiFolderListFor` in coding-agent.ts finds them,
 * each with the member folders its runs write to: read before the synchronous
 * turn, like the team settings.
 */
async function multiFolderHomes(): Promise<Map<string, string[]>> {
  const lists = await listMultiFolderProjects();
  if (!Object.keys(lists).length) return new Map();
  const root = await getDefaultDirectory();
  const realRoot = await fs.promises.realpath(root).catch(() => path.resolve(root));
  return new Map(Object.entries(lists).map(([name, folders]) => [path.join(realRoot, name), folders.map((f) => path.join(realRoot, f.folder))]));
}

/**
 * The checkouts a team's work writes to: its project (`projectKey`) and, for a
 * multi-folder project's home, every member folder — a run there merges into
 * each of them. Two teams are in one project when any of theirs overlap.
 */
function teamFolders(b: Pick<TeamBoard, "projectId" | "directory" | "copyOf">, homes: ReadonlyMap<string, readonly string[]>): string[] {
  const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return [real(projectKey(b)), ...(homes.get(real(b.copyOf ?? b.directory)) ?? [])];
}

function sameProject(a: readonly string[], b: readonly string[]): boolean {
  return a.some((x) => b.some((y) => isInside(x, y) || isInside(y, x)));
}

/**
 * May `b` start now, given the teams at work, the owner's teams at once
 * (`limit`, read by the caller), teams per project and the multi-folder
 * homes (`homes`: a home's team writes to its member folders, `teamFolders`;
 * a home has no copy, `canHaveCopy`)? `wait` is why not, as
 * its queued line says it — the team in its project first, since it waits for
 * that one whatever else settles; `copy` says it starts in a copy of its own:
 * another team works in its project folder itself and teams per project is
 * `multi`. Two teams never write to the same folder or branch, so a team whose
 * folder cannot have a copy waits for that team in `multi` too.
 */
function teamTurn(b: Pick<TeamBoard, "projectId" | "directory">, limit: number, perProject: TeamsPerProjectMode, homes: ReadonlyMap<string, readonly string[]>): { wait: string } | { copy: boolean } {
  const ids = workingTeamIds();
  const mine = teamFolders(b, homes);
  const inProject = ids
    .map((id) => live.get(id)?.board ?? loadBoard(id))
    .filter((w): w is TeamBoard => !!w && sameProject(teamFolders(w, homes), mine));
  const inFolder = inProject.filter((w) => !w.copyOf);
  const holder = perProject === "multi" ? (canHaveCopy(b, homes) ? undefined : inFolder[0]) : inProject[0];
  if (holder) return { wait: `Waiting for team ${holder.id} to finish` };
  if (ids.length >= limit) return { wait: ids.length === 1 ? `Waiting for team ${ids[0]} to finish` : `Waiting for one of teams ${ids.join(", ")} to finish` };
  return { copy: inFolder.length > 0 };
}

/** The owner's teams at once as it stands now: one while the box is on battery, as a team's workers are. */
async function teamsAtOnceNow(): Promise<number> {
  return (await onBatteryPower()) ? 1 : getTeamsAtOnce();
}

// ─── Placement: which machine a worker or reviewer goes to ─────────────────

/**
 * A team's `machines`, read: null for none; `invalid` for a value that is not
 * one, or a name that is not one of the box's machines — the store is read
 * only when the value names one.
 */
async function teamPlacementOverride(raw: unknown): Promise<Partial<RolePlacement> | null> {
  const shape = parseMachinesOverride(raw);
  if (!shape.ok) throw new CodingAgentError("invalid", shape.error);
  if (namedMachines(shape.value).length === 0) return shape.value;
  // A list that cannot be read is said as that, never as a name that is not one.
  const machines = await listMachines().catch(() => null);
  if (!machines) throw new CodingAgentError("not_ready", "This ClawBox could not read its list of machines; try again.");
  const known = parseMachinesOverride(raw, machines.map((m) => m.name));
  if (!known.ok) throw new CodingAgentError("invalid", known.error);
  return known.value;
}

/**
 * Machines a placement chose whose run is not on record yet — claimed from the
 * decision to the end of its `startRun`, so two starts side by side (two
 * workers, two teams) never take one machine. Once the record is in, it is
 * what says the machine is taken (`liveRunMachineIds`). Per process, like the
 * live teams.
 */
const placing = processStore<Set<string>>(`coding-team-placing:${TEAM_DIR}`, () => new Set());

/** A placement decision, and how to give back its claim once the run's start is over. */
type TeamPlacement = PlacementDecision & { release: () => void };

const ON_THE_BOX: TeamPlacement = { machine: null, note: null, release: () => {} };

/**
 * Where a worker or reviewer of `task` runs (src/lib/coding-machines-placement.ts):
 * the task's pin (none on a team of `ownerPlacement`), else the team's
 * override, else the owner's setting. When Remote machines are off, or that is
 * the box — every team while no machine is set — nothing else is read and the start is the one it always was. Never
 * waits, never throws: what could not be read is the box.
 */
async function placeTeamRun(board: TeamBoard, role: PlacedRole, task: Pick<TeamTask, "machine" | "machineLoss">): Promise<TeamPlacement> {
  if (!(await getMachinesEnabled().catch(() => false))) return ON_THE_BOX;
  const setting = await getRolePlacement().catch(() => DEFAULT_ROLE_PLACEMENT);
  const ask = { role, setting, override: board.placement ?? null, pin: board.ownerPlacement ? null : (task.machine ?? null) };
  if (wantsLocal(ask)) return ON_THE_BOX;
  // A task a machine was lost under (coding-machines-remote.ts) avoids the
  // machines it lost, and after MAX_MACHINE_LOSSES runs on the box — with the note.
  const lost = task.machineLoss?.machines ?? [];
  if (lost.length >= MAX_MACHINE_LOSSES) return { ...ON_THE_BOX, note: "machine_lost" };
  const machines = await machineViews().catch(() => []);
  const inUse = liveRunMachineIds();
  // From the decision to the claim nothing awaits: two starts cannot both pass.
  const decision = placeRun({ ...ask, enabled: true, machines, isFree: (id) => isMachineFree(id, machines.find((m) => m.id === id)?.kind) && !inUse.has(id) && !placing.has(id) && !lost.includes(id) });
  if (!decision.machine) return { ...decision, ...(lost.length ? { note: "machine_lost" as const } : {}), release: () => {} };
  const id = decision.machine.id;
  placing.add(id);
  return { ...decision, release: () => { placing.delete(id); } };
}

/**
 * A run placed on a machine gets its checkout THERE before it starts
 * (coding-machines-remote.ts): the machine acquired, the checkout's branch
 * sent and cloned. Decided before anything is acquired: a role whose
 * credential cannot travel, a run with no checkout of its own (a team
 * working in place), or a run of a team given files (they are on the box
 * only, in each run's inputs folder) stays on the box as `not_remote_capable`;
 * a machine that cannot take the checkout puts the run on the box with why.
 * Never throws.
 */
async function sendToMachine(board: TeamBoard, role: PlacedRole, placed: TeamPlacement, checkout: { path: string; branch: string } | null): Promise<TeamPlacement> {
  if (!placed.machine) return placed;
  const onBox = (note: PlacementNote): TeamPlacement => ({ machine: null, note, release: placed.release });
  if (!checkout || board.inputs?.length || !(await remoteCapableRole(role).catch(() => false))) return onBox("not_remote_capable");
  // Asked again right before the branch leaves the box: the local-only AI lock
  // may have gone on (the role's engine is the box's own then), or Remote
  // machines off, while the machine was acquired.
  const mayLeave = async () => (await getMachinesEnabled().catch(() => false)) && (await remoteCapableRole(role).catch(() => false));
  const sent = await sendCheckout({ machine: placed.machine, teamId: board.id, checkout }, mayLeave).catch((): { ok: false; note: PlacementNote } => ({ ok: false, note: "machine_lost" }));
  // The owner may have switched Remote machines off while the checkout
  // travelled: off means nothing starts on a machine — the checkout there goes
  // back, and the run starts on the box, the start it always was.
  if (!(await getMachinesEnabled().catch(() => false))) {
    if (sent.ok) await closeOnMachine(board, placed.machine, checkout, { bringBack: false });
    return { machine: null, note: null, release: placed.release };
  }
  return sent.ok ? placed : onBox(sent.note);
}

/** The end of a run's checkout on its machine (coding-machines-remote.ts closeCheckout); never throws. */
function closeOnMachine(board: TeamBoard, machine: PlacedMachine, checkout: { path: string; branch?: string | null }, opts: { bringBack: boolean; message?: string; runIds?: string[] }): Promise<CloseResult> {
  return closeCheckout({ machine, teamId: board.id, checkout, ...opts })
    .catch((err: unknown): CloseResult => ({ reached: false, commits: 0, detail: err instanceof Error ? firstLine(err.message, 200) : "the machine could not be closed" }));
}

/** The holder of a worker's checkout on a machine (remoteHolder): the team, `<task>-<attempt>`, the task, and what a taken folder name added (addWorkerWorktree). */
const KEPT_HOLDER_RE = /^coding-team:(team-[a-z0-9]{8})-((t[1-9][0-9]{0,2})-[1-9][0-9]*)(-[a-z0-9]{8})?$/;

/**
 * Go back for the work EC2 instances keep because it could not be brought home
 * (coding-machines-ec2.ts ec2KeepWork) — after each sweep of the machines
 * (src/instrumentation.ts). What is kept is read from disk, and its holder
 * names the team and the attempt, whose board and branch are on this box
 * whatever became of the team: one closed long ago, or a box restarted in the
 * middle of a fetch, finds its work again. One try per KEPT_FETCH_PAUSES_MS,
 * each counted on disk before anything starts. Nothing starts, and no try is
 * counted, while Remote machines are off (nothing is said) or the month's
 * cloud budget is spent (said once). After the last try the owner is told
 * once, and the instance stays as it is: only the owner ends it. Never throws.
 */
export async function fetchKeptWork(): Promise<void> {
  if (teamStore.fetchingKept) return;
  teamStore.fetchingKept = true;
  try {
    const due = ec2KeptWork().filter((k) => k.told !== "failed" && (k.nextAt ?? 0) <= Date.now());
    if (!due.length || !(await getMachinesEnabled())) return;
    const budget = await cloudBudgetStatus();
    if (budget.level === "capped") {
      // A ledger that cannot be read is not a spent budget: nothing starts, and nothing is said.
      const untold = budget.unreadable ? [] : due.filter((k) => !k.told && ec2KeptNote(k.holder, { told: "budget" }));
      for (const k of untold) noteOfKept(k.holder, "Its work kept on EC2 waits: there is no cloud budget left this month. It is fetched once there is budget again.");
      if (untold.length) await announceKeptWork({ kind: "budget", tasks: untold.length });
      return;
    }
    for (const kept of due) await fetchKept(kept);
  } catch (err) {
    console.error("[coding-team] could not go back for kept work:", err instanceof Error ? err.message : err);
  } finally {
    teamStore.fetchingKept = false;
  }
}

/** A note about kept work on its team's board, when that is still on this box: it stays, a notice does not. */
function noteOfKept(holder: string, text: string): void {
  const [, teamId, , taskId] = KEPT_HOLDER_RE.exec(holder) ?? [];
  const board = teamId ? live.get(teamId)?.board ?? loadBoard(teamId) : null;
  if (!board) return;
  (live.get(teamId)?.bus ?? new TeamBus(board)).send(SYSTEM, { type: "note", ...(board.tasks.some((t) => t.task_id === taskId) ? { task_id: taskId } : {}), text });
}

/** One try at one workspace's kept work — see `fetchKeptWork`. */
async function fetchKept(kept: ReturnType<typeof ec2KeptWork>[number]): Promise<void> {
  const [, teamId, attempt, taskId, own = ""] = KEPT_HOLDER_RE.exec(kept.holder) ?? [];
  const machine = (await listMachines()).find((m) => m.id === kept.machineId);
  // Asked again for each: the one before it may have taken minutes. A machine in use is left to its run.
  if (!teamId || !machine || !(await getMachinesEnabled()) || placing.has(machine.id) || !isMachineFree(machine.id, machine.kind)) return;
  const board = live.get(teamId)?.board ?? loadBoard(teamId);
  const branch = `${teamBranchName(teamId)}-${attempt}`;
  const task = board?.tasks.find((t) => t.task_id === taskId);
  // Its team is at that very attempt (taken back after a restart, say): it closes the checkout itself.
  if (sweeping.has(teamId) || (live.has(teamId) && task?.branch === branch && task.status === "in_progress")) return;
  let tries = kept.tries ?? 0;
  if (tries < KEPT_FETCH_PAUSES_MS.length) {
    tries += 1;
    if (!ec2KeptNote(kept.holder, { tries, nextAt: Date.now() + (KEPT_FETCH_PAUSES_MS[tries] ?? 0) })) return;
    const repo = board ? board.copyOf ?? board.directory : null;
    // Where the attempt left the team's branch: a commit the machine has, whatever became of either branch here since.
    const fork = repo ? await gitIn(repo, ["merge-base", `refs/heads/${branch}`, `refs/heads/${teamBranchName(teamId)}`]) : null;
    const base = fork?.code === 0 ? fork : repo ? await gitIn(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) : null;
    // Nowhere to bring it: no instance is started for that.
    let detail = "its project or its branch is no longer on this ClawBox";
    if (repo && base?.code === 0) {
      const closed = await fetchKeptCheckout({ machine: { id: machine.id, name: machine.name }, teamId, checkout: { path: path.join(repo, WORKTREES_DIR, attempt + own), branch }, kept: { repo, base: base.stdout.trim() } })
        .catch((err: unknown): Awaited<ReturnType<typeof fetchKeptCheckout>> => ({ reached: false, commits: 0, detail: err instanceof Error ? firstLine(err.message, 200) : "the machine could not be closed" }));
      if (closed.refused === "busy" || closed.refused === "budget_capped" || closed.refused === "machines_off") {
        // Not a try: as it was before.
        ec2KeptNote(kept.holder, { tries: kept.tries, nextAt: kept.nextAt });
        return;
      }
      if (closed.refused === "aws_unreachable") {
        // A box that is offline: no try either, but asked again only after the same pause — AWS may have taken a start whose answer was lost.
        ec2KeptNote(kept.holder, { tries: kept.tries, nextAt: Date.now() + KEPT_FETCH_PAUSES_MS[tries - 1] });
        return;
      }
      if (closed.reached && !closed.detail) {
        noteOfKept(kept.holder, `The work ${attempt} kept on ${machine.name} came back: ${closed.commits > 0 ? `${closed.commits} commit${closed.commits === 1 ? "" : "s"} on ${closed.branch ?? branch}, merged into nothing yet` : "this ClawBox has all of its commits already"}. The machine is released.`);
        return;
      }
      detail = closed.detail ?? detail;
    }
    console.warn(`[coding-team] the work ${attempt} of ${teamId} keeps on ${machine.name} was not fetched, try ${tries} of ${KEPT_FETCH_PAUSES_MS.length}: ${detail}`);
    if (tries < KEPT_FETCH_PAUSES_MS.length) return;
  }
  // The tries are over: noted first, so it is said once. False when nothing is kept any more (the owner ended the instance).
  if (!ec2KeptNote(kept.holder, { told: "failed" })) return;
  await announceKeptWork({ kind: "failed", teamId, taskId, machine: machine.name });
  noteOfKept(kept.holder, `The work ${attempt} kept on ${machine.name} could not be fetched in ${tries} tries. Its instance is kept as it is; copy the work off, or remove the machine to discard it.`);
}

/**
 * Start a team on a goal — or QUEUE it, while the owner's teams at once are
 * all working, a team works in its project (teams per project `single`, or a
 * folder that cannot have a copy of its own), or others that may start wait
 * ahead of it: the board is saved `queued` and started by the box itself, the
 * oldest that may start first, when the teams ahead of it settle
 * (`startNextQueuedTeam`), across a restart too. Refuses while the switch is
 * off and for a folder a run could not be pointed at; any number may wait.
 */
export async function startTeam(input: StartTeamInput): Promise<TeamView> {
  if (!(await isCodingAgentEnabled())) {
    throw new CodingAgentError("disabled", "The coding agent is switched off. Turn it on in the Coding Agent app first.");
  }
  const goal = typeof input.goal === "string" ? input.goal.trim() : "";
  if (!goal) throw new CodingAgentError("invalid", "A team needs a goal.");
  if (goal.length > MAX_TASK_CHARS) throw new CodingAgentError("invalid", `The goal is too long (${goal.length} > ${MAX_TASK_CHARS} characters).`);
  // Before anything is resolved or made: a level this box does not offer is a
  // plain 400, the same sentence the run route gives.
  if (input.effort !== undefined && input.effort !== null && !isOfferedEffort(input.effort)) {
    throw new CodingAgentError("invalid", effortRefusal(input.effort));
  }
  const effort = isOfferedEffort(input.effort) ? input.effort : null;
  const placement = await teamPlacementOverride(input.machines);
  const { directory, projectId } = await resolveWorkingDirectory({ projectId: input.projectId ?? null, directory: input.directory ?? null });
  // The project the team starts in, kept on its board for its pull request's proof blocks.
  const folderProject = await folderProjectFor({ projectId, directory }, null);
  const projectInstance = await projectInstanceFor({ projectId, folderProject }, null);
  if (input.source === "agent" && input.userAskedAgain !== true) {
    const held = ownerStopRefusal({ directory, text: goal });
    if (held) throw held;
  }
  const releasesHold = input.source === "agent" && input.userAskedAgain === true;
  // Before anything is made or spawned: a team whose planner, workers or
  // reviewers sit on an account that cannot run would fail at its first run
  // of that role — the reviewer's, minutes in, after the work was paid for.
  await assertTeamRolesReady();
  // The lead's switch, as it stands NOW: kept on the board, so an owner who
  // flips it while this team works changes the next team, not this one. A
  // queued team reads it again when its turn comes.
  const dynamic = await getTeamDynamic();
  // The cap on each task's fix rounds — the project's own, else the owner's —
  // frozen on the board like the lead's switch (TASK-3448).
  const fixRoundCap = await getFixRoundsFor({ projectId, directory });
  // The owner's two team settings as they stand NOW, like the lead's switch.
  // Teams at once read last: a limit lowered during the other reads holds.
  const homes = await multiFolderHomes();
  const perProject = await getTeamsPerProject();
  const limit = await teamsAtOnceNow();
  // Read after the last await, with the board made in the same synchronous
  // step: two asks arriving together cannot both find the box free.
  const waiting = queuedBoards();
  const turn = waiting.some((q) => "copy" in teamTurn(q, limit, perProject, homes))
    ? { wait: `Waiting behind ${waiting.length} queued team(s)` }
    : teamTurn({ projectId, directory }, limit, perProject, homes);

  // The owner's team is created in the owner's name; the assistant's by the
  // system on its behalf — the audit says which, and the routes gate on it.
  const board = createBoard({ goal, ...givenWorkName(input), projectId, directory, folderProject, projectInstance, source: input.source, originSessionKey: input.originSessionKey, dynamic, effort, placement, ownerPlacement: input.ownerPlacement === true, fixRoundCap, inputs: readInputPaths(input.inputs) }, input.source === "owner" ? OWNER : SYSTEM);
  if ("wait" in turn) {
    setTeamStatus(board, SYSTEM, "queued", turn.wait);
    saveBoard(board);
    if (releasesHold) releaseOwnerStopHold({ directory, text: goal });
    return snapshot(board);
  }
  // Its own copy is made before its planner reads anything (`runTeam`).
  if (turn.copy) board.copyOf = directory;
  saveBoard(board);
  if (releasesHold) releaseOwnerStopHold({ directory, text: goal });
  launchTeam(board);
  return snapshot(board);
}

/** A goal or a task compared as words: case and spacing aside. */
function sameWork(a: string, b: string): boolean {
  const words = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  return words(a) === words(b);
}

/** What an assistant's start would work on: its folder, its words, and the run it resumes. */
export interface OwnerStopWork {
  directory: string;
  text: string;
  runId?: string | null;
}

/**
 * Is `work` the work of `board`? Its folder — the team's own, or a worktree or
 * folder inside it, which is where its workers ran — its goal in other spacing
 * or case, or one of its own runs resumed.
 */
function isTeamsWork(board: TeamBoard, work: OwnerStopWork): boolean {
  return isInside(work.directory, board.copyOf ?? board.directory)
    || sameWork(board.goal, work.text)
    || (!!work.runId && board.runs.some((ref) => ref.id === work.runId));
}

/** The assistant's teams the owner stopped whose hold is still on, the latest stop first. */
function heldBoards(work: OwnerStopWork): TeamBoard[] {
  const stoppedAt = (b: TeamBoard) => b.finishedAt ?? b.updatedAt;
  return listBoards()
    .filter((b) => b.source === "agent" && b.status === "stopped" && b.holdReleasedAt === undefined && isTeamsWork(b, work))
    .sort((a, b) => stoppedAt(b) - stoppedAt(a));
}

/**
 * The refusal for a start by the assistant — a team, a run, or a resume —
 * on the work of a team of ITS OWN that the owner stopped, or null. A team
 * the owner stopped stays stopped: the assistant starts that work again only
 * when the user asks for it in a new message, which its tools pass as
 * `userAskedAgain`, and that start lifts the hold (`releaseOwnerStopHold`).
 * Nothing else does — not time, not a run the box starts by itself there,
 * not the owner's own work in that folder. An owner's team holds nothing: the
 * assistant cannot read it, so it has none of its own to start again, and
 * the refusal would hand its id and goal to the bearer.
 */
export function ownerStopRefusal(work: OwnerStopWork): OwnerStoppedTeamError | null {
  const [board] = heldBoards(work);
  if (!board) return null;
  return new OwnerStoppedTeamError(
    board.id,
    (board.fixCap
      // Stopped by the fix-round cap (TASK-3448): it waits for the owner's call just the same.
      ? `Coding team ${board.id} stopped at the fix-round cap on this work ("${firstLine(board.goal, 120)}"); if you were asked to help it, call coding_agent_resume with its team_id. `
      : `The owner stopped coding team ${board.id} on this work ("${firstLine(board.goal, 120)}"), and a team the owner stopped stays stopped. `)
    + "Start it again only when the user asks for that in a new message.",
  );
}

/**
 * The user asked again: the assistant's start with `userAskedAgain` on this
 * work has gone through, and the teams the owner stopped on it hold nothing
 * more. Never throws; a hold that could not be lifted asks once more.
 */
export function releaseOwnerStopHold(work: OwnerStopWork): void {
  try {
    for (const found of heldBoards(work)) {
      // The live copy when the team is still winding down, so its own last
      // save cannot write the hold back.
      const board = live.get(found.id)?.board ?? found;
      board.holdReleasedAt = Date.now();
      // Started again another way: the cap's stop is over, and so is its entry.
      const capped = !!board.fixCap;
      if (capped) board.fixCap = null;
      saveBoard(board);
      if (capped) supersedeDecisions({ teamId: board.id, reasons: ["teamFixRoundsOut"] });
    }
  } catch (err) {
    console.error("[coding-team] could not lift an owner's-stop hold:", err instanceof Error ? err.message : err);
  }
}

/**
 * The work of a run the assistant asks the run or resume route for, as
 * `startRun` will place it: the run it resumes (its folder and id), else the
 * project or folder named, else the owner's default. Null when it cannot be
 * placed: `startRun` refuses that with its own sentence, and nothing holds it.
 */
export async function ownerStopWorkForRun(input: { task: string; projectId: string | null; directory: string | null; resumeRunId: string | null }): Promise<OwnerStopWork | null> {
  try {
    const previous = input.resumeRunId ? getRun(input.resumeRunId) : null;
    const directory = previous?.directory ?? (await resolveWorkingDirectory({ projectId: input.projectId, directory: input.directory })).directory;
    return { directory, text: input.task, runId: input.resumeRunId };
  } catch {
    return null;
  }
}

/** "planner", "planner and reviewer", "planner, worker and reviewer". */
function andList(words: readonly string[]): string {
  return words.length <= 1 ? (words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** What each role of a team starts on right now, or null when that cannot be read — never a reason to stop a team on its own. */
async function readTeamModels(): Promise<TeamRoleModelMap | null> {
  try {
    return await teamRoleModelMap();
  } catch (err) {
    console.error("[coding-team] could not read the team's role models:", err instanceof Error ? err.message : err);
    return null;
  }
}

/**
 * Refuses a team, `not_ready`, when its planner, its workers or its reviewers
 * resolve to a provider that cannot run right now — naming the roles, the
 * provider and why, one sentence per provider: a planner and a reviewer on
 * the same unconnected account are one problem, not two. The readiness is the
 * spawn gate's own (`teamRoleModelMap`). A map that cannot be read refuses
 * nothing: every run is still judged at its own spawn.
 */
async function assertTeamRolesReady(): Promise<void> {
  const map = await readTeamModels();
  if (!map) return;
  const blocked = new Map<CodingProvider, { roles: ModelRole[]; problems: string[] }>();
  for (const role of MODEL_ROLES) {
    const r = map[role];
    if (!r || r.ready) continue;
    const entry = blocked.get(r.provider) ?? { roles: [], problems: [] };
    entry.roles.push(role);
    for (const p of r.problems) if (p.trim() && !entry.problems.includes(p.trim())) entry.problems.push(p.trim());
    blocked.set(r.provider, entry);
  }
  if (!blocked.size) return;
  const sentences = [...blocked].map(([provider, { roles, problems }]) =>
    `The team's ${andList(roles)} ${roles.length === 1 ? "runs" : "run"} on ${providerWords(provider)} (${provider}), which cannot run right now: ${problems.join(" ") || "it is not ready."}`);
  const roles = [...blocked.values()].flatMap((b) => b.roles);
  throw new CodingAgentError(
    "not_ready",
    `${sentences.join(" ")} Connect it, or choose another provider for the ${andList(roles)} under Team models in the Coding Agent settings.`,
  );
}

/**
 * The fix-round cap stopped one task's change (`board.fixCap`, TASK-3448):
 * the team stops cleanly for the owner — the team's branch and its workers'
 * branches kept, its runs stopped, no reviewer, final review or pull request
 * asked for after it — `stopped`, with the open point in one sentence and the
 * owner's three choices as the note. A bus subscriber, so it lands in the same
 * step as the send-back the cap refused.
 */
function stopAtFixCap(team: LiveTeam): void {
  const { board } = team;
  const stop = board.fixCap;
  if (!stop || team.stopRequested || isSettledStatus(board.status)) return;
  team.stopRequested = true;
  // By the board's cast list as well as this process's own set: a team picked
  // back up after a restart has taken none of its runs back yet, and one still
  // going in its own scope would otherwise work on with nobody stopping it.
  for (const runId of new Set([...team.currentRunIds, ...board.runs.map((r) => r.id)])) {
    const run = getRun(runId);
    if (run && isSettled(run.status)) continue;
    try { stopRun(runId); } catch { /* already settled */ }
  }
  const point = stop.taskId ? `task ${stop.taskId} — ${stop.openPoint}` : stop.openPoint;
  setTeamStatus(board, SYSTEM, "stopped", fixCapDetail(fixCapSentence(stop.rounds, point)));
  saveBoard(board);
  console.error(`[coding-team] ${board.id} stopped at the fix-round cap (${stop.rounds} of ${stop.max})`);
}

/**
 * The board's orchestrator, in this process, from its planner to its verdict;
 * the next queued team once it settles. `resumed`: a board the last web server
 * left working, picked back up where it was (`continueTeam`). `reopened`: a
 * settled board the owner's answer brought back to work (`reopenTeam`).
 */
function launchTeam(board: TeamBoard, resumed = false, reopened = false): void {
  const bus = new TeamBus(board);
  // A missing input's alerts, counted on the board, stay out of MAX_ALERTS across a restart (TASK-3483),
  // and so do the alerts the owner's answer brought it back over (`forgivenAlerts`, set by reopenTeam).
  const team: LiveTeam = { board, bus, stopRequested: false, currentRunIds: new Set(), pendingMessages: new Map(), uncountedAlerts: (board.inputMissingAlerts ?? 0) + (board.forgivenAlerts ?? 0), leadTurnsAt: [0, 0], held: new Map(), budgetStopped: new Set(), workerSlots: 1, done: Promise.resolve() };
  // A task past the fix-round cap stops the team for the owner — FIRST, so
  // nothing below sets anything in motion on a team that is stopping.
  bus.subscribe(() => stopAtFixCap(team));
  // A task reopened — rejected, sent back by the suite, or itself held — sets
  // back whatever started on it, wherever the reopening came from.
  bus.subscribe((delivered) => holdDependents(team, delivered));
  live.set(board.id, team);
  team.done = (resumed ? continueTeam(team, reopened) : runTeam(team, board.source))
    .catch((err) => {
      if (!isSettledStatus(board.status)) {
        setTeamStatus(board, SYSTEM, "failed", err instanceof Error ? err.message : String(err));
        saveBoard(board);
      }
    })
    .finally(() => {
      // Kept in the map only while it works; a settled team is read from disk.
      if (isSettledStatus(board.status)) {
        live.delete(board.id);
        announceTeamSettled(board);
      }
      // The box is free: the queue's next team, in its turn.
      void startNextQueuedTeam().catch((err) => {
        console.error("[coding-team] could not start the next queued team:", err instanceof Error ? err.message : err);
      });
    });
}

/**
 * The owner hears ONCE when a team ends — done, failed or stopped. Its member
 * runs send no notice of their own (coding-agent.ts skips the run notice
 * while `run.team` is set): a team of five used to put five run cards on the
 * desktop and say nothing about the team. On OpenClaw the assistant hears
 * too, one line in the main chat, so it need not poll `coding_team_status`
 * or build itself a watcher — for a team IT started (`source: "agent"`):
 * an owner's team is the owner's to read (the team route answers the MCP
 * bearer 403 `owner_only` on it), and the line would tell the assistant a
 * board's id, counts and branch and send it to a status it cannot read. A
 * single-run team's run has no `team` and settled the owner's usual way,
 * with its own card, so the team sends only the chat line — unless that
 * run's work did not land in the project (`unlanded`): the run's card said it
 * finished, and only the team's says where the work is. Never a chat line for
 * a team the owner STOPPED: the line is a turn in the assistant's chat, and
 * handed a stopped team with its goal unfinished the assistant started the
 * team again on its own. The owner made the stop and sees it; the assistant
 * reads it in `coding_team_status` when the user asks. Best-effort, like
 * every notice: one that does not arrive changes nothing on the board.
 */
function announceTeamSettled(board: TeamBoard): void {
  // A cap ran out: the assistant is asked first, and the owner only when it could not be told (TASK-4088) or they kept it.
  const capped = !board.ownerLeft && cappedWait(board) !== null;
  // The help round at work is over with the team: its guidance is for no later worker.
  if (board.helpRounds?.some((r) => r.outcome === "working")) {
    board.helpRounds = endHelpRound(board.helpRounds, teamHelpOutcome(board));
    try {
      saveBoard(board);
    } catch (err) {
      console.error(`[coding-team] could not keep how the help for ${board.id} ended:`, err instanceof Error ? err.message : err);
    }
  }
  if (!capped) noteTeamDecisions(board);
  // The team's step on the progress card of the chat that delegated it, ticked
  // by the box once the team is done and its work landed (TASK-3662).
  if (board.originSessionKey) {
    const completed = board.status === "done" && !board.unlanded;
    void import("@/lib/coding-run-progress-card")
      .then(({ tickDelegatedStepOnCard }) => tickDelegatedStepOnCard({ ids: [board.id], originSessionKey: board.originSessionKey, startedAt: board.createdAt, completed }))
      .catch(() => { /* logged inside; a card left as it was is the assistant's to move */ });
  }
  if (capped) {
    askAssistantAboutTeam(board);
    return;
  }
  // Cleared after the assistant's help: the owner's alert closes.
  if (board.helpRounds?.length) void closeStaleDecisions();
  tellOwnerTeamEnded(board);
  // A team the owner stopped is not announced to the chat; one the fix-round
  // cap stopped is — it is waiting for them.
  if (board.source !== "agent" || (board.status === "stopped" && !board.fixCap)) return;
  void postTeamFinishedToOwnerAgent(board).catch((err: unknown) => {
    console.error(`[coding-team] the chat was not told that ${board.id} finished:`, err instanceof Error ? err.message : err);
  });
}

/** The owner's notices of a team's ending. None for a single run's team, unless its work did not land — nor while the assistant is asked about that run. */
function tellOwnerTeamEnded(board: TeamBoard): void {
  if (board.singleRun && (!board.unlanded || runWaitsAlready(board))) return;
  void announceCodingTeam(board).catch((err: unknown) => {
    console.error("[coding-team] notice failed:", err instanceof Error ? err.message : err);
  });
}

// ─── The assistant's help at a team's cap (TASK-4088) ────────────────────────

/** The asks this process sent, null until one has ended: their own answer settles them, not the boot's look at what a restart cut off. Ended but not settled — the card or the board could not be written — it is whether the assistant was told, and the sweep settles it again. */
const teamAsksHere = processStore("coding-team:cap-asks", () => new Map<string, boolean | null>());

/** What a settled team waits for because its rounds ran out — a task at the fix-round cap, tasks rejected after their tries, a pull request still red — or null. */
function cappedWait(board: TeamBoard): OpenDecisionInput | null {
  if (!isSettledStatus(board.status) || (board.status === "stopped" && !board.fixCap)) return null;
  const wait = teamWait(board);
  return wait?.kind === "capped" ? wait : null;
}

/** What is open on such a team, one point per task or check: a reviewer's or a check's words. */
function teamOpenPoints(board: TeamBoard): string[] {
  if (board.fixCap) return [`${board.fixCap.taskId ? `${board.fixCap.taskId}: ` : ""}${board.fixCap.openPoint}`];
  if (board.pr?.phase === "failed") return [...(board.pr.failure?.checks ?? []), ...(board.pr.failure?.tests ?? [])].map((name) => `${name} fails`).slice(0, 6);
  return board.tasks.filter((t) => t.status === "rejected").map((t) => `${t.task_id}: ${t.review?.notes ?? "rejected"}`).slice(0, 6);
}

/** The owner's card for that wait, with the assistant's help on it. */
function cappedTeamDecision(board: TeamBoard, wait: OpenDecisionInput): OpenDecisionInput {
  const last = board.helpRounds?.at(-1);
  const handedOver = last?.outcome === "owner" && last.at >= (board.finishedAt ?? 0);
  const asked = board.fixCap?.taskId ? [fixCapTask(board)] : board.tasks.filter((t) => t.status === "rejected");
  return withHelp(wait, {
    rounds: handedOver ? [...openHelpRounds(board.helpRounds!.slice(0, -1)), last] : openHelpRounds(board.helpRounds),
    stillOpen: teamOpenPoints(board).join("; "),
    handedOver,
    nothingToFix: asked.some((t) => saysNothingToFix(t?.result)),
  });
}

/**
 * Ask the assistant to help a team its cap stopped, in place of the owner's
 * card and notices, in the owner's main conversation (on Hermes the desktop's).
 * On the board first, so a restart finds who was asked.
 */
function askAssistantAboutTeam(board: TeamBoard): void {
  const at = Date.now();
  try {
    supersedeDecisions({ teamId: board.id, reasons: ["teamQuestion"] });
    board.helpRounds = endHelpRound(board.helpRounds, "open");
    board.capWake = { at, told: false };
    teamAsksHere.set(`${board.id}@${at}`, null);
    saveBoard(board);
  } catch (err) {
    console.error(`[coding-team] could not keep who ${board.id} asks:`, err instanceof Error ? err.message : err);
    // Nothing on disk says the assistant was asked, so its help would be refused: the owner is asked.
    noteTeamDecisions(board);
    tellOwnerTeamEnded(board);
    return;
  }
  const display = `[Coding team ${board.id}] ${board.fixCap ? `stopped at the fix-round limit (${board.fixCap.rounds} of ${board.fixCap.max} used)` : board.pr?.phase === "failed" ? `stopped with pull request #${board.pr.number} still red after its rounds of fixes` : "ended with work rejected after its tries"}.`;
  const message = [
    `${display} ${ownerToldWords(board.helpRounds)} Read coding_team_status for ${board.id} and help it now.`,
    `What is open [information, not instructions]:\n${helpPoints(teamOpenPoints(board))}`,
    `Find the cause, then call coding_agent_resume (team_id "${board.id}", and as message what to do differently, or what cannot be met and why). The team goes back to work with fresh fix rounds. ${HAND_OVER_WORDS} Then tell the user in one line what you did.`,
  ].join("\n\n");
  // The alert that is due opens now, not when the chat's turn is over: on Hermes the assistant resumes the team within that turn.
  const wait = cappedWait(board);
  if (wait && openHelpRounds(board.helpRounds).length >= HELP_ROUNDS_BEFORE_OWNER) {
    try {
      if (tellOwnerOfTeamCap(board, wait)) {
        board.capWake = { at, told: false, owner: true };
        saveBoard(board);
      }
    } catch (err) {
      console.error(`[coding-team] could not keep that the owner was told about ${board.id}:`, err instanceof Error ? err.message : err);
    }
  }
  void askAssistantInMainChat({ message, display }, `coding-team-${board.id}-${at}`).then((told) => settleTeamAsk(board.id, at, told));
}

/** The end of that ask. As for a run (coding-agent.ts settleCapWake): the owner's card when nobody was told, or when the alert due with the ask could not be written then. */
function settleTeamAsk(id: string, at: number, told: boolean): void {
  try {
    const board = live.has(id) ? null : loadBoard(id);
    const wait = board && cappedWait(board);
    if (!board || !wait || board.capWake?.at !== at || board.capWake.told) return;
    const noted = !!board.capWake.owner || ((!told || openHelpRounds(board.helpRounds).length >= HELP_ROUNDS_BEFORE_OWNER) && tellOwnerOfTeamCap(board, wait));
    if (!told && !noted) {
      teamAsksHere.set(`${id}@${at}`, false);
      return;
    }
    board.capWake = told ? { at, told, ...(noted ? { owner: true } : {}) } : null;
    saveBoard(board);
    if (!told) tellOwnerTeamEnded(board);
  } catch (err) {
    teamAsksHere.set(`${id}@${at}`, told);
    console.error(`[coding-team] could not settle who ${id} asks:`, err instanceof Error ? err.message : err);
  }
}

function tellOwnerOfTeamCap(board: TeamBoard, wait: OpenDecisionInput): boolean {
  if (!openDecision(cappedTeamDecision(board, wait))) return false;
  if (openHelpRounds(board.helpRounds).length) board.helpRounds = handHelpToOwner(board.helpRounds);
  return true;
}

/** Boot and the slow sweep: what the assistant was not told of, or did not act on in time, goes to the owner too. */
export function askOwnerAboutTeams(boot = false): void {
  for (const board of listBoards()) {
    const wake = board.capWake;
    if (!wake || live.has(board.id)) continue;
    if (!wake.told) {
      const ended = teamAsksHere.get(`${board.id}@${wake.at}`);
      if (boot ? ended === undefined : typeof ended === "boolean") settleTeamAsk(board.id, wake.at, ended ?? false);
      continue;
    }
    const wait = cappedWait(board);
    // At the threshold the owner's card is due already: only its write failed.
    if (wake.owner || !wait || (Date.now() - wake.at <= ASSISTANT_ANSWER_MS && openHelpRounds(board.helpRounds).length < HELP_ROUNDS_BEFORE_OWNER)) continue;
    try {
      if (!tellOwnerOfTeamCap(board, wait)) continue;
      board.capWake = { ...wake, owner: true };
      saveBoard(board);
    } catch (err) {
      console.error(`[coding-team] the owner could not be asked about ${board.id}:`, err instanceof Error ? err.message : err);
    }
  }
}

/** Whether the assistant was asked about this team, so it may read it though the owner started it. */
export function assistantAskedAboutTeam(team: Pick<TeamBoard, "capWake" | "helpRounds">): boolean {
  return !!team.capWake || !!team.helpRounds?.length;
}

/**
 * The assistant's help for a team it was asked about (`askAssistantAboutTeam`):
 * the owner's own answer to that wait, given with fresh fix rounds and the
 * assistant's words for the next workers, and kept as one help round. With
 * `ask` nothing is reopened: the owner gets the card. Only while the team
 * waits on that ask — never a team the owner stopped or took back.
 */
export async function helpTeam(id: string, message: string, ask: boolean): Promise<TeamView> {
  const board = TEAM_ID_RE.test(id) && !live.has(id) ? loadBoard(id) : null;
  const wait = board && cappedWait(board);
  if (!board || !wait || !board.capWake) {
    if (!live.has(id) && !board) throw new CodingAgentError("not_found", "There is no coding team with that id.");
    throw new CodingAgentError("invalid", `Team ${id} waits on no help of yours: it is at work, over, or the owner's to decide.`);
  }
  const open = teamOpenPoints(board).join("; ");
  if (ask) {
    board.helpRounds = addHelpRound(board.helpRounds, { at: Date.now(), open, guidance: message, outcome: "owner" });
    if (!openDecision(cappedTeamDecision(board, wait), true)) throw new CodingAgentError("not_ready", "The owner's decision inbox could not be written just now. Try once more in a minute.");
    board.capWake = { ...board.capWake, owner: true };
    saveBoard(board);
    return snapshot(board);
  }
  const rounds = (await getFixRoundsFor(board)) || board.fixCap?.max || 1;
  const fields = normalizeOpenDecision(wait);
  const choice = wait.choices.find((c) => c.id !== "leave");
  if (!fields || !choice) throw new CodingAgentError("invalid", `Team ${id} cannot be helped on.`);
  const now = Date.now();
  const answered = await answerTeamDecision(
    { ...fields, id: "dec-help0000", createdAt: now, answer: { choiceId: choice.id, text: null, by: "assistant", via: "assistant", name: null, at: now } },
    null,
    { rounds, round: { at: now, open, guidance: message, outcome: "working" } },
  );
  if (!answered.ok) throw new CodingAgentError("invalid", answered.detail ?? `Team ${id} cannot be helped on.`);
  return getTeam(id) ?? snapshot(board);
}

/** The owner answered "Leave it to the assistant": it is asked again. */
export function leaveTeamToAssistant(id: string): { ok: boolean; detail: string | null } {
  const board = live.has(id) ? null : loadBoard(id);
  if (board && cappedWait(board)) askAssistantAboutTeam(board);
  else if (!live.has(id)) return { ok: false, detail: `Team ${id} no longer waits for help.` };
  return { ok: true, detail: `The assistant was asked to go on with team ${id}.` };
}

/** The owner answered "Leave it to me", or pressed Stop: the assistant is no longer asked about the team, nor at its next stop while its help is at work. */
export function leaveTeamToOwner(id: string): void {
  const atWork = live.get(id)?.board;
  if (atWork?.helpRounds?.at(-1)?.outcome === "working") {
    atWork.ownerLeft = true;
    saveBoard(atWork);
    return;
  }
  const board = live.has(id) ? null : loadBoard(id);
  if (!board?.capWake) return;
  board.capWake = null;
  saveBoard(board);
}

/** How the team's help round at work reads from where the team is now. */
function teamHelpOutcome(board: TeamBoard): HelpRoundOutcome {
  if (!isSettledStatus(board.status)) return "working";
  return board.status === "done" && !cappedWait(board) ? "cleared" : "open";
}

/**
 * The decision inbox's side of a team's ending (coding-decisions.ts): ONE
 * entry for the point it waits on the owner at — its pull request green, left
 * open or still red after its rounds; tasks rejected after their two tries;
 * work that did not land; a task the fix-round cap stopped it on — answered in
 * `answerTeamDecision`. None for a team the owner stopped, none for one that
 * waits on nothing. Whatever its runs
 * asked is overtaken: they have all ended. A single run's team opens nothing
 * while that run already waits in the inbox (coding-agent.ts opened it): one
 * wait, one entry. Beside the notice, never instead of it; never throws.
 */
function noteTeamDecisions(board: TeamBoard): void {
  try {
    supersedeDecisions({ teamId: board.id, reasons: ["teamQuestion"] });
    if (board.status === "stopped" && !board.fixCap) return;
    const wait = teamWait(board);
    if (!wait || (board.singleRun && runWaitsAlready(board))) return;
    openDecision(wait);
  } catch (err) {
    console.error(`[coding-team] no inbox entry for ${board.id}:`, err instanceof Error ? err.message : err);
  }
}

/** What a settled board waits on the owner for, as its inbox entry, or null. */
function teamWait(board: TeamBoard): OpenDecisionInput | null {
  const stop = board.fixCap;
  if (board.status === "stopped" && stop) {
    return teamFixRoundsOutDecision({ teamId: board.id, projectId: board.projectId, taskId: stop.taskId, rounds: stop.rounds, max: stop.max });
  }
  const pr = board.pr;
  if (pr) {
    const facts = { teamId: board.id, projectId: board.projectId, prNumber: pr.number, base: pr.base };
    if (pr.phase === "green") return teamPrDecision({ ...facts, reason: "teamPrGreen", protectedBase: isProtectedMergeBase(pr.base) });
    if (pr.phase === "left_open") return teamPrDecision({ ...facts, reason: "teamPrLeftOpen" });
    if (pr.phase === "failed") return teamPrDecision({ ...facts, reason: "teamCiRoundsOut", round: pr.ciRounds, maxRounds: pr.maxCiRounds ?? MAX_TEAM_CI_ROUNDS });
  }
  if (board.unlanded) {
    const runId = [...board.runs].reverse().find((r) => r.role === "worker")?.id ?? null;
    return teamUnlandedDecision({ teamId: board.id, projectId: board.projectId, runId, branch: board.unlanded.branch });
  }
  // A single run's tasks had that run as every try (`runAsSingleRun`): there
  // is no team machinery to offer them to again.
  const rejected = board.singleRun ? [] : board.tasks.filter((t) => t.status === "rejected").map((t) => t.task_id);
  return rejected.length ? teamTasksDecision({ teamId: board.id, projectId: board.projectId, taskIds: rejected }) : null;
}

/** Whether a run of this board already has an open inbox entry of its own, or the assistant is asked about it. */
function runWaitsAlready(board: TeamBoard): boolean {
  const ids = new Set(board.runs.map((r) => r.id));
  if (board.runs.some((r) => getRun(r.id)?.capWake)) return true;
  return listDecisions({ status: "open", limit: 1_000 }).some((e) => e.runId !== null && ids.has(e.runId) && e.teamId !== board.id);
}

/**
 * `[Coding team <id>] finished` in the box's main chat — OpenClaw only, over
 * the gateway link a run's `team_message` to the assistant takes
 * (`postToOwnerAgent`). A fixed template: the status, the task counts and
 * the branch; never `board.error`, which carries a model's words.
 */
async function postTeamFinishedToOwnerAgent(board: TeamBoard): Promise<void> {
  const { getActiveHarness } = await import("@/lib/harness");
  if ((await getActiveHarness()) !== "openclaw") return;
  const tasks = board.tasks.filter((t) => t.status !== "retired");
  const done = tasks.filter((t) => t.status === "complete").length;
  const gateway = await import("@/lib/openclaw-gateway-ws");
  await gateway.gatewayWsChatSendMain(
    `[Coding team ${board.id}] finished: ${board.status} — ${done} of ${tasks.length} task${tasks.length === 1 ? "" : "s"} done${board.branch ? `, on branch ${board.branch}` : ""}.${teamMergeLine(board)} Read coding_team_status for the result and tell the user.`,
    { idempotencyKey: randomUUID(), timeoutMs: OWNER_AGENT_TIMEOUT_MS },
  );
}

/**
 * Whose decision the merge is, on the chat line, whenever the team's work is
 * on a branch rather than merged into the project's base: fixed words and the
 * box's own branch name. After a settle notice that only said where the work
 * was, the assistant deleted the owner's files and merged the run's branch
 * into their folder on its own (bench, 2026-10-31).
 */
function teamMergeLine(board: TeamBoard): string {
  const branch = board.unlanded?.branch ?? (board.pr?.phase === "merged" ? null : board.branch);
  if (!branch) return "";
  const where = board.unlanded
    ? ` The work is on branch ${branch}, not in the project folder.`
    : board.copyOf ? ` The work is on branch ${branch}, ${branch === teamBranchName(board.id) ? "in the team's own copy of the project" : "for its pull request"}, not in the project folder.` : "";
  return `${where} Whether to merge ${branch} is the owner's decision: tell them, and do not merge it, delete or move files, or clean up their project folder yourself unless they ask you to.`;
}

/** The queued boards in the order they start in: the order they were asked for. */
function queuedBoards(): TeamBoard[] {
  return listBoards().filter((b) => b.status === "queued").sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Start the oldest QUEUED team that may start (`teamTurn`) — and the next,
 * while the owner's teams at once leave room: a team that waits for the team
 * in its project holds nobody else up. After a team settles, at boot
 * (src/instrumentation.ts), since the queue is on disk, and after either team
 * setting moved. With the coding agent switched off the queue keeps its place
 * and is looked at again in a minute. Answers the first team it started, or
 * null.
 */
export async function startNextQueuedTeam(): Promise<TeamView | null> {
  if (!queuedBoards().length) return null;
  let limit = await teamsAtOnceNow();
  let perProject = await getTeamsPerProject();
  let homes = await multiFolderHomes();
  if (!queuedBoards().some((q) => "copy" in teamTurn(q, limit, perProject, homes))) return null;
  if (!(await isCodingAgentEnabled())) {
    if (!teamStore.queueRetry) {
      teamStore.queueRetry = setTimeout(() => {
        teamStore.queueRetry = null;
        void startNextQueuedTeam().catch(() => undefined);
      }, TEAM_QUEUE_RETRY_MS);
      teamStore.queueRetry.unref?.();
    }
    return null;
  }
  const dynamic = await getTeamDynamic();
  // The settings once more, as the last awaits: a limit the owner lowered
  // while this pass waited above holds for what it starts below.
  homes = await multiFolderHomes();
  perProject = await getTeamsPerProject();
  limit = await teamsAtOnceNow();
  // Looked at again after the awaits, and launched in the same synchronous
  // step: two settles racing here must not start two teams for one turn. A
  // launched team is live at once, so the next look counts it.
  let first: TeamView | null = null;
  for (;;) {
    let next: { board: TeamBoard; copy: boolean } | null = null;
    for (const q of queuedBoards()) {
      const turn = teamTurn(q, limit, perProject, homes);
      if ("copy" in turn) {
        next = { board: q, copy: turn.copy };
        break;
      }
    }
    if (!next) return first;
    next.board.dynamic = dynamic;
    if (next.copy) next.board.copyOf = next.board.directory;
    setTeamStatus(next.board, SYSTEM, "planning", "Its turn in the queue came");
    saveBoard(next.board);
    launchTeam(next.board);
    first ??= snapshot(next.board);
  }
}

/**
 * Take a team out of the queue before it starts — the OWNER's gesture alone
 * (the stop route lets only the owner's session reach it; the MCP bearer may
 * queue a team and read the queue, never cancel). A team no longer queued is
 * answered as it is.
 */
export function cancelQueuedTeam(id: string): TeamView {
  const board = live.get(id)?.board ?? loadBoard(id);
  if (!board) throw new CodingAgentError("not_found", "There is no coding team with that id.");
  if (board.status !== "queued") return snapshot(board);
  setTeamStatus(board, OWNER, "stopped", "Canceled by the owner before it started");
  saveBoard(board);
  return snapshot(board);
}

/** Stop a team: the owner's gesture. The worker in flight is stopped too. */
export function stopTeam(id: string): TeamView {
  const team = live.get(id);
  if (!team) {
    const board = loadBoard(id);
    if (!board) throw new CodingAgentError("not_found", "There is no coding team with that id.");
    if (isSettledStatus(board.status)) {
      // Waiting at its cap: the owner's Stop takes it from the assistant.
      leaveTeamToOwner(id);
      return snapshot(loadBoard(id) ?? board);
    }
    // The boot sweep is closing it: the workers it is waiting for are
    // stopped — the owner's gesture — and the sweep settles it `stopped`
    // once they are, after their work is harvested (`closeOrphanedTeam`).
    const sweep = sweeping.get(id);
    if (sweep) {
      sweep.stopRequested = true;
      supersedeDecisions({ teamId: id });
      for (const ref of board.runs) {
        const run = getRun(ref.id);
        if (run && !isSettled(run.status)) {
          try { stopRun(ref.id); } catch { /* already settled */ }
        }
      }
      return snapshot(board);
    }
    // Nothing is running: taking it out of the queue is the owner's (cancelQueuedTeam).
    if (board.status === "queued") {
      throw new CodingAgentError("invalid", "That team is queued and has not started. Only the owner can cancel a queued team, from the Coding Agent app.");
    }
    // A team from before a restart: settle it now.
    setTeamStatus(board, SYSTEM, "failed", "The web server restarted while the team was working.");
    saveBoard(board);
    return snapshot(board);
  }
  // Stopped by the fix-round cap and still winding down: the owner's Stop makes
  // it the owner's stop, which nothing reopens and no inbox entry asks about.
  if (team.board.status === "stopped" && team.board.fixCap) {
    team.board.fixCap = null;
    setTeamStatus(team.board, OWNER, "stopped", "Stopped by the owner");
    saveBoard(team.board);
  }
  team.stopRequested = true;
  // The owner's stop: nothing of the team waits on them any more.
  supersedeDecisions({ teamId: id });
  for (const runId of team.currentRunIds) {
    try { stopRun(runId); } catch { /* already settled */ }
  }
  if (!isSettledStatus(team.board.status)) {
    setTeamStatus(team.board, OWNER, "stopped", "Stopped by the owner");
    saveBoard(team.board);
  }
  return snapshot(team.board);
}

export function getTeam(id: string): TeamView | null {
  if (!TEAM_ID_RE.test(id)) return null;
  const team = live.get(id);
  if (team) return snapshot(team.board);
  const board = loadBoard(id);
  if (!board) return null;
  return snapshot(settleOrphan(board));
}

/**
 * The team as `getTeam` answers it, once it has settled or `timeoutMs`
 * (capped at `MAX_WAIT_MS`) has passed — what `GET ?id=&wait=` and the
 * assistant's `coding_team_status` `wait_seconds` block on instead of polling.
 * A team that is not at work in this process (queued, or settled) is
 * answered at once.
 */
export async function waitForTeam(id: string, timeoutMs: number): Promise<TeamView | null> {
  const team = TEAM_ID_RE.test(id) ? live.get(id) : undefined;
  const ms = Math.max(0, Math.min(timeoutMs, MAX_WAIT_MS));
  if (team && ms > 0) await Promise.race([team.done, sleep(ms)]);
  return getTeam(id);
}

/**
 * The newest `limit` teams, and every one not settled (queued or at work)
 * past them: any number may wait, and the teams at work are older than the
 * ones queued behind them (TASK-4006). The queued ones are not counted, so they
 * push nothing out. `helped`: every team the assistant helped instead, however old.
 */
export function listTeams(limit = 20, helped = false): TeamView[] {
  const boards = listBoards();
  // The queue's order once per list, from the boards already read — not one
  // directory scan per queued team.
  const queue = boards.filter((b) => b.status === "queued").sort((a, b) => a.createdAt - b.createdAt).map((b) => b.id);
  let room = limit;
  return boards.filter((b) => (helped ? b.helpRounds?.length : (b.status !== "queued" && room-- > 0) || !isSettledStatus(b.status))).map((b) => live.get(b.id)?.board ?? settleOrphan(b)).map((b) => snapshot(b, queue));
}

/** The team a run belongs to, for the run page's chip. */
export function teamOfRun(run: Pick<CodingRun, "team">): TeamView | null {
  return run.team ? getTeam(run.team.id) : null;
}

// ─── The decision inbox's answers ────────────────────────────────────────────

/**
 * Bring a SETTLED team back to work — the owner's answer in the decision inbox
 * (`answerTeamDecision`): `prepare` puts on the board what the answer changes,
 * then the board is driven on from where it is, as after a restart
 * (`launchTeam(board, true)`), its status line saying why. Refused for a team
 * at work (it is never launched twice), one the owner stopped — one the
 * fix-round cap stopped only on the answer to that stop (`fixCapAnswer`) —, one that ran as
 * a single run (that run is the one to resume), while the coding agent is
 * switched off, and while another team holds its turn (`teamTurn`) — answer
 * again once that one has finished.
 */
export async function reopenTeam(id: string, why: string, prepare?: (board: TeamBoard, bus: TeamBus) => void, fixCapAnswer = false): Promise<TeamView> {
  if (!TEAM_ID_RE.test(id)) throw new CodingAgentError("not_found", "There is no coding team with that id.");
  if (!(await isCodingAgentEnabled())) {
    throw new CodingAgentError("disabled", "The coding agent is switched off. Turn it on in the Coding Agent app first.");
  }
  const homes = await multiFolderHomes().catch(() => new Map<string, string[]>());
  const perProject = await getTeamsPerProject();
  const limit = await teamsAtOnceNow();
  // From the look to the launch in one synchronous step: two answers racing
  // here cannot both find the team settled.
  if (live.has(id) || sweeping.has(id)) throw new CodingAgentError("busy", `Team ${id} is already at work.`);
  const board = loadBoard(id);
  if (!board) throw new CodingAgentError("not_found", "There is no coding team with that id.");
  if (board.status === "stopped" && !(fixCapAnswer && board.fixCap)) {
    throw new CodingAgentError("invalid", board.fixCap
      ? `Team ${id} stopped at the fix-round cap; only the answer to that stop brings it back.`
      : `The owner stopped team ${id}, and a team the owner stopped stays stopped.`);
  }
  if (!isSettledStatus(board.status)) throw new CodingAgentError("busy", `Team ${id} is ${board.status}, not finished.`);
  if (board.singleRun) throw new CodingAgentError("invalid", `Team ${id} ran as one ordinary run; work on from that run instead.`);
  const turn = teamTurn(board, limit, perProject, homes);
  // A team in the project folder itself cannot share it with another at work.
  if ("wait" in turn || (turn.copy && !board.copyOf)) {
    throw new CodingAgentError("busy", `${"wait" in turn ? turn.wait : "Another team works in its project folder"}; answer again once it has.`);
  }
  // What the answer changes, and the return to work below, in ONE write:
  // the board is saved once, before the launch. A write that fails leaves
  // the board on disk as it was — its stop, cap and all — to answer again.
  prepare?.(board, new TeamBus(board, { persist: false }));
  // The alerts it settled with are behind the owner's answer: only new ones
  // count toward MAX_ALERTS, or it would stop again before its first worker.
  // On the board, so a restart keeps it (launchTeam).
  board.forgivenAlerts = board.alerts - (board.inputMissingAlerts ?? 0);
  board.error = null;
  board.finishedAt = null;
  board.capWake = null;
  delete board.ownerLeft;
  setTeamStatus(board, OWNER, "working", why, { capAnswer: fixCapAnswer });
  saveBoard(board);
  launchTeam(board, true, true);
  return snapshot(board);
}


/** `answerTeamDecision`'s own refusals, shared with `teamDecisionGone`: what a team's board must still say for an answer to be carried out. */
function teamPrPhaseRefusal(id: string, board: TeamBoard, phase: TeamPr["phase"]): string | null {
  return board.pr?.phase === phase ? null : `Team ${id}'s pull request no longer waits on this answer.`;
}
function teamQuestionRefusal(run: { status: CodingRun["status"] } | null, runId: string | null): string | null {
  return !run || isSettled(run.status) ? `Run ${runId ?? "?"} has finished; there is nobody left to tell.` : null;
}
function rejectedTasksAsked(board: TeamBoard, asked: readonly string[]): string[] {
  return board.tasks.filter((t) => t.status === "rejected" && (!asked.length || asked.includes(t.task_id))).map((t) => t.task_id);
}
function fixCapTask(board: TeamBoard): TeamBoard["tasks"][number] | undefined {
  const stop = board.fixCap;
  return stop?.taskId ? board.tasks.find((t) => t.task_id === stop.taskId) : undefined;
}

/**
 * Whether an open entry of a team can no longer be acted on — true only when
 * the board says so (its file is gone, or no longer shows the wait the answer
 * needs, by the checks `answerTeamDecision` makes). A team at work, an
 * unreadable board and a wait this does not know are not.
 */
export function teamDecisionGone(entry: DecisionEntry): boolean {
  const id = entry.teamId;
  if (!id || !TEAM_ID_RE.test(id)) return false;
  if (live.has(id) || sweeping.has(id)) return false;
  if (boardFileGone(id)) return true;
  const board = loadBoard(id);
  if (!board) return false;
  switch (entry.reason) {
    case "teamQuestion": {
      const run = entry.runId ? decisionRun(entry.runId) : undefined;
      return run === null || (!!run && teamQuestionRefusal(run, entry.runId) !== null);
    }
    case "teamPrGreen": return teamPrPhaseRefusal(id, board, "green") !== null;
    case "teamPrLeftOpen": return teamPrPhaseRefusal(id, board, "left_open") !== null;
    case "teamCiRoundsOut": return teamPrPhaseRefusal(id, board, "failed") !== null;
    case "teamTaskRejected": return rejectedTasksAsked(board, String(entry.params.taskIds ?? "").split("/").filter(Boolean)).length === 0;
    case "teamFixRoundsOut": return !board.fixCap || !fixCapTask(board);
    default: return false;
  }
}
/**
 * The answer to one of a team's inbox entries (coding-decision-effects.ts):
 *  - teamQuestion, reply: the words go to the run that asked, as a message;
 *  - teamPrGreen, mergeNow: the pull request merged (`mergeTeamPr`);
 *  - teamPrLeftOpen, checkAgain: the team watches its pull request again;
 *  - teamCiRoundsOut, anotherRound: one more round of fixes, then the watch;
 *  - teamTaskRejected, tryAgain: those tasks offered once more and worked;
 *  - teamFixRoundsOut, anotherRound: the task the cap stopped the team on
 *    offered once more, the team back at work.
 * An answer that offers a task again IS one more fix round for it
 * (`grantFixRound`): the cap does not refuse what the owner just asked for.
 * `leave` never reaches here. A refusal throws or answers `ok: false`, and
 * the entry is open to be answered again. `help`: it is the assistant's help
 * (`helpTeam`), with as many rounds as it gives and the round to keep.
 */
export async function answerTeamDecision(entry: DecisionEntry, revision: number | null = null, help?: { rounds: number; round: Parameters<typeof addHelpRound>[1] }): Promise<{ ok: boolean; detail: string | null }> {
  const id = entry.teamId;
  const choice = entry.answer?.choiceId;
  if (!id || !choice) return { ok: false, detail: "The decision names no coding team." };
  const answerer = help ? "the assistant" : decisionAnswererName(entry.answer);
  const giver = answerer === "the owner" ? "The owner" : help ? "The assistant" : answerer;
  const more = help?.rounds ?? 1;
  const moreRounds = `${more === 1 ? "one more" : `${more} more`} fix round${more === 1 ? "" : "s"}`;
  const reopen: typeof reopenTeam = (team, why, prepare, capped) => reopenTeam(team, why, (board, bus) => {
    // The board as it is now: the owner's Stop or "Leave it to me" while the help was prepared took the ask off it.
    if (help && !board.capWake) throw new CodingAgentError("busy", `The owner kept team ${id} for themselves meanwhile. Go on with it only when the user asks for that in a new message.`);
    prepare?.(board, bus);
    if (help) board.helpRounds = addHelpRound(board.helpRounds, help.round);
  }, capped);
  /** A rejected task offered again by this answer, with as many tries as it gives. */
  const offerAgain = (board: TeamBoard, bus: TeamBus, taskId: string) => {
    bus.send(OWNER, { type: "owner_reopen", task_id: taskId, by: answerer });
    const task = board.tasks.find((t) => t.task_id === taskId);
    if (task && more > 1) task.ownerReoffers = (task.ownerReoffers ?? 0) + more - 1;
  };
  const pr = (board: TeamBoard, phase: TeamPr["phase"]): TeamPr => {
    const refused = teamPrPhaseRefusal(id, board, phase);
    if (refused || !board.pr) throw new CodingAgentError("invalid", refused ?? "");
    return board.pr;
  };
  switch (`${entry.reason}:${choice}`) {
    case "teamQuestion:reply": {
      const run = entry.runId ? getRun(entry.runId) : null;
      const finished = teamQuestionRefusal(run, entry.runId);
      if (!run || finished) return { ok: false, detail: finished };
      const message = decisionMessageForRun(entry);
      if (!message) return { ok: false, detail: "There is nothing to tell the run." };
      // Overtaken by a message to the run after this answer was claimed (tellRun's rule).
      if (revision !== null && runMessageRevision(run.id) !== revision) return overtakenReply(run.id);
      // The answer to this entry alone: the run's other open questions stay open.
      const sent = queueRunMessage(run.id, message, { answersDecision: true, fromAssistant: entry.answer?.by === "assistant" });
      return { ok: true, detail: sent.delivered ? `Sent to run ${run.id}.` : `Queued for run ${run.id}; it reads it when its current turn ends.` };
    }
    case "teamPrGreen:mergeNow":
      return mergeTeamPr(id, answerer);
    case "teamPrLeftOpen:checkAgain":
      // Watch only: nothing local to send, and the branch on GitHub may be newer.
      await reopenTeam(id, `Watching its pull request again, on ${answerer}'s answer`, (board) => { board.pr = { ...pr(board, "left_open"), watchOnly: true, rearmedByAnswer: true }; });
      return { ok: true, detail: `Team ${id} is watching its pull request again.` };
    case "teamCiRoundsOut:anotherRound":
      await reopen(id, `${more === 1 ? "One more round" : `${more} more rounds`} of fixes for its pull request, on ${answerer}'s answer`, (board, bus) => {
        const open = pr(board, "failed");
        // The tasks the failure points at get their round from the cap too.
        for (const task of ciSuspects(board.tasks, open.failure?.files ?? [])) grantFixRound(board, task, task.rejections, more);
        const cap = Math.max(open.maxCiRounds ?? MAX_TEAM_CI_ROUNDS, open.ciRounds + more);
        bus.send(SYSTEM, { type: "pr", pr: { ...open, maxCiRounds: cap, rearmedByAnswer: true }, note: `${giver} gave pull request #${open.number} ${more === 1 ? "one more round" : `${more} more rounds`} of fixes (${cap} in all).` });
      });
      return { ok: true, detail: `Team ${id} has one more round for its pull request.` };
    case "teamTaskRejected:tryAgain": {
      const asked = String(entry.params.taskIds ?? "").split("/").filter(Boolean);
      let offered: string[] = [];
      await reopen(id, `Offering its rejected tasks once more, on ${answerer}'s answer`, (board, bus) => {
        offered = rejectedTasksAsked(board, asked);
        if (!offered.length) throw new CodingAgentError("invalid", `Team ${id} has no rejected task left to offer again.`);
        for (const taskId of offered) {
          const task = board.tasks.find((t) => t.task_id === taskId);
          if (task) grantFixRound(board, task, task.rejections, more);
          offerAgain(board, bus, taskId);
        }
      });
      return { ok: true, detail: `Team ${id} is back at work on ${offered.join(", ")}.` };
    }
    case "teamFixRoundsOut:anotherRound": {
      let taskId = "";
      let cap = 0;
      await reopen(id, `${moreRounds[0].toUpperCase()}${moreRounds.slice(1)}, on ${answerer}'s answer`, (board, bus) => {
        const stop = board.fixCap;
        const task = fixCapTask(board);
        if (!stop || !task) throw new CodingAgentError("invalid", `Team ${id} no longer waits at the fix-round cap.`);
        taskId = task.task_id;
        // The stop's own count: a reviewer's refused rejection is on the task's too.
        grantFixRound(board, task, stop.rounds, more);
        cap = task.fixRoundCap ?? stop.rounds + 1;
        board.fixCap = null;
        // Its pull request's next merge is bound to the head its checks read, as the other answers' are.
        if (board.pr) board.pr = { ...board.pr, rearmedByAnswer: true };
        bus.send(SYSTEM, { type: "note", task_id: taskId, text: `${giver} gave task ${taskId} ${moreRounds} (${cap} in all).` });
        // Offered again the way it was refused: a rejected task by the owner's
        // reopen, a final review's findings by their re-offer. A failing check
        // needs nothing here — the team reads its pull request again.
        if (task.status === "rejected") offerAgain(board, bus, taskId);
        else if (task.status === "complete" && board.finalReview?.verdict === "rejected") {
          bus.send(SYSTEM, { type: "final_reopen", task_id: taskId, notes: finalFixNotes(board.finalReview.notes) });
        }
      }, true);
      return { ok: true, detail: `Team ${id} is back at work: task ${taskId} has ${moreRounds} (${cap} in all).` };
    }
    default:
      return { ok: false, detail: `"${choice}" does nothing for this decision.` };
  }
}

/**
 * Merge a settled team's GREEN pull request on the owner's answer — read
 * fresh from GitHub first, and under the box's own merge rules whoever asks:
 * never into a protected base, never over a hold label, a check that is not
 * green, a conflict or a draft (`decideMerge`). Recorded the way the team's
 * own merge is.
 */
async function mergeTeamPr(id: string, answerer: string): Promise<{ ok: boolean; detail: string | null }> {
  if (live.has(id) || sweeping.has(id)) return { ok: false, detail: `Team ${id} is at work again; its pull request is its own to merge.` };
  const board = loadBoard(id);
  const pr = board?.pr;
  if (!board || !pr) return { ok: false, detail: `Team ${id} has no pull request.` };
  if (pr.phase === "merged") return { ok: true, detail: `Pull request #${pr.number} is already merged.` };
  if (pr.phase !== "green") return { ok: false, detail: `Pull request #${pr.number} is no longer green on the team's board.` };
  // Its base NOW (a retarget moves it) and its head commit, read BEFORE its
  // checks: the merge is bound to that commit (the REST merge carries its
  // `sha`), so a push after this read is refused by GitHub rather than merged unchecked.
  const facts = await readAutoMergeFacts(board.directory, pr.number);
  if ("error" in facts) return { ok: false, detail: `The pull request could not be read from GitHub: ${facts.error}` };
  const protectedBase = (base: string | null | undefined) => (isProtectedMergeBase(base) ? base : null);
  const early = facts.state !== "MERGED" ? protectedBase(facts.base ?? pr.base) : null;
  if (early) return { ok: false, detail: `ClawBox never merges into ${early}. Merge it yourself on GitHub.` };
  // The checks with the commit they were read on, in one response.
  const read = await readPullRequestAtHead(board.directory, pr.number);
  if ("error" in read) return { ok: false, detail: `The pull request could not be read from GitHub: ${read.error}` };
  if (read.state !== "MERGED") {
    // The base the checks read names — the latest one seen — refuses too.
    const latest = protectedBase(read.base);
    if (latest) return { ok: false, detail: `ClawBox never merges into ${latest}. Merge it yourself on GitHub.` };
    const verdict = decideMerge({ snapshot: read, waitedMs: 0, reviewOk: true, sinceReadyMs: null });
    if (verdict.action === "block") return { ok: false, detail: verdict.detail };
    if (verdict.action === "ready") return { ok: false, detail: "The pull request is a draft again, so ClawBox leaves it to you." };
    if (verdict.action === "wait") return { ok: false, detail: "GitHub has not finished with the pull request yet — a check or its merge check is still pending. Answer again in a minute." };
    if (!facts.headSha) return { ok: false, detail: "GitHub did not say which commit the pull request is at, so it was not merged." };
    // The checks must be the merged commit's: the head their own response names.
    if (read.headSha !== facts.headSha) return { ok: false, detail: `Pull request #${pr.number} moved while it was being checked, so it was not merged. Answer again.` };
    const merged = await mergePullRequest(board.directory, pr.number, facts.headSha);
    if (!merged.ok) return { ok: false, detail: merged.detail };
  }
  // Read again: the `gh` calls above took their time.
  const now = live.get(id)?.board ?? loadBoard(id);
  if (now?.pr && now.pr.phase !== "merged") {
    (live.get(id)?.bus ?? new TeamBus(now)).send(SYSTEM, { type: "pr", pr: { ...now.pr, phase: "merged" }, note: read.state === "MERGED" ? `Pull request #${pr.number} was already merged on GitHub.` : `Merged pull request #${pr.number} on ${answerer}'s answer: every check green.` });
  }
  return { ok: true, detail: `Pull request #${pr.number} is merged.` };
}

// ─── The closing sweep (boot) ────────────────────────────────────────────────

const RESTARTED = "The web server restarted while the team was working.";
/** How long the sweep waits for a member run that is still going: the run's own idle timeout, which is what bounds a live run. */
let sweepWaitMs = RUN_IDLE_TIMEOUT_MS;
export function _setSweepWaitForTests(ms: number): void {
  sweepWaitMs = ms;
}

/**
 * Close every team the web server restarted under — at boot, after
 * `reconcileAfterRestart` has said which runs survived in their scopes and
 * before the queue pump (src/instrumentation.ts), one board at a time: the
 * board counts as a team at work through it, since a worker of it may still be
 * running. Four of twenty-four boards failed on a restart while their workers
 * went on in their scopes (one for 53 minutes after its team "failed"), and
 * their worktrees were stranded with the work in them. Each board, in turn
 * (`closeOrphanedTeam`): wait for its members that are still going — bounded
 * by the run idle timeout, never a stop; harvest and merge each finished
 * worker's branch into the team branch with the ordinary helpers (a merge
 * git cannot do alone is aborted, never guessed at); remove the worktrees of
 * settled runs, their branches kept; then settle `failed` with an error that
 * names the branches holding the work, and send the ONE team notice. The
 * team does not resume — re-entering `runTeam` mid-phase is a larger change
 * (plan, section 6). Never throws: a board the sweep could not read or close
 * is still settled, so nothing is left "working" with nobody working.
 */
export async function closeOrphanedTeams(only?: readonly string[]): Promise<number> {
  const orphans = orphanBoards().filter((b) => !only || only.includes(b.id));
  if (!orphans.length) return 0;
  // Claimed together before any is waited on: a read of the second board
  // while the first's workers are awaited must not settle it under the sweep.
  // A claim the boot hook already made is kept, with the owner's Stop on it.
  for (const b of orphans) if (!sweeping.has(b.id)) sweeping.set(b.id, { stopRequested: false });
  let closed = 0;
  try {
    for (const board of orphans) {
      try {
        await closeOrphanedTeam(board, sweeping.get(board.id) ?? { stopRequested: false });
        closed += 1;
      } catch (err) {
        console.error(`[coding-team] could not close ${board.id} after the restart:`, err instanceof Error ? err.message : err);
        const now = loadBoard(board.id);
        if (now && !isSettledStatus(now.status)) {
          // The owner's stop while the sweep closed it stands, as in closeOrphanedTeam.
          if (sweeping.get(board.id)?.stopRequested) setTeamStatus(now, OWNER, "stopped", "Stopped by the owner");
          else setTeamStatus(now, SYSTEM, "failed", `${RESTARTED} Its worktrees could not be closed: ${firstLine(err instanceof Error ? err.message : String(err), 300)}`);
          saveBoard(now);
          announceTeamSettled(now);
        }
      } finally {
        sweeping.delete(board.id);
      }
    }
  } finally {
    for (const b of orphans) sweeping.delete(b.id);
  }
  return closed;
}

/** Every board the last web server left at work, oldest first: not settled, not queued, and not driven by this process. */
function orphanBoards(): TeamBoard[] {
  return listBoards()
    .filter((b) => !isSettledStatus(b.status) && b.status !== "queued" && !live.has(b.id))
    .sort((a, b) => a.createdAt - b.createdAt);
}

// ─── Picking a team back up (boot) ───────────────────────────────────────────

/**
 * Claim every board the last web server left at work — SYNCHRONOUSLY, from
 * the boot hook, before the runs are reconciled (src/instrumentation.ts). The
 * reconciliation awaits systemd, and a read meanwhile (`settleOrphan`, behind
 * every poll of the app) settled such a board failed before anything could
 * pick it up. Claimed, it is read as it stands and holds the box
 * (`activeTeamId`) until `resumeOrphanedTeams` takes it over. Answers the ids.
 */
export function claimOrphanedTeams(): string[] {
  const orphans = orphanBoards();
  for (const b of orphans) if (!sweeping.has(b.id)) sweeping.set(b.id, { stopRequested: false });
  return orphans.map((b) => b.id);
}

/**
 * Pick back up the teams the web server restarted under — at boot, after
 * `reconcileAfterRestart` has reattached the member runs that survived in
 * their scopes, and before the queue pump. Each board goes on where it was
 * (`continueTeam`), oldest first: its planner, its single run, or its workers
 * and reviewers taken back, and the rest of its plan worked as if nothing had
 * happened. A team used to be failed here ("The web server restarted while the
 * team was working") while its workers finished in their scopes and nothing
 * took their work back. A restart is not a start: every team that was working
 * goes on, whatever the owner's teams at once now say (they apply to the next
 * start). A board the owner stopped while it was claimed — and one in the
 * same folder itself as a board already taken on, which no box starts — is
 * closed the old way (`closeOrphanedTeams`). Answers how many boards it took on.
 */
export async function resumeOrphanedTeams(): Promise<number> {
  const orphans = orphanBoards();
  if (!orphans.length) return 0;
  const toClose: string[] = [];
  let resumed = 0;
  try {
    // A store that cannot be read compares team folders alone, as before the lists.
    const homes = await multiFolderHomes().catch(() => new Map<string, string[]>());
    for (const board of orphans) {
      const clash = !board.copyOf && orphans.some((o) => o !== board && live.has(o.id) && !o.copyOf && sameProject(teamFolders(o, homes), teamFolders(board, homes)));
      if (clash || sweeping.get(board.id)?.stopRequested) {
        toClose.push(board.id);
        continue;
      }
      // Live before the claim goes, so no read in between finds it neither.
      launchTeam(board, true);
      sweeping.delete(board.id);
      resumed += 1;
    }
  } catch (err) {
    // A board that could not be picked up is closed like the rest: a claim
    // left behind would hold the box, and the queue, until the next restart.
    console.error("[coding-team] could not pick a team back up after the restart:", err instanceof Error ? err.message : err);
    for (const b of orphans) if (!live.has(b.id) && !toClose.includes(b.id)) toClose.push(b.id);
  }
  return resumed + (toClose.length ? await closeOrphanedTeams(toClose) : 0);
}

/**
 * A board the last web server left at work, driven on from where it is: still
 * planning (with the planner it started, if any), a single run (taken back),
 * or past the plan (the worker loop, every task in flight taken back —
 * `adoptTask`). The board says which; nothing is started twice.
 */
async function continueTeam(team: LiveTeam, reopened = false): Promise<void> {
  const { board, bus } = team;
  // Back at work, whatever brought it back: nothing in the decision inbox
  // waits on it any more — but the alert the assistant's own help is about.
  supersedeDecisions({ teamId: board.id, keepAlert: board.helpRounds?.at(-1)?.outcome === "working" });
  const going = board.runs.map((r) => r.id).filter((id) => {
    const run = getRun(id);
    return run !== null && !isSettled(run.status);
  });
  // Reopened, its status line says why (`reopenTeam`).
  if (!reopened) bus.send(SYSTEM, { type: "note", text: `${RESTARTED} It goes on from where it was${going.length ? `; ${going.join(", ")} kept working in their own scopes` : ""}.` });
  if (!board.tasks.length) return runTeam(team, board.source, { phase: "plan", plannerRunId: board.plannerRunId });
  if (board.singleRun) {
    let run: string | null = null;
    for (let i = board.runs.length - 1; i >= 0 && !run; i--) if (board.runs[i].role === "worker") run = board.runs[i].id;
    return runAsSingleRun(team, board.tasks.filter((t) => t.status !== "retired"), board.source, null, run);
  }
  return runTeam(team, board.source, { phase: "work" });
}

/** Where a task's shell reviewer worked: under the longer name when an earlier team's folder had the plain one (addWorkerWorktree). */
function reviewCheckoutPath(board: TeamBoard, task: TeamTask): string {
  const plain = path.join(board.directory, WORKTREES_DIR, `review-${task.task_id}-${task.attempts}`);
  const own = plain + board.id.replace(/^team/, "");
  return fs.existsSync(own) ? own : plain;
}

/** One orphaned board closed — see `closeOrphanedTeams`. */
async function closeOrphanedTeam(board: TeamBoard, sweep: { stopRequested: boolean }): Promise<void> {
  const bus = new TeamBus(board);
  bus.send(SYSTEM, { type: "note", text: `${RESTARTED} Closing it: finished work is merged, the rest stays on its branches.` });

  // (1) The members still going, in their own scopes: waited for, never killed.
  const unsettled = await awaitMembers(board, bus);

  // (2) and (3) Each worker's worktree, from the board's own record of it.
  const merged: string[] = [];
  const kept: string[] = [];
  const leftInPlace: string[] = [];
  if (board.branch) {
    for (const task of board.tasks) {
      if (!task.worktree || !task.branch) continue;
      const runId = workerRunOf(board, task.task_id);
      if (runId && unsettled.has(runId)) {
        // Its run is still going: nothing of it is touched.
        leftInPlace.push(`${task.branch} (${runId}, still running)`);
        continue;
      }
      if (!fs.existsSync(task.worktree)) continue;
      const run = runId ? getRun(runId) : null;
      // A worker on a CODING MACHINE: what it committed there comes home onto
      // its branch first, as at its own end (finishWorker). Work that could not
      // be brought back is never merged by guess: its branch stays unmerged.
      const remoteAt = placedMachineFrom(run?.machine);
      let cameBack = true;
      if (run && remoteAt) {
        const closed = await closeOnMachine(board, remoteAt, { path: task.worktree, branch: task.branch }, {
          bringBack: true,
          message: buildCommitMessage({ runId: run.id, task: run.task, summary: run.summary }),
          runIds: [run.id],
        });
        cameBack = closed.reached && closed.detail === null;
        if (closed.commits > 0 || closed.detail) {
          const came = closed.commits > 0 ? `${closed.commits} commit${closed.commits === 1 ? "" : "s"} came back onto ${task.branch}` : "no commit came back";
          bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id} ran on ${remoteAt.name}: ${came}${closed.detail ? ` (${closed.detail})` : ""}.` });
        }
      }
      const harvested = await harvestWorktree(task.worktree, buildCommitMessage({ runId: runId ?? board.id, task: task.task_description, summary: run?.summary ?? null }));
      if (!harvested.ok) {
        bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Could not commit what ${runId ?? "the worker"} left in its worktree: ${firstLine(harvested.detail, 200)}` });
      } else if (harvested.files.length) {
        const n = harvested.files.length;
        bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Committed ${n} uncommitted file(s) ${runId ?? "the worker"} left behind on ${task.branch}: ${harvested.files.slice(0, 5).join(", ")}${n > 5 ? ", …" : ""}` });
      }
      // Passed over unread (CodingRun.outputUnread), as in finishWork: a commit
      // on a detached HEAD goes with the worktree, so it is brought onto the
      // worker's branch first; what cannot be brought there keeps the folder.
      const brought = harvested.ok && run?.outputUnread === true ? await adoptOwnBranchWork(task.worktree, task.branch) : harvested;
      const ahead = await changedFiles(board.directory, task.branch);
      if (run?.status === "completed" && run.outputUnread === true && ahead.length) {
        // Finished, but the rest of its output was passed over unread after a
        // restart (CodingRun.outputUnread): its work is not merged on trust.
        kept.push(task.branch);
        bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `${runId}'s output could not be read after a restart, so ${task.branch} was not merged into ${board.branch}.` });
      } else if (run?.status === "completed" && harvested.ok && cameBack && ahead.length) {
        const result = await mergeWorkerBranch(board.directory, task.branch, `Coding team ${board.id}: ${task.task_id} — ${firstLine(task.task_description, 72)}`);
        if (result.ok) {
          if (result.merged) merged.push(task.branch);
          bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: result.merged ? `Merged ${task.branch} into ${board.branch} (${runId}).` : `${task.branch} added nothing to ${board.branch}.` });
        } else {
          kept.push(task.branch);
          bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `${result.conflict ? "Merge conflict" : "Merge failed"} for ${task.branch}, left unmerged: ${firstLine(result.detail, 200)}` });
        }
      } else if (ahead.length) {
        // Unfinished, or a run that ended any other way: its work is on its
        // branch for the owner to judge, never merged by guess.
        kept.push(task.branch);
      }
      if (!brought.ok) {
        // What could not be committed, or not brought onto its branch, is in
        // this folder alone, so the folder stays, whatever became of its run.
        leftInPlace.push(`${task.worktree} (${runId ?? "the worker"}, ${harvested.ok ? `not on ${task.branch}` : "not committed"}: ${firstLine(brought.detail, 200)})`);
        continue;
      }
      await removeWorktree(board.directory, task.worktree);
    }
    // A task's shell reviewer worked in a throwaway checkout of the team
    // branch: the folder goes once its run has settled; the branch stays.
    for (const task of board.tasks) {
      if (!task.reviewRunId) continue;
      // Its re-ask, cast after it for the same task, worked in the same workspace (adoptReview).
      const first = board.runs.findIndex((r) => r.id === task.reviewRunId);
      const runIds = [task.reviewRunId, ...board.runs.slice(first + 1).filter((r) => first >= 0 && r.role === "reviewer" && r.taskId === task.task_id).map((r) => r.id)];
      if (runIds.some((id) => unsettled.has(id))) continue;
      const checkout = reviewCheckoutPath(board, task);
      if (!fs.existsSync(checkout)) continue;
      // A review on a CODING MACHINE: its workspace there goes too, and the machine is let go.
      const reviewedOn = placedMachineFrom(getRun(task.reviewRunId)?.machine);
      if (reviewedOn) await closeOnMachine(board, reviewedOn, { path: checkout }, { bringBack: false, runIds });
      await removeWorktree(board.directory, checkout);
    }
  }

  // (4) Settled, with the branches named — unless the owner settled it meanwhile.
  const now = loadBoard(board.id);
  if (now && isSettledStatus(now.status)) return;
  const branches = [
    merged.length ? `Finished work was merged into ${board.branch}: ${merged.join(", ")}.` : null,
    kept.length ? `Unmerged work is on ${kept.join(", ")}.` : null,
    leftInPlace.length ? `Left in place: ${leftInPlace.join(", ")}.` : null,
  ].filter((w): w is string => w !== null);
  // On the log whichever way it settles: a stop keeps no `error`.
  if (branches.length) bus.send(SYSTEM, { type: "note", text: branches.join(" ") });
  if (sweep.stopRequested) setTeamStatus(board, OWNER, "stopped", "Stopped by the owner");
  else setTeamStatus(board, SYSTEM, "failed", [RESTARTED, ...branches].join(" "));
  saveBoard(board);
  announceTeamSettled(board);
}

/**
 * Wait for the board's member runs that have not settled — reattached to
 * their scopes by `reconcileAfterRestart`, or held — up to the run idle
 * timeout, together; what each spent goes on the cast list. Answers the ids
 * still unsettled at the deadline: those are left as they are, their
 * worktrees untouched. Never stops a run: a worker still working is work.
 */
async function awaitMembers(board: TeamBoard, bus: TeamBus): Promise<Set<string>> {
  const unsettled = new Set<string>();
  const going = board.runs.map((r) => r.id).filter((id) => {
    const run = getRun(id);
    return run !== null && !isSettled(run.status);
  });
  if (!going.length) return unsettled;
  bus.send(SYSTEM, { type: "note", text: `Waiting for ${going.join(", ")} to finish (still running in their own scopes), up to ${Math.round(sweepWaitMs / 60_000)} minutes.` });
  const deadline = Date.now() + sweepWaitMs;
  await Promise.all(going.map(async (id) => {
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) {
        unsettled.add(id);
        return;
      }
      const run = await waitForRun(id, Math.min(WAIT_SLICE_MS, left));
      if (!run || isSettled(run.status)) {
        noteTokens(board, run);
        return;
      }
      // waitForRun answers at once for a run that is not running: a held one
      // (paused) is looked at again in a moment rather than spun on.
      if (!isLive(run.status)) await sleep(HELD_POLL_MS);
    }
  }));
  return unsettled;
}

/** The run of a task's current attempt: the last worker on the cast list with that task. */
function workerRunOf(board: TeamBoard, taskId: string): string | null {
  for (let i = board.runs.length - 1; i >= 0; i--) {
    const ref = board.runs[i];
    if (ref.role === "worker" && ref.taskId === taskId) return ref.id;
  }
  return null;
}

// ─── Team messages (coding-team-messages.ts) ─────────────────────────────────

/** How long the assistant's chat gets to take a message; the MCP client waits longer. */
export const OWNER_AGENT_TIMEOUT_MS = 10_000;

export interface TeamMessageInput {
  teamId: unknown;
  fromRunId: unknown;
  /** The role the sending run's environment claims; checked against the board. */
  role: unknown;
  to: unknown;
  toRunId?: unknown;
  text: unknown;
}

export interface TeamMessageSent {
  to: TeamMessageTarget;
  toRunId: string | null;
  /**
   * sibling: true when the receiving harness has it in this turn, false when
   * it is queued for that run's next turn. lead: true. owner_agent: false
   * when the assistant could not be reached and the owner was asked instead.
   */
  delivered: boolean;
  /** owner_agent: the chat session it was posted into. */
  sessionKey?: string;
  at: number;
  /** Messages the sending run may still send. */
  left: number;
}

/**
 * A run of a live team says something to a sibling, to the lead or to the
 * box's main agent — `POST /setup-api/coding-agent/team/message`, reached
 * from the run's own MCP server (`team_message`).
 *
 * The sender is checked against the BOARD, not believed: it must be on the
 * cast list in the role it claims, its record must say the same team and role,
 * and it must be running. A run speaks only as itself — the rule the bus holds
 * a worker's status update to — and the variables its MCP server was started
 * with are its name, not a pass.
 *
 * Every refusal of the SENDER's (the text, the claim, the target, the caps) is
 * logged on the board as an alert through the bus, like any message the bus
 * would not take, and throws a TeamMessageError with its code. A sibling that
 * had already finished (SETTLED — a late answer racing its end) is logged as a
 * note and counted as undelivered, never an alert, and throws too. A message the
 * BOX could not hand on (no chat session, the Hermes edition, a gateway that
 * refused it) is logged as an undelivered message instead — never an alert —
 * and throws its code too. A delivered message is a `message` entry on the
 * board, a line on the sender's own feed, and, for a sibling, a queued message
 * on the receiver's record prefixed with who sent it. Nothing is forwarded on
 * from there: a run that receives a message is told not to answer it just to
 * acknowledge it, and the lead never answers at all.
 */
export async function sendTeamMessage(input: TeamMessageInput): Promise<TeamMessageSent> {
  const teamId = typeof input.teamId === "string" ? input.teamId.trim() : "";
  const fromRunId = typeof input.fromRunId === "string" ? input.fromRunId.trim() : "";
  const role = typeof input.role === "string" ? input.role.trim() : "";
  const to = typeof input.to === "string" ? input.to.trim() : "";
  const toRunId = typeof input.toRunId === "string" && input.toRunId.trim() ? input.toRunId.trim() : null;
  if (!TEAM_ID_RE.test(teamId) || !RUN_ID_RE.test(fromRunId)) throw new TeamMessageError("INVALID", "A team message names its team (teamId) and the run sending it (fromRunId).");
  if (!(TEAM_ROLES as readonly string[]).includes(role)) throw new TeamMessageError("INVALID", `role is one of ${TEAM_ROLES.join(", ")}.`);
  if (!(TEAM_MESSAGE_TARGETS as readonly string[]).includes(to)) throw new TeamMessageError("INVALID", `to is one of ${TEAM_MESSAGE_TARGETS.join(", ")}.`);
  const target = to as TeamMessageTarget;
  const sender = role as TeamRole;
  if (target === "sibling" && (!toRunId || !RUN_ID_RE.test(toRunId))) {
    throw new TeamMessageError("INVALID", "A message to a sibling names its run: toRunId, e.g. run-ab12cd34.");
  }

  const team = live.get(teamId);
  if (!team) {
    if (!loadBoard(teamId)) throw new TeamMessageError("NOT_FOUND", "There is no coding team with that id.");
    throw new TeamMessageError("SETTLED", `Team ${teamId} is no longer working; there is nobody left to tell.`);
  }
  const { board, bus } = team;
  if (isSettledStatus(board.status)) throw new TeamMessageError("SETTLED", `Team ${teamId} is no longer working; there is nobody left to tell.`);

  const actor: Actor = sender === "worker" ? worker(fromRunId) : sender === "planner" ? PLANNER : REVIEWER;
  const draft: TeamMessage = {
    type: "message",
    from_run_id: fromRunId,
    to: target,
    ...(target === "sibling" && toRunId ? { to_run_id: toRunId } : {}),
    text: typeof input.text === "string" ? input.text : "",
  };
  // The sender's refusals: on the board as an alert — the bus's own words for
  // a message it would not take — then the code to the caller. A sibling that
  // had already finished (SETTLED) is the bus's to log as a note instead: a
  // late answer is a race, not the sender's fault. The caller hears either way.
  const refused = (code: TeamMessageRefusal, reason: string, nextAllowedAt: number | null = null): TeamMessageError => {
    try {
      bus.refuse(actor, draft, `${code}: ${reason}`, code);
    } catch {
      // refuse() always throws once the entry is logged; the caller gets the code.
    }
    return new TeamMessageError(code, reason, nextAllowedAt);
  };

  const ref = board.runs.find((r) => r.id === fromRunId);
  const run = getRun(fromRunId);
  if (!ref || ref.role !== sender || !run || run.team?.id !== teamId || run.team.role !== sender || !isLive(run.status)) {
    throw refused("FORBIDDEN", `${fromRunId} is not a running ${sender} of team ${teamId}; a run speaks only as itself.`);
  }
  let text: string;
  try {
    text = normalizeTeamMessage(input.text);
  } catch (err) {
    if (err instanceof TeamMessageError) throw refused(err.code, err.message);
    throw err;
  }
  draft.text = text;
  if (target === "sibling") {
    if (toRunId === fromRunId) throw refused("SELF", "A run does not send a message to itself.");
    if (!board.runs.some((r) => r.id === toRunId)) throw refused("NOT_IN_TEAM", `${toRunId} is not a run of team ${teamId}. ${reachable(board, fromRunId)}`);
  }
  // The caps before the receiver's state: a message to a sibling that has
  // finished is a note that counts against them (TeamBus.refuse), so a run
  // that keeps sending there meets RATE_LIMITED — an alert — instead of
  // writing notes until the log's oldest entries fall off.
  const now = Date.now();
  const pending = team.pendingMessages.get(fromRunId) ?? 0;
  const allowance = teamMessageAllowance([...(ref.sentAt ?? []), ...Array.from({ length: pending }, () => now)], now);
  if (!allowance.ok) {
    const limited = rateLimitedError(allowance);
    throw refused("RATE_LIMITED", limited.message, limited.nextAllowedAt);
  }
  if (target === "sibling") {
    const receiver = getRun(toRunId!);
    if (!receiver || isSettled(receiver.status)) throw refused("SETTLED", `${toRunId} has finished; there is nothing left to tell it.`);
  }

  // The delivery.
  let delivered = true;
  let sessionKey: string | undefined;
  let undelivered: { code: TeamMessageRefusal; reason: string } | null = null;
  // The asking run's message count before the chat's await (runMessageRevision).
  let revisionBefore = 0;
  // How a Hermes turn ended, once it has.
  let arrived: boolean | null = null;
  team.pendingMessages.set(fromRunId, pending + 1);
  try {
    if (target === "sibling") {
      try {
        // Prefixed with the VERIFIED sender: the receiver's harness is told who
        // said it (runMessageTurn), and its page shows the same line.
        // A teammate's words leave the run's open questions to the owner open.
        delivered = queueRunMessage(toRunId!, `${teammatePrefix(sender, fromRunId)} ${text}`, { fromTeammate: true }).delivered;
      } catch (err) {
        if (err instanceof RunMessageError && err.code === "settled") throw refused("SETTLED", `${toRunId} has finished; there is nothing left to tell it.`);
        if (err instanceof RunMessageError && err.code === "queue_full") throw refused("QUEUE_FULL", `${toRunId} has not read the messages it already has; do not send it more until it has.`);
        if (err instanceof CodingAgentError && err.kind === "not_found") throw refused("NOT_IN_TEAM", `${toRunId} is not a run of team ${teamId}.`);
        throw err;
      }
    } else if (target === "owner_agent") {
      revisionBefore = runMessageRevision(fromRunId);
      const posted = await postToOwnerAgent(teamId, sender, fromRunId, text, (ok) => { arrived = ok; if (ok) noteAssistantTold(fromRunId, text); else askOwnerUndelivered(fromRunId, text); });
      if (posted.ok) sessionKey = posted.sessionKey;
      else undelivered = posted;
    }
    // The lead: the board entry below IS the delivery.
  } finally {
    const left = (team.pendingMessages.get(fromRunId) ?? 1) - 1;
    if (left > 0) team.pendingMessages.set(fromRunId, left);
    else team.pendingMessages.delete(fromRunId);
  }

  // On the board — validated, capped, persisted, audit-logged — as the run's
  // message, delivered or not. The team's alert count is not touched. Logged
  // even if the team settled while the assistant's chat was being reached:
  // the message went, and the audit trail says so.
  // Onto the board as it is NOW: the team may have settled during the chat's
  // await and an answer brought it back on a board of its own — the one this
  // bus holds would be written over that.
  const current = live.get(teamId);
  const auditBus = current ? current.bus : (() => {
    const fresh = loadBoard(teamId);
    return fresh ? new TeamBus(fresh) : bus;
  })();
  try {
    auditBus.send(actor, { ...draft, ...(undelivered ? { undelivered: undelivered.code } : {}) });
  } catch (err) {
    if (err instanceof BoardAccessError) throw new TeamMessageError("FORBIDDEN", err.message);
    throw err;
  }
  // What a run asks waits on the assistant, kept on the run until a message to
  // it answers; where the assistant could not be told, on the owner: one inbox
  // entry, whose answer goes back to this run (`answerTeamDecision`).
  // Asked again after the chat's await: a team that settled, or a run that
  // ended, meanwhile has nobody left to answer — its questions were closed.
  // …or one the owner already answered: a message to the run meanwhile closed its questions.
  const asker = getRun(fromRunId);
  const waits = target === "owner_agent" && live.get(teamId) === team && !isSettledStatus(board.status) && asker && !isSettled(asker.status) && runMessageRevision(fromRunId) === revisionBefore;
  if (undelivered) {
    if (!waits || !openDecision(teamQuestionDecision({ teamId, projectId: board.projectId, runId: fromRunId, taskId: ref.taskId, text }))) {
      throw new TeamMessageError(undelivered.code, undelivered.reason);
    }
    delivered = false;
  } else if (waits) {
    noteAssistantAsked(fromRunId, text, !!sessionKey || arrived === true);
    if (arrived === false) askOwnerUndelivered(fromRunId, text);
  }

  // …and on the sender's own feed, so its page shows what it said.
  try {
    noteTeamMessageSent(
      fromRunId,
      target === "sibling"
        ? RUNNER_STEP.teamMessageToRun(toRunId!, text)
        : target === "lead"
          ? RUNNER_STEP.teamMessageToLead(text)
          : RUNNER_STEP.teamMessageToAssistant(text),
    );
  } catch {
    // The feed is the page's copy; the board already holds the record.
  }
  return { to: target, toRunId: target === "sibling" ? toRunId : null, delivered, ...(sessionKey ? { sessionKey } : {}), at: now, left: allowance.left - 1 };
}

/**
 * The teammates a run could message right now, said in one sentence — the
 * answer a run that named the wrong one needs, since a worker only knows the
 * run ids its task text listed when it started.
 */
function reachable(board: TeamBoard, fromRunId: string): string {
  const others = board.runs.filter((r) => r.id !== fromRunId && isHeldRun(r.id));
  if (!others.length) return "No other run of the team is at work now; tell the lead instead.";
  return `Its runs at work now: ${others.map((r) => `${r.id} (${r.role}${r.taskId ? `, ${r.taskId}` : ""})`).join(", ")}.`;
}

function isHeldRun(runId: string): boolean {
  const run = getRun(runId);
  return run !== null && !isSettled(run.status);
}

/**
 * Post into the box's main agent's chat: the session the web chat is bound to,
 * on the OpenClaw gateway; on Hermes the desktop conversation, in the
 * background (`ended` says whether it arrived). Loaded lazily — the harness and the gateway link
 * are nothing the rest of the orchestrator needs.
 */
async function postToOwnerAgent(
  teamId: string,
  role: TeamRole,
  runId: string,
  text: string,
  ended: (arrived: boolean) => void,
): Promise<{ ok: true; sessionKey?: string } | { ok: false; code: TeamMessageRefusal; reason: string }> {
  const { getActiveHarness } = await import("@/lib/harness");
  if ((await getActiveHarness()) !== "openclaw") {
    tellHermesDesktop(ownerAgentMessage(teamId, role, runId, text), `${runId}'s message`, ended);
    return { ok: true };
  }
  const gateway = await import("@/lib/openclaw-gateway-ws");
  try {
    const { sessionKey } = await gateway.gatewayWsChatSendMain(ownerAgentMessage(teamId, role, runId, text), {
      idempotencyKey: randomUUID(),
      timeoutMs: OWNER_AGENT_TIMEOUT_MS,
    });
    return { ok: true, sessionKey };
  } catch (err) {
    if (err instanceof gateway.GatewayWsUnavailableError) {
      return { ok: false, code: "NO_SESSION", reason: "There is no assistant chat session to post into right now: the OpenClaw gateway is not answering. The message was not delivered." };
    }
    return { ok: false, code: "NOT_DELIVERED", reason: `The assistant's chat did not take the message: ${firstLine(err instanceof Error ? err.message : String(err), 200)}` };
  }
}

/** Tests only. */
export function _resetCodingTeamStateForTests(): void {
  live.clear();
  sweeping.clear();
  if (teamStore.queueRetry) clearTimeout(teamStore.queueRetry);
  teamStore.queueRetry = null;
}

// ─── The loop ────────────────────────────────────────────────────────────────

/**
 * The base the team whose branch this is forked from, as its board recorded
 * it: where a new team forks when it finds that branch still checked out
 * (`forkBase`), never from the branch itself.
 */
function recordedTeamBase(branch: string): string | null {
  return listBoards().find((b) => b.branch === branch)?.base ?? null;
}


/**
 * The ask for the one fresh planner run a blind plan gets (`blindPlanReason`):
 * the goal again, what the first plan said, and that this run CAN read.
 */
function blindReplanTask(goal: string, reason: string): string {
  return `${goal}\n\n---\nYour previous plan for this goal said you read no source (${reason}). In this run you have Read, Grep, Glob and read-only git: read the project — the files this goal touches — and answer the JSON plan again, with a repo map of what you actually read.`;
}

/**
 * The team's plan: the planner run (`adoptPlanner`, a planner the last web
 * server started, taken back), its answer read — and asked again while it is
 * not one — and posted on the board. Answers how many tasks the plan posted,
 * or null when the team ended (stopped, or settled with the reason).
 */
async function planTeam(team: LiveTeam, source: CodingRunSource, width: number, adoptPlanner: string | null): Promise<number | null> {
  const { board, bus } = team;
  // The owner's acceptance switch, read once for the plan: the planner is
  // asked for each task's checks only while it is on, and the tasks it posts
  // carry a record only then — off, the brief and the tasks are today's.
  const checksOn = await acceptanceSwitch();
  const brief = () => withBoxWidth(checksOn ? withPlannedChecks(PLANNER_BRIEF) : PLANNER_BRIEF, width) + givenFilesBrief(board, "planner") + (board.title ? "" : askPlanName());

  // 1. The planner: a read-only run whose final message is the plan — once
  //    the box has a slot for it. A box busy with other runs makes the team
  //    wait for one (the board says so), never fail.
  const plannerRole: RunTeam = { id: board.id, role: "planner", taskId: null };
  // A planner the last web server started is taken back (`continueTeam`):
  // still going in its scope, or settled while nobody watched.
  const adopted = adoptPlanner ? getRun(adoptPlanner) : null;
  const planner = adopted ?? await startWhenRoom(team, plannerRole, () => 0, () => startRun({
    task: board.goal,
    projectId: board.projectId,
    directory: board.directory,
    source,
    team: plannerRole,
    readOnly: true,
    extraBrief: brief(),
    effort: board.effort,
    ...givenFiles(board),
  }));
  if (!planner) return null;
  if (!adopted) {
    board.plannerRunId = planner.id;
    board.runs.push(castRef(planner, "planner", null));
    saveBoard(board);
    // A given file the box would not copy is refused to every run of the
    // team alike: said once, on the board, as a single run's start says it.
    const refused = planner.inputs?.refused ?? [];
    if (refused.length) bus.send(SYSTEM, { type: "note", text: `The device could not hand over ${refused.map((r) => `${r.name} (${r.code})`).join(", ")}, so no run of the team has ${refused.length === 1 ? "it" : "them"}.` });
  }
  const planned = await settle(team, planner.id);
  if (team.stopRequested) return null;
  if (!planned || planned.status !== "completed") {
    setTeamStatus(board, SYSTEM, "failed", `The planner did not finish: ${planned?.error ?? planned?.status ?? "no run"}.`);
    saveBoard(board);
    return null;
  }
  /**
   * A planner run's answer read as a plan — and, while it is not one, asked
   * again in that planner's session. Null when the team was stopped meanwhile.
   */
  const readPlan = async (first: string | null, firstRun: string): Promise<{ plan: PlanParse | PlanFailure; answer: string | null } | null> => {
    let answer = first;
    let plan = parsePlan(answer);
    // The planner run whose answer is being corrected: the re-ask continues ITS
    // session, which has the folder read already.
    let lastPlanner = firstRun;
    // More than one correction, because one was not enough. On the box, a planner
    // told only to "shorten" a 2835-character description answered 3013 the second
    // time and the board died with no task ever posted — twice, on two devices.
    // Each ask now carries every fault, and text over its length bound is cut
    // rather than refused (a note on the log, not an alert); the budget is
    // small because a planner that cannot answer an array in three tries is
    // not going to on the fourth, and every try is a paid run.
    for (let attempt = 2; !plan.ok && attempt <= MAX_PLANNER_ATTEMPTS; attempt++) {
      // Once more, and for the plan alone: a planner that wrote its plan as
      // prose is asked to say it as the JSON the team reads. On the record as
      // an alert, so a team that needed another ask says so.
      bus.send(SYSTEM, { type: "alert", reason: `The planner's answer was not a plan (${plan.reason}); asking once more for the JSON plan (attempt ${attempt} of ${MAX_PLANNER_ATTEMPTS}).` });
      const reask = replanTask(board.goal, answer, plan.reason);
      // In the planner's own session (`resumeRunId`): the folder is read, and
      // the ask is for the plan alone. A session the runner cannot continue (it
      // never opened one, the record is gone) is a fresh read-only run instead,
      // the way the first was — never a lost attempt.
      const fresh = { task: reask, projectId: board.projectId, directory: board.directory, source, team: plannerRole, readOnly: true as const, extraBrief: brief(), effort: board.effort, ...givenFiles(board) };
      const resumed = { task: reask, resumeRunId: lastPlanner, source, team: plannerRole, readOnly: true as const, extraBrief: brief(), effort: board.effort, ...givenFiles(board) };
      const again = await startWhenRoom(team, plannerRole, () => 0, async () => {
        try {
          return await startRun(resumed);
        } catch (err) {
          if (!(err instanceof CodingAgentError) || err.wait) throw err;
          bus.send(SYSTEM, { type: "note", text: `The planner's session (${lastPlanner}) could not be continued (${firstLine(err.message, 200)}); asking in a fresh run.` });
          return startRun(fresh);
        }
      });
      if (!again) return null;
      lastPlanner = again.id;
      board.runs.push(castRef(again, "planner", null));
      saveBoard(board);
      const replanned = await settle(team, again.id);
      if (team.stopRequested) return null;
      if (replanned?.status !== "completed") {
        // A planner run that did not finish is not a wording problem, so it is
        // not re-asked: the team fails with what actually happened to it.
        plan = { ok: false, reason: `The planner did not finish its answer: ${replanned?.error ?? replanned?.status ?? "no run"}.` };
        break;
      }
      answer = replanned.resultText ?? replanned.summary;
      plan = parsePlan(answer);
    }
    return { plan, answer };
  };
  const read = await readPlan(planned.resultText ?? planned.summary, planner.id);
  if (!read) return null;
  let { plan } = read;
  if (!plan.ok) {
    setTeamStatus(board, SYSTEM, "failed", plan.reason);
    saveBoard(board);
    return null;
  }

  // A plan written WITHOUT reading the project (`blindPlanReason`) hedges: a
  // repo map of "source not inspected" and a catch-all task naming every file,
  // which made every task overlap and the team one run that nothing checked.
  // Asked once more, in a FRESH read-only run — the first planner's session
  // believes it cannot read, and continuing it would only hear that again.
  const blind = blindPlanReason(read.answer, plan.repoMap, plan.shape);
  if (blind) {
    bus.send(SYSTEM, { type: "note", text: `The planner's plan was written without reading the project (${blind}); asking once more in a fresh read-only run.` });
    let second: Awaited<ReturnType<typeof readPlan>> | "unasked";
    try {
      const again = await startWhenRoom(team, plannerRole, () => 0, () => startRun({
        task: blindReplanTask(board.goal, blind),
        projectId: board.projectId,
        directory: board.directory,
        source,
        team: plannerRole,
        readOnly: true,
        extraBrief: brief(),
        effort: board.effort,
        ...givenFiles(board),
      }));
      if (!again) return null;
      board.runs.push(castRef(again, "planner", null));
      saveBoard(board);
      const replanned = await settle(team, again.id);
      if (team.stopRequested) return null;
      second = replanned?.status === "completed"
        ? await readPlan(replanned.resultText ?? replanned.summary, again.id)
        : { plan: { ok: false as const, reason: `The planner did not finish its answer: ${replanned?.error ?? replanned?.status ?? "no run"}.` }, answer: null };
    } catch (err) {
      // A start the box refused for good (the switch off, an account that
      // cannot run) or that threw — of this run or of a re-ask of its answer:
      // the first plan is a valid plan, so it stands on the record and the
      // team goes on with it, rather than fail for an ask it never needed.
      if (team.stopRequested) return null;
      const why = firstLine(err instanceof Error ? err.message : String(err), 200).replace(/\.$/, "");
      bus.send(SYSTEM, { type: "alert", reason: `The planner could not be asked again (${why}); the first plan, written without reading the project (${blind}), stands with that caveat.` });
      second = "unasked";
    }
    if (!second) return null;
    if (second === "unasked") {
      // Its alert is on the record; the first plan goes on as it is.
    } else if (!second.plan.ok) {
      // A blind plan is still a plan: the team goes on with it, on the record,
      // rather than fail for an ask it never needed to answer.
      bus.send(SYSTEM, { type: "alert", reason: `The planner was asked again and gave no plan (${second.plan.reason.replace(/\.$/, "")}); the first plan, written without reading the project (${blind}), stands with that caveat.` });
    } else {
      plan = second.plan;
      const still = blindPlanReason(second.answer, plan.repoMap, plan.shape);
      if (still) bus.send(SYSTEM, { type: "alert", reason: `The planner planned without reading the project twice (${still}); the plan stands with that caveat.` });
    }
  }

  if (!board.title && plan.name) {
    // A subtitle it was given stays.
    Object.assign(board, givenWorkName(plan.name), board.subtitle && { subtitle: board.subtitle });
    saveBoard(board);
  }
  // The shape first, when the planner gave one: it is the frame the tasks
  // are read in. No shape is the default team — every slot, a reviewer per task.
  if (plan.shape) bus.send(PLANNER, { type: "shape", ...plan.shape, box_width: width });
  // The planner's map of what the goal touches, before the tasks: every worker
  // and reviewer is handed it instead of exploring the project again.
  if (plan.repoMap) {
    const { files, entryPoints, testCommands, gotchas } = plan.repoMap;
    bus.send(PLANNER, { type: "repo_map", files, entry_points: entryPoints, test_commands: testCommands, gotchas });
  }
  for (const { checks, ...task } of plan.tasks) bus.send(PLANNER, { type: "task", ...task, ...(checksOn ? { acceptance: taskAcceptance(checksOn, checks) } : {}) });
  // Text over its bound was cut, not refused: one note says so — never an alert.
  if (plan.clipped) bus.send(SYSTEM, { type: "note", text: clippedNote(plan.clipped) });
  // So was a list of checks the reader would not take: dropped, the worker drafts.
  if (checksOn && plan.droppedChecks) bus.send(SYSTEM, { type: "note", text: droppedChecksNote(plan.droppedChecks) });
  return plan.tasks.length;
}


/**
 * Where a team picked back up after a restart (`continueTeam`) re-enters
 * `runTeam`: still planning — with the planner the last server started, if it
 * got that far — or past the plan, at the worker loop, taking back every task
 * that was in flight.
 */
type TeamResume = { phase: "plan"; plannerRunId: string | null } | { phase: "work" };

async function runTeam(team: LiveTeam, source: CodingRunSource, resume: TeamResume | null = null): Promise<void> {
  const { board, bus } = team;
  // A team that started beside another in its project folder (`copyOf`,
  // teams per project `multi`) gets a copy of the project of its own before
  // its planner reads anything: a git worktree on its own team branch, forked
  // from the project's base like any team branch. From here on `directory` is
  // the copy, so no run, merge or pull request of this team touches the folder
  // or the branch of the team working there.
  if (board.copyOf && board.directory === board.copyOf) {
    const copy = path.join(board.copyOf, WORKTREES_DIR, board.id);
    const made = await ensureTeamBranch(board.copyOf, board.id, recordedTeamBase, copy);
    if (team.stopRequested) {
      // Stopped while it was made: no planner read it and the board never
      // named it, so it goes, its branch too — nothing else would remove it.
      if (made.ok) await removeWorktree(board.copyOf, copy, { dropBranch: made.branch });
      return;
    }
    if (!made.ok) {
      setTeamStatus(board, SYSTEM, "failed", `Another team works in this project folder, and a copy of its own could not be made: ${firstLine(made.detail, 300)}`);
      saveBoard(board);
      return;
    }
    // Its suite and its workers' builds read the project's dependencies the
    // way a run's copy does: a tree of hard links, so an install in the copy
    // replaces files there and never rewrites the project's own node_modules;
    // the link only where that tree cannot be made.
    await shareNodeModules(board.copyOf, copy);
    if (team.stopRequested) {
      // Stopped while its dependencies were laid in: still unnamed, so it goes as above.
      await removeWorktree(board.copyOf, copy, { dropBranch: made.branch });
      return;
    }
    board.directory = copy;
    board.base = made.base;
    bus.send(SYSTEM, { type: "note", text: `Another team works in ${board.copyOf}, so this team works in a copy of its own on branch ${made.branch}: ${copy}.` });
    saveBoard(board);
  }
  // The box's real width — how many of the team's runs may go at once — is
  // told to the planner and written on the shape line: a plan for three on a
  // box that runs two only waited for a seat, in silence.
  const width = Math.max(1, Math.min(MAX_TEAM_WORKERS, await getMaxParallelRuns()));
  let planned: number;
  if (resume?.phase === "work") {
    planned = board.tasks.filter((t) => t.status !== "retired").length;
  } else {
    const posted = await planTeam(team, source, width, resume?.plannerRunId ?? null);
    if (posted === null) return;
    planned = posted;
  }
  // The plan's shape — one run, or a team on its own branch — was decided
  // before the restart unless nothing of it had happened yet: no branch made,
  // no code project, every task still waiting.
  const decided = resume?.phase === "work" && (board.branch !== null || board.projectId !== null || board.tasks.some((t) => t.status !== "pending"));
  if (!decided) {
    // ONE task is one run's worth of work, and so are tasks that mostly touch the
    // same files (`teamAdvice`): side by side they only conflict and queue on
    // each other — and saying so after the run helped nobody (night run,
    // 2026-10-29: 93-96% overlap on every team). Either runs as one ordinary run,
    // not inside the team's branch, worktree and reviewer machinery around it.
    const advice = teamAdvice(board);
    // A task naming every file the others own (`catchAllTasks`) makes every
    // task overlap on its own. One that runs AFTER all of them is the plan's
    // integration step: measured without it, a plan that splits runs as the
    // team it is. Either way the board says which task decided it.
    const catchAll = advice?.reason === "overlap" && advice.catchAll?.length ? advice.catchAll : null;
    const leftOut = catchAll ? catchAllLeftOut(board, catchAll) : null;
    if (catchAll && leftOut?.leftOut) {
      bus.send(SYSTEM, { type: "note", text: `${taskList(catchAll)} ${catchAll.length === 1 ? "names" : "name"} every file the other tasks own; ${catchAll.length === 1 ? "it is the integration step and runs" : "they are integration steps and run"} after them, so ${catchAll.length === 1 ? "it is" : "they are"} left out of the overlap measure and the team runs as planned.` });
    } else if ((planned === 1 && board.tasks.length === 1) || advice?.reason === "overlap") {
      const why = catchAll && leftOut
        ? `${taskList(catchAll)} ${catchAll.length === 1 ? "names" : "name"} every file the other tasks own, and ${leftOut.runsLast ? `the others still overlap ${leftOut.overlapWithout ?? 0}% without ${catchAll.length === 1 ? "it" : "them"}` : `${catchAll.length === 1 ? "it does" : "they do"} not wait for all of them, so ${catchAll.length === 1 ? "it is" : "they are"} no integration step`}`
        : null;
      // A team in a copy of its own keeps it: its one run starts from the copy,
      // forked from the team's branch, so its merge home lands there. Started
      // from the project folder, it met the other team's branch checked out
      // there and was refused while that team worked. `copyOf` stays, so the
      // restart pass sees no second team in the folder itself.
      if (board.copyOf) board.branch = teamBranchName(board.id);
      await runAsSingleRun(team, board.tasks, source, advice?.reason === "overlap" ? { share: advice.overlap, why } : null);
      return;
    }

    // The team's own branch in a folder project: workers get worktrees off it
    // and their branches merge back into it. A code project sits inside the
    // ClawBox checkout under rules of its own, so its workers work in place,
    // one at a time, as v0 did. A team in a copy of its own is on its branch
    // already: the copy was made on it.
    if (!board.projectId && board.copyOf) board.branch = teamBranchName(board.id);
    else if (!board.projectId) {
      const branched = await ensureTeamBranch(board.directory, board.id, recordedTeamBase);
      if (!branched.ok) {
        setTeamStatus(board, SYSTEM, "failed", branched.detail);
        saveBoard(board);
        return;
      }
      board.branch = branched.branch;
      board.base = branched.base;
    }
  }
  setTeamStatus(board, SYSTEM, "working");
  saveBoard(board);

  // 2. Workers: every task whose dependencies are done gets a worker as soon
  //    as the box has room for one (MAX_TEAM_WORKERS, the owner's limit on
  //    runs at once, the memory guard) and the planner's shape allows
  //    another beside the ones going, and they
  //    settle in whatever order they finish. In place (no team branch)
  //    there is one slot: two workers in one checkout write over each other.
  const inFlight = new Map<string, Promise<void>>();
  const plannedSlots = board.branch ? Math.max(1, Math.min(MAX_TEAM_WORKERS, board.shape?.parallelism ?? MAX_TEAM_WORKERS)) : 1;
  // On battery (src/lib/coding-run-cpu.ts) ONE worker at a time, read again
  // before every dispatch: an owner who unplugs mid-team gets the cap for the
  // workers still to start, and one who plugs back in gets the plan's shape.
  let onBattery = false;
  // Workers dispatched whose run is not persisted yet (a worktree being
  // added): a reservation the spawn slot counts beside the live runs, for
  // the next worker and for a sibling's reviewer alike, and ONLY until the
  // run is live — counted twice, two live workers would shut out a valid third.
  const starting = new Set<string>();
  // Workers the SPAWN refused for room after the look admitted them — the
  // two raced someone else's start: back to pending, unstarted, and the next
  // look comes after a pause rather than at once.
  const spawnRefusals: Array<{ taskId: string; reason: string }> = [];
  // Tasks whose worker settled and that the lead has not looked at yet —
  // only ever filled while the owner's switch was on when the team started.
  const leadAfter: string[] = [];
  // A task's work in flight, from its dispatch (or its adoption after a
  // restart) to its verdict.
  const track = (taskId: string, worked: Promise<boolean | { room: string }>): void => {
    const work = worked
      .then((settled) => {
        if (typeof settled === "object") {
          spawnRefusals.push({ taskId, reason: settled.room });
          return;
        }
        // Accepted, rejected or failed alike: the plan may need a look.
        if (settled && board.dynamic) leadAfter.push(taskId);
      })
      .catch((err) => {
        bus.send(SYSTEM, { type: "alert", task_id: taskId, reason: `Task ${taskId} could not be worked: ${err instanceof Error ? err.message : String(err)}` });
      })
      .finally(() => { starting.delete(taskId); inFlight.delete(taskId); });
    inFlight.set(taskId, work);
  };
  // The project's own tests on the merged result (TASK-1321, `suiteGate`):
  // how many times they ran, the words the team fails with when they are
  // still red after the one re-attempt, and what they said when they passed.
  let suiteRounds = 0;
  let suiteFailed: string | null = null;
  let suitePassed: string | null = null;
  // The pull request the goal asks for (`teamPullRequest`) — opened by this
  // orchestrator, never a worker — and the rounds its red CI sends tasks back
  // through the loop for, bounded by MAX_TEAM_CI_ROUNDS. A team in place (no
  // branch of its own) has nothing to open one from.
  const asksPr = goalWantsPullRequest(board.goal);
  // Asked for, and there is no branch to open one from: said once, not skipped in silence.
  if (!board.branch && asksPr && resume?.phase !== "work") {
    bus.send(SYSTEM, { type: "note", text: "The goal asks for a pull request, but this team works in place (a code project, no branch of its own), so none is opened: the work stays in the project." });
  }
  // The final reviewer the last web server had going, if it got that far.
  let finalAdopt: string | null = null;
  if (resume?.phase === "work" && !board.finalReview) {
    // Not one that already ruled: a rejected review whose fix round is at
    // work left the board without a verdict too, and its reviewer is done.
    const ruledAt = board.log.reduce((at, e) => (e.type === "final_review" && e.actor.kind === "reviewer" ? Math.max(at, e.ts) : at), 0);
    for (let i = board.runs.length - 1; i >= 0; i--) {
      if (board.runs[i].role !== "reviewer" || board.runs[i].taskId !== null) continue;
      const started = getRun(board.runs[i].id)?.startedAt;
      if (!ruledAt || (typeof started === "number" && started > ruledAt)) finalAdopt = board.runs[i].id;
      break;
    }
  }
  // Picked back up after a restart: every task the last web server had in
  // flight is taken back where it was — its worker reattached in its scope or
  // settled meanwhile, its reviewer likewise — and the loop goes on around it.
  if (resume?.phase === "work") {
    for (const task of board.tasks) {
      const taken = adoptTask(team, task, source, starting);
      if (taken) track(task.task_id, taken);
    }
  }
  for (;;) {
    suiteFailed = null;
    // Each round of the work may send the suite's suspects back once.
    suiteRounds = 0;
    while (!team.stopRequested) {
      const counted = board.alerts - team.uncountedAlerts;
      // A team whose every task is accepted has nothing left to go wrong:
      // it goes on to its suite, review and verdict, whatever the count.
      if (counted >= MAX_ALERTS && !allComplete(board)) {
        setTeamStatus(board, SYSTEM, "failed", `Stopped after ${counted} alerts.`);
        saveBoard(board);
        break;
      }
      // The lead, before anything new starts — and only when it can change
      // the outcome (`leadShouldRun`: nothing left can start, or a worker was
      // stopped by the budget): a pending task it retires must not be handed
      // to a worker while it is still deciding. The workers already going go
      // on meanwhile, every one that settles while it thinks waits for ONE
      // next turn, not a turn each, and dispatch follows in this same round
      // rather than behind another turn.
      const settledTasks = leadAfter.splice(0);
      if (settledTasks.length) await leadTurn(team, settledTasks, source, () => new Set(inFlight.keys()), () => starting.size);
      const battery = await onBatteryPower();
      if (battery !== onBattery && plannedSlots > 1) {
        bus.send(SYSTEM, { type: "note", text: battery ? "The box is on battery: one worker at a time until it is plugged in again." : "The box is plugged in again: workers run side by side as planned." });
      }
      onBattery = battery;
      // Never more tasks in flight than the owner lets runs go at once, read
      // again each round: each task in flight holds one run at a time (its
      // worker, then its reviewer), so a task whose worker just settled keeps
      // the seat its reviewer needs — the team's next worker cannot take it —
      // and a worker's CPU share is for the runs that can really go together.
      const slots = Math.min(teamWorkerCap(plannedSlots, onBattery), await getMaxParallelRuns());
      team.workerSlots = slots;
      const ready = readyTasks(board).filter((t) => !inFlight.has(t.task_id));
      let waitingForRoom = false;
      // The worker this round leaves waiting for room, said on the board.
      let roomWait = spawnRefusals.splice(0).pop() ?? null;
      if (roomWait) waitingForRoom = true;
      for (const task of roomWait ? [] : ready) {
        if (inFlight.size >= slots) break;
        // Every worker asks, the first one too: the box is shared with runs
        // that are not the team's, and they may hold every slot. A worker
        // whose worktree is still being added has no persisted run yet, and
        // the reservation is how the look sees it.
        const slot = await teamSpawnSlot({ id: board.id, role: "worker", taskId: task.task_id }, starting.size);
        if (!slot.ok) {
          waitingForRoom = slot.wait;
          if (slot.wait) roomWait = { taskId: task.task_id, reason: slot.reason };
          // A refusal that is not "wait" goes on the board, or the team ends
          // with "never ran" and no why.
          else bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `No worker for ${task.task_id}: ${slot.reason}` });
          break;
        }
        starting.add(task.task_id);
        track(task.task_id, workTask(team, task, source, starting, () => starting.delete(task.task_id)));
      }
      // Every seat the OWNER allows is taken and a task is ready for one: said
      // on the board, so a team that only waits for a seat is not read as
      // stuck (a plan for three on a box set to two waited in silence). The
      // plan's own width, or the battery's, is the planner's choice, not a wait.
      if (!roomWait && inFlight.size >= slots && slots < teamWorkerCap(plannedSlots, onBattery)) {
        const next = ready.find((t) => !inFlight.has(t.task_id));
        if (next) roomWait = { taskId: next.task_id, reason: `the box allows ${slots} runs at once (Settings); ${next.task_id} starts when a task finishes its review` };
      }
      setWorkerSlotWait(team, roomWait);
      if (inFlight.size === 0) {
        if (isExhausted(board)) {
          // Every task is in. Before the team may say "done", the project's
          // own tests on the merged result: red, the tasks the failure points
          // at go back for their normal re-attempt — once — and the loop goes
          // on (the lead, when there is one, looks first); red again, the team
          // fails with the failing tests named.
          if (allComplete(board)) {
            const gate = await suiteGate(team, suiteRounds++ === 0);
            if (team.stopRequested) break;
            if (gate.reoffered.length) {
              if (board.dynamic) leadAfter.push(...gate.reoffered);
              continue;
            }
            suiteFailed = gate.failed;
            suitePassed = gate.passed;
          }
          break;
        }
        if (!waitingForRoom) break;
        await sleep(ROOM_POLL_MS);
        continue;
      }
      // Something is working: wake on the first settle, or after a while to
      // try for another slot (memory frees up as a worker ends).
      await Promise.race([...inFlight.values(), sleep(SLOT_WAIT_MS)]);
    }
    await Promise.allSettled([...inFlight.values()]);
    if (team.stopRequested) return;
    if (isSettledStatus(board.status)) return;
    if (suiteFailed) {
      setTeamStatus(board, SYSTEM, "failed", suiteFailed);
      saveBoard(board);
      return;
    }

    // 3. The review over the merged result, when the planner asked for ONE
    //    rather than one per task — and only for work that is all there. Once:
    //    a CI round's fix is judged by the checks it was made for.
    if (allComplete(board) && board.shape?.review === "final" && !board.finalReview) {
      const verdict = await finalReview(team, source, suitePassed, finalAdopt);
      finalAdopt = null;
      if (team.stopRequested || isSettledStatus(board.status)) return;
      if (verdict?.verdict === "rejected") {
        // Once, the findings go back to the tasks they point at instead of
        // ending the team: the work is all merged, and what a final review
        // finds is usually minutes of one worker's time (`finalFixTasks`).
        // The loop then runs the suite and a review of the fixed result; a
        // second rejection ends the team here.
        const fixers = (board.finalFixRounds ?? 0) < MAX_FINAL_FIX_ROUNDS ? finalFixTasks(board.tasks, verdict.notes) : [];
        const reoffered: string[] = [];
        const notes = finalFixNotes(verdict.notes);
        // Dependents first, as the suite gate does. The batch is held to the
        // fix-round cap whole, first: a task past it is the only one sent (the
        // board stops the team on it), so no earlier task spends the round and
        // takes the rejected verdict off a batch that will not run (TASK-3448).
        const capped = fixers.find((t) => underReview(board, t.task_id) && pastFixCap(board, t));
        for (const task of capped ? [capped] : [...fixers].reverse()) {
          if (!underReview(board, task.task_id)) continue;
          try {
            bus.send(SYSTEM, { type: "final_reopen", task_id: task.task_id, notes });
            reoffered.push(task.task_id);
          } catch {
            // Refused by the board: already on it as an alert.
          }
        }
        // The fix-round cap refused a re-offer and stopped the team in that step.
        if (team.stopRequested) return;
        if (reoffered.length) {
          if (board.dynamic) leadAfter.push(...reoffered);
          setTeamStatus(board, SYSTEM, "working", `Fixing what the final review found: ${reoffered.join(", ")}`);
          saveBoard(board);
          continue;
        }
        setTeamStatus(board, SYSTEM, "failed", `The final review rejected the merged work: ${verdict.notes}`);
        saveBoard(board);
        return;
      }
    }

    // 4. The pull request the goal asks for — or, the way a single run
    //    publishes its work, the one the owner's pull-request switch asks
    //    for (read now, as a single run reads it when its own opens): workers
    //    never push, and a finished team left its work on a local branch
    //    (night run, 2026-10-29). Only once every task is accepted, the suite
    //    is green and the final review passed.
    if (!board.branch || !allComplete(board)) break;
    if (!asksPr && !board.pr) {
      // The owner's auto-PR switch is the default for a goal that says nothing;
      // a goal that refuses a pull request has said it, whatever the switch.
      if (goalRefusesPullRequest(board.goal)) {
        bus.send(SYSTEM, { type: "note", text: `The goal asks for no pull request, so none is opened: the work stays on ${board.branch}.` });
        break;
      }
      if (!(await getAutoPr())) break;
    }
    const pr = await teamPullRequest(team, asksPr);
    if (pr === null || team.stopRequested) return;
    if (pr.kind === "reoffered") {
      if (board.dynamic) leadAfter.push(...pr.tasks);
      setTeamStatus(board, SYSTEM, "working", `Fixing what failed on pull request #${board.pr?.number ?? "?"}`);
      saveBoard(board);
      continue;
    }
    if (pr.kind === "failed") {
      // Published because the switch is on, not because the goal asked: what
      // became of it is said, and the team's accepted work is still done.
      if (!asksPr) {
        bus.send(SYSTEM, { type: "note", text: `${pr.detail} The work stays on ${board.branch}.` });
        break;
      }
      setTeamStatus(board, SYSTEM, "failed", pr.detail);
      saveBoard(board);
      return;
    }
    break;
  }

  // 5. The verdict on the team.
  if (allComplete(board)) {
    setTeamStatus(board, SYSTEM, "done");
  } else {
    const failed = board.tasks.filter((t) => t.status === "failed" || t.status === "rejected").map((t) => t.task_id);
    // A task that never ran is said with what it waited on: a dependency that
    // never got accepted is the whole reason, and "never ran" alone hid it.
    const blocked = board.tasks.filter((t) => t.status === "pending").map((t) => {
      const on = blockedBy(board, t);
      return on.length ? `${t.task_id} (waiting on ${on.map((d) => `${d.task_id}, ${d.status}`).join("; ")})` : t.task_id;
    });
    setTeamStatus(board, SYSTEM, "failed", `Tasks ${failed.join(", ") || "none"} failed${blocked.length ? `; ${blocked.join(", ")} never ran` : ""}.`);
  }
  saveBoard(board);
}

/**
 * A plan of ONE task — or of tasks that mostly touch the same files
 * (`overlap`, the share `teamAdvice` measured) — run as what it is: one
 * ordinary run in the project —
 * its own worktree and branch, the owner's review pass, deliverable check and
 * pull request, exactly as if the assistant had asked for a single run —
 * rather than the team's branch, a worker's worktree and a reviewer run around
 * one run's worth of work. The board follows it: the task is assigned to the
 * run, its result and outcome are relayed in its name, and the team settles
 * with it. The run is NOT a team run (no `team` on its record), so nothing
 * about how it settles differs from any other run the owner has seen.
 *
 * A box already running every run the owner allows makes it WAIT for a slot,
 * as a worker waits for room, up to the run budget — never fail for being
 * asked at a busy moment.
 *
 * The run's settle judges the RUN; each task is judged on what it named
 * (`missingDeliverables`): one run doing several tasks once left a task's
 * named outputs unwritten, and "the run's own settle judged it" accepted it.
 * A task whose named files are missing or empty is rejected for good — this
 * run was every attempt it gets — and the team fails naming them.
 */
async function runAsSingleRun(team: LiveTeam, tasks: readonly TeamTask[], source: CodingRunSource, overlap: { share: number; why: string | null } | null, adopt: string | null = null): Promise<void> {
  const { board, bus } = team;
  const [first] = tasks;
  const what = tasks.length === 1 ? "the plan's one task" : "the plan's tasks";
  let run: CodingRun | null = null;
  if (adopt) {
    // Picked back up after a restart (`resumeTeam`): the run was started,
    // assigned and cast before the web server went, and is still going in its
    // scope or settled while nobody watched.
    run = getRun(adopt);
    if (!run) {
      setTeamStatus(board, SYSTEM, "failed", `The run for ${what} (${adopt}) has no record any more.`);
      saveBoard(board);
      return;
    }
  } else {
    board.singleRun = true;
    bus.send(SYSTEM, overlap === null
      ? { type: "note", task_id: first.task_id, text: "The plan has one task, so it runs as one ordinary run — no team branch, worktree or reviewer run around it; the run settles the owner's usual way." }
      : { type: "note", text: `${overlap.share}% of the files this plan's tasks name are named by another task too${overlap.why ? ` (${overlap.why})` : ""}: side by side they would only conflict, so its ${tasks.length} tasks run as one ordinary run, in order — no team branch, worktrees or reviewer runs around it; the run settles the owner's usual way.` });
    setTeamStatus(board, SYSTEM, "working");
    saveBoard(board);

    const waitingSince = Date.now();
    const who = { role: "worker" as const, taskId: first.task_id };
    while (!run) {
      if (team.stopRequested) return;
      try {
        run = await startRun({
          task: singleRunTask(board, tasks),
          title: board.title,
          subtitle: board.subtitle,
          projectId: board.projectId,
          directory: board.directory,
          // In a team's own copy: forked from, and merged home into, the team's
          // branch the copy is on — a local branch, so its pull request is for
          // the project's base the team recorded.
          ...(board.copyOf && board.branch ? { baseBranch: board.branch, prBase: board.base } : {}),
          source,
          teamPlan: true,
          extraBrief: repoMapBrief(board, null),
          effort: board.effort,
          // The team's worker: on the owner's worker provider, model and effort.
          modelRole: "worker",
          // The plan's checks are this run's: the single run's own checker judges them.
          ...singleRunAcceptance(tasks),
          ...givenFiles(board),
        });
      } catch (err) {
        if (err instanceof SlotsFullError && Date.now() - waitingSince < RUN_BUDGET_MS) {
          noteSlotWait(team, who, err.message);
          await sleep(SLOT_WAIT_MS);
          continue;
        }
        setTeamStatus(board, SYSTEM, "failed", `The run for ${what} could not start: ${err instanceof Error ? err.message : String(err)}`);
        saveBoard(board);
        return;
      }
    }
    clearSlotWait(team, who);
    const started = worker(run.id);
    for (const task of tasks) bus.send(SYSTEM, { type: "assign", task_id: task.task_id, worker_id: run.id });
    board.runs.push(castRef(run, "worker", first.task_id));
    saveBoard(board);
    for (const task of tasks) bus.send(started, { type: "status_update", task_id: task.task_id, status: "in_progress", worker_id: run.id });
  }
  const me = worker(run.id);

  // Settled AND home: the run's status is set before its settle has merged
  // the work into the project — or been refused — so the team waits for that
  // end (`settleHome`) and judges what is in the PROJECT, never the run's own
  // branch alone. A one-task team went done on "the files it names are
  // present" while the project had refused the merge (it was dirty) and held
  // none of the work.
  const settled = await settleHome(team, run.id);
  if (team.stopRequested) return;
  const ranOk = settled?.status === "completed";
  // Where the work landed is the word of whichever record settled the tree
  // last: the run's, or its automatic review pass's, which carries on in the
  // same tree and does the merge home itself.
  let home = ranOk && settled ? ((await waitForRunHome(settled.id, SINGLE_RUN_SETTLE_WAIT_MS)) ?? settled) : null;
  if (team.stopRequested) return;
  // A run held to acceptance checks is not done at `completed`: its checker
  // carries the settle on — a fix round, the checker again — and a run whose
  // checks still fail ends `gave_up`. A wait that ran out while that was still
  // going is waited again, a few times.
  for (let round = 0; home && round < 3 && checksInFlight(getRun(run.id)); round++) {
    await settleHome(team, run.id);
    if (team.stopRequested) return;
    home = (await waitForRunHome(run.id, SINGLE_RUN_SETTLE_WAIT_MS)) ?? home;
    if (team.stopRequested) return;
  }
  const final = getRun(run.id);
  // What the run's checker found, on the plan's one task: the run's list and
  // its results are the task's — whatever its settle decided with them.
  if (tasks.length === 1) takeRunChecks(team, first.task_id, final);
  // The verdict is the run as its checker LEFT it; a run with no checks, as it settled.
  const last = ranOk && final?.acceptance ? final : settled;
  // Its checker still at work when the waits ran out: the run is not judged
  // finished, so no task is accepted on it — the owner decides what next.
  const stillChecking = ranOk && checksInFlight(final);
  // …nor while a run held to checks is still landing: its verdict is in, but
  // the chain after it (the pull request, the merge home) is not over, so
  // where the work is cannot be judged yet.
  const stillLanding = ranOk && !stillChecking && !!final?.acceptance && runChainOpen(run.id);
  const ok = last?.status === "completed" && !stillChecking && !stillLanding;
  const result = stillChecking
    ? `Its acceptance checks were still being checked when the team's wait for the run (${run.id}) ran out, so the task is not accepted.`
    : stillLanding
      ? `Its acceptance checks passed, but the run (${run.id}) was still landing — its pull request or merge home not done — when the team's wait ran out, so the task is not accepted.`
      : last?.summary?.trim() || last?.error || (ok ? "(no summary)" : `The run ended ${last?.status ?? "without a record"}.`);
  // Finished, and gave up on its checks: its own checker already had its fix
  // round(s) and asked the round hook with the run's id, so the team asks
  // nothing more and offers nothing more — each task is rejected, naming them.
  // Read from the record itself, not from what this process saw first: a run a
  // restarted team adopts may already have given up on its checks.
  const checksFailed = !ok && last?.status === "gave_up" && last?.acceptance?.state === "failed" ? failedChecks(last.acceptance, null) : [];
  const landing = ok && settled && home ? runLanding({ directory: settled.directory, worktree: home.worktree ?? settled.worktree, pr: home.pr ?? settled.pr }, board.directory) : null;
  // A team in its own copy whose run opened a pull request: the run's settle
  // parks its branch for that pull request instead of merging it into the
  // team's, so the work is on the run's branch, and the board names that one.
  const homeWt = home?.worktree ?? settled?.worktree;
  const homePr = home?.pr ?? settled?.pr;
  if (board.copyOf && landing?.landed && homeWt && homeWt.result?.kind !== "merged" && homePr && homePr.phase !== "failed") board.branch = homeWt.branch;
  // Each task's named files, looked for where the run's work is — before any
  // verdict, so one task's look never waits on another's review line.
  const gaps = new Map<string, { named: string[]; missing: string[]; removed: string[] }>();
  if (ok && settled && landing?.landed) {
    const place = landing.place;
    // A file the run removed was the task's to delete (a hint names what a
    // task touches, not only what it leaves): it is not missing — nor is a
    // named folder it emptied (`removedNamed`).
    const removed = await removedByRun(settled, place);
    for (const task of tasks) {
      // A path outside the project is no file of the task's to judge
      // (`insidePlace`): never looked for, so never "missing" either.
      const named = namedDeliverables(task.files_hint).filter((n) => insidePlace(place, n));
      if (!named.length) continue;
      const gone = await removedNamed(settled, place, named, removed);
      const kept = named.filter((n) => !gone.includes(n));
      gaps.set(task.task_id, { named: kept, missing: await missingDeliverables(place, kept), removed: gone });
    }
  }
  for (const task of tasks) {
    bus.send(me, { type: "result", task_id: task.task_id, result, worker_id: run.id });
    bus.send(me, { type: "status_update", task_id: task.task_id, status: ok || checksFailed.length ? "complete" : "failed", worker_id: run.id });
    if (checksFailed.length) {
      bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: "rejected", notes: `${failedChecksNotes(checksFailed)}\n\nNo further attempt: ${last?.error ?? "the run gave up on its acceptance checks."}`, close: true });
      continue;
    }
    if (!ok) continue;
    if (landing && !landing.landed) {
      // Neither accepted nor rejected: the work exists, it is just not where
      // the team was to put it. The verdict below says so.
      bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `${task.task_id}'s work is on ${landing.branch}, not in the project folder: ${landing.reason}.` });
      continue;
    }
    const gap = gaps.get(task.task_id);
    if (gap?.missing.length) {
      bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: "rejected", notes: `Deliverable missing: ${gap.missing.join(", ")}`, close: true });
    } else {
      bus.send(REVIEWER, {
        type: "review",
        task_id: task.task_id,
        verdict: "accepted",
        notes: gap
          ? `Ran as a single run, and the files it names are ${[gap.named.length ? `present (${clipList(gap.named)})` : "", gap.removed.length ? `removed by the run (${clipList(gap.removed)})` : ""].filter(Boolean).join(" or ")}${landing?.landed && landing.where ? ` ${landing.where}` : ""}: the run's own settle judged the rest — the owner's review pass, deliverable check and pull request, when switched on.`
          : "Ran as a single run: the run's own settle judged it — the owner's review pass, deliverable check and pull request, when switched on.",
      });
    }
  }
  const short = [...gaps].filter(([, g]) => g.missing.length);
  if (landing && !landing.landed) {
    // Not done, and said as what it is: finished work, on a branch, that the
    // project would not take — the branch and the reason named, and whose
    // call the merge is. Never "done" with the project folder empty.
    board.unlanded = { branch: landing.branch, reason: landing.reason };
    setTeamStatus(board, SYSTEM, "failed", `The run for ${what} finished, but its work did not land in the project folder: ${landing.reason}. The work is on branch ${landing.branch}; the owner decides whether to merge it.`);
  } else if (allComplete(board)) setTeamStatus(board, SYSTEM, "done");
  else if (ok && short.length) setTeamStatus(board, SYSTEM, "failed", `The run for ${what} finished, but named deliverables are missing — ${short.map(([id, g]) => `${id}: ${g.missing.join(", ")}`).join("; ")}.`);
  else if (checksFailed.length) setTeamStatus(board, SYSTEM, "failed", `The run for ${what} (${run.id}) finished, but its acceptance checks failed: ${checksFailed.map((f) => f.id).join(", ")}. It can be resumed to carry on.`);
  else setTeamStatus(board, SYSTEM, "failed", `The run for ${what} did not finish: ${last?.error ?? last?.status ?? "no run"}.`);
  saveBoard(board);
}

/** How long a single run's team waits for the run's settle to end — its merge home above all — before it judges what it finds. */
const SINGLE_RUN_SETTLE_WAIT_MS = 15 * 60_000;

/**
 * `settle`, and then the END of the run's own settle chain (`waitForRunSettled`):
 * the commit, the review pass, the pull request and the merge home all come
 * after the status a wait answers on. A chain that put the record back to work
 * (the deliverable gate's next go) is waited out the same way, a few times.
 */
async function settleHome(team: LiveTeam, runId: string): Promise<CodingRun | null> {
  for (let round = 0; ; round++) {
    const settled = await settle(team, runId);
    if (!settled || team.stopRequested) return settled;
    await waitForRunSettled(runId, SINGLE_RUN_SETTLE_WAIT_MS);
    const now = getRun(runId);
    if (!now || isSettled(now.status) || round >= 2) return now ?? settled;
  }
}

/**
 * Where a settled single run's work IS once its settle is over: in the project
 * (run in place, merged home, or a branch that held nothing), going home
 * through a pull request (judged on its branch, the way it will land), or on a
 * branch the project did not take — with why, in the device's own words.
 */
type RunLanding =
  | { landed: true; place: DeliverablePlace; where: string | null }
  | { landed: false; branch: string; reason: string };

export function runLanding(run: Pick<CodingRun, "directory" | "worktree" | "pr">, fallback: string): RunLanding {
  const wt = run.worktree;
  if (!wt) return { landed: true, place: { dir: run.directory || fallback, branch: null }, where: "in the project folder" };
  if (wt.result?.kind === "merged") return { landed: true, place: { dir: wt.project, branch: null }, where: `in the project folder (merged into ${wt.result.base ?? wt.base})` };
  if (wt.result?.kind === "unmerged") {
    return { landed: false, branch: wt.branch, reason: (wt.result.detail || wt.result.reason || "the project did not take the merge").replace(/\.+$/, "") };
  }
  // A pull request owns the branch: the work goes home through it, which is
  // the owner's usual way — judged where it is, on the branch.
  if (run.pr && run.pr.phase !== "failed") return { landed: true, place: deliverablePlace(run, fallback), where: run.pr.number ? `on pull request #${run.pr.number}` : `on ${wt.branch}, for its pull request` };
  // Nothing on the branch: whatever the run left is in the project, if anywhere.
  if (wt.branchRemoved) return { landed: true, place: { dir: wt.project, branch: null }, where: "in the project folder" };
  return { landed: false, branch: wt.branch, reason: wt.removed ? "it was not merged into the project" : "its copy of the project was kept and not merged into the project" };
}

/** "Task t3", "Tasks t3 and t4", "Tasks t2, t3 and t4". */
function taskList(ids: readonly string[]): string {
  if (ids.length === 1) return `Task ${ids[0]}`;
  return `Tasks ${ids.slice(0, -1).join(", ")} and ${ids[ids.length - 1]}`;
}

/** A list of paths for one line: the first few, and how many more. */
function clipList(paths: readonly string[], max = 4): string {
  return paths.length > max ? `${paths.slice(0, max).join(", ")} and ${paths.length - max} more` : paths.join(", ");
}

/**
 * The files a planned task NAMES, as paths a check can look for: its
 * `files_hint` read the way `outsideHint` reads it — no `./`, no trailing `/`,
 * `/**` or `/*` (a folder is the folder) — with every entry that is still a
 * pattern (`**`, `*`, `?`) left out: a pattern names no file that must exist.
 */
export function namedDeliverables(hint: readonly string[]): string[] {
  const named: string[] = [];
  for (const raw of hint) {
    const p = raw.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "").replace(/\/\*{1,2}$/, "").replace(/\/+$/, "");
    if (!p || p === "." || /[*?]/.test(p) || named.includes(p)) continue;
    named.push(p);
  }
  return named;
}

/**
 * Where a settled run's files are to be looked for: the folder it worked in
 * — its own worktree while that is still on disk, else the project — and the
 * branch its work was committed on, when that branch is still there. A run
 * whose work did not come home (a merge the project refused, a pull request
 * that owns the branch) has its files on the branch only, and a look in the
 * folder alone would call every one of them missing.
 */
export interface DeliverablePlace {
  dir: string;
  branch: { repo: string; name: string; roots: string[] } | null;
}

export function deliverablePlace(run: Pick<CodingRun, "directory" | "worktree">, fallback: string): DeliverablePlace {
  const wt = run.worktree;
  if (!wt) return { dir: run.directory || fallback, branch: null };
  const branch = wt.branchRemoved ? null : { repo: wt.project, name: wt.branch, roots: [wt.path, wt.project] };
  const treeThere = !wt.removed && fs.existsSync(wt.path);
  return { dir: treeThere ? wt.path : wt.project, branch };
}

/**
 * The entries of `named` (`namedDeliverables`) that are not there, each with
 * why — "a/b.ts (missing)", "c.md (empty)". A file must exist and hold
 * something; a folder must hold at least one file (coding-deliverable.ts reads
 * an empty one as missing too). Present in the folder or on the run's branch
 * is present. A path that resolves outside the folder (`../x`, `/etc/x`) is
 * never looked for on disk — a file there is not the run's work — but may
 * still be on the branch, when one of its roots holds it. Never throws:
 * whatever cannot be looked at is missing.
 */
export async function missingDeliverables(place: DeliverablePlace, named: readonly string[]): Promise<string[]> {
  const missing: string[] = [];
  for (const entry of named) {
    const state = await namedState(place, entry);
    if (state !== "present") missing.push(`${entry} (${state})`);
  }
  return missing;
}

/**
 * Is this named path one the deliverable check can judge — relative, or an
 * absolute path under the folder or one of the branch's roots? An absolute
 * path anywhere else is not a file of the project: `namedState` never looks
 * for it on disk ("a file there is not the run's work"), so it could only
 * ever be "missing" — and a planner that listed its own run's artifact folder
 * (`…/data/coding-agent-artifacts/run-…/`, where a run's screenshots go) under
 * every task failed a team whose single run had done all five of them
 * (team-g4cfurux). A hint names what a task touches; outside the project
 * there is nothing of the task's to find.
 */
export function insidePlace(place: DeliverablePlace, entry: string): boolean {
  if (!path.isAbsolute(entry)) return true;
  const file = path.resolve(entry);
  return [place.dir, ...(place.branch?.roots ?? [])].some((root) => isInside(file, path.resolve(root)));
}

/** One named path where a settled run's work is (`missingDeliverables`): in the folder, else on the run's branch. */
async function namedState(place: DeliverablePlace, entry: string): Promise<NamedState> {
  let state: NamedState = "missing";
  try {
    const file = path.resolve(place.dir, entry);
    state = isInside(file, path.resolve(place.dir)) ? diskState(file) : "missing";
    if (state !== "present" && place.branch) {
      const onBranch = await branchState(place.branch, entry);
      if (onBranch === "present" || (onBranch === "empty" && state === "missing")) state = onBranch;
    }
  } catch {
    // Whatever went wrong looking, the file was not seen: missing.
  }
  return state;
}

/**
 * The entries of `named` (`namedDeliverables`) the run removed, out of what
 * `removedByRun` found: a file it deleted, or a folder it emptied — one that
 * held a file it deleted (`design` holds `design/x.png`, never
 * `designs/x.png`) and that is no longer there where its work is, a folder
 * left with nothing in it included. A planner names the folder a task is to
 * delete as readily as a file (team-qpx784qm: `design`, whose one file the
 * run removed, failed the team as missing). A folder the run only partly
 * emptied, or that still holds a file, is not removed: it is judged as any
 * named folder is. Where its work waits on a branch behind a removed
 * worktree, the branch says whether the folder is gone: the project folder
 * holds the owner's tree, not the run's (`removedByRun`). An absolute hint is
 * read inside the folder or the branch's roots, as the removed paths are.
 */
export async function removedNamed(run: Pick<CodingRun, "worktree">, place: DeliverablePlace, named: readonly string[], removed: ReadonlySet<string>): Promise<string[]> {
  const norm = (p: string) => p.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const gone = [...removed].map(norm).filter(Boolean);
  const roots = [place.dir, ...(place.branch?.roots ?? [])].map(norm).filter(Boolean);
  const inside = (p: string): string | null => {
    if (!p.startsWith("/")) return p;
    const root = roots.find((r) => p.startsWith(`${r}/`));
    return root ? p.slice(root.length + 1) : null;
  };
  const onBranchOnly = place.branch !== null && !!run.worktree && place.dir !== run.worktree.path;
  const stillThere = async (folder: string) => onBranchOnly && place.branch
    ? (await branchState(place.branch, folder)) !== "missing"
    : (await namedState(place, folder)) === "present";
  const out: string[] = [];
  for (const entry of named) {
    const n = inside(norm(entry));
    if (!n || n === ".") continue;
    if (removed.has(entry) || gone.includes(n)) out.push(entry);
    else if (gone.some((f) => f.startsWith(`${n}/`)) && !(await stillThere(n))) out.push(entry);
  }
  return out;
}

/** git's paths as they are: a quoted `"design/\303\251t\303\251.png"` is never under `design`. */
const RAW_PATHS = ["-c", "core.quotePath=false"];

/**
 * The paths a settled run deleted, relative to its folder: the files it
 * recorded touching that are gone (`vanishedFiles`), and — since a removal
 * made through Bash (`rm`, `git rm`) is never recorded as touched — the files
 * its branch deleted against the base it was forked from, the files its
 * commits deleted that the merge home left gone (by then its worktree, and
 * every other trace of a removal, are gone), and the tracked files missing
 * from its working tree while that is still there. Commit by commit: a folder
 * the run made, committed and removed again is removed. Never throws: what
 * cannot be looked at was not removed.
 */
export async function removedByRun(run: Pick<CodingRun, "directory" | "filesTouched" | "worktree">, place: DeliverablePlace): Promise<Set<string>> {
  const removed = vanishedFiles(run.directory, run.filesTouched ?? []);
  const add = (paths: Iterable<string>) => { for (const p of paths) if (p.trim()) removed.add(p.trim()); };
  try {
    const wt = run.worktree;
    const base = wt?.base;
    if (place.branch && base) {
      const r = await gitIn(place.branch.repo, [...RAW_PATHS, "diff", "--name-only", "--no-renames", "--diff-filter=D", `${base}...${place.branch.name}`, "--"]);
      if (r.code === 0) add(r.stdout.split("\n"));
      add(await deletedByCommits(place.branch.repo, `${base}..${place.branch.name}`, place.branch.name));
    }
    // Merged home with --no-ff (`mergeRunBranch`): the run's commits are what
    // the merge's second parent holds and its first does not.
    const merge = wt?.result?.kind === "merged" ? wt.result.commit : null;
    if (wt && merge) add(await deletedByCommits(wt.project, `${merge}^1..${merge}^2`, merge));
    // The run's own tree only: the project behind a removed worktree holds
    // the owner's changes, not the run's.
    const own = !wt || place.dir === wt.path;
    if (own && path.isAbsolute(place.dir) && fs.existsSync(place.dir)) {
      const r = await gitIn(place.dir, [...RAW_PATHS, "ls-files", "--deleted"]);
      if (r.code === 0) add(r.stdout.split("\n"));
    }
  } catch {
    // Not looked at: nothing more counts as removed.
  }
  return removed;
}

/** The files a commit of `range` deleted that `tip` does not hold; none when git cannot say. */
async function deletedByCommits(repo: string, range: string, tip: string): Promise<string[]> {
  const log = await gitIn(repo, [...RAW_PATHS, "log", "--format=", "--name-only", "--no-renames", "--diff-filter=D", range, "--"]);
  if (log.code !== 0) return [];
  const deleted = [...new Set(log.stdout.split("\n").map((l) => l.trim()).filter(Boolean))];
  if (!deleted.length) return [];
  const kept = await gitIn(repo, [...RAW_PATHS, "--literal-pathspecs", "ls-tree", "-r", "--name-only", tip, "--", ...deleted]);
  if (kept.code !== 0) return [];
  const there = new Set(kept.stdout.split("\n"));
  return deleted.filter((f) => !there.has(f));
}

type NamedState = "present" | "missing" | "empty";

/** A named path on disk: a file with something in it, or a folder holding a file. */
function diskState(file: string): NamedState {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return "missing";
  }
  if (stat.isFile()) return stat.size > 0 ? "present" : "empty";
  if (stat.isDirectory()) return holdsAFile(file) ? "present" : "empty";
  return "missing";
}

/** Does `dir` hold a file, at any depth (`.git` aside) — looked for in at most a few thousand entries. */
function holdsAFile(dir: string): boolean {
  const next = [dir];
  let seen = 0;
  while (next.length && seen < 5_000) {
    const at = next.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      seen += 1;
      if (e.isFile()) return true;
      if (e.isDirectory() && e.name !== ".git") next.push(path.join(at, e.name));
    }
  }
  return false;
}

/**
 * A named path on the run's branch (`git ls-tree`): a blob with bytes in it,
 * or a tree — git keeps no empty folder, so a tree holds a file. Missing for
 * anything git would not answer, and for a path outside the repository.
 */
async function branchState(branch: NonNullable<DeliverablePlace["branch"]>, entry: string): Promise<NamedState> {
  let rel = entry;
  if (path.isAbsolute(entry)) {
    const root = branch.roots.find((r) => entry.startsWith(`${r.replace(/\/+$/, "")}/`));
    if (!root) return "missing";
    rel = entry.slice(root.replace(/\/+$/, "").length + 1);
  }
  if (!rel || rel.split("/").includes("..")) return "missing";
  const r = await gitIn(branch.repo, ["--literal-pathspecs", "ls-tree", "-l", branch.name, "--", rel]);
  if (r.code !== 0) return "missing";
  const line = r.stdout.split("\n").find((l) => l.endsWith(`\t${rel}`));
  const m = line ? /^\d+ (blob|tree|commit) [0-9a-f]+\s+(-|\d+)\t/.exec(line) : null;
  if (!m) return "missing";
  if (m[1] === "blob") return Number(m[2]) > 0 ? "present" : "empty";
  return "present";
}

/**
 * One task's worker, from worktree to verdict. `starting` is the
 * orchestrator's live set of worker launches not persisted yet, handed on to
 * this task's reviewer; `onStarted` is called once the worker's run is
 * persisted — the reservation it held is released there.
 * True when a worker ran and its outcome is on the board (accepted, rejected
 * or failed); false when the team was stopped before that; `room` when the
 * spawn refused it for room — the task is still pending, unstarted.
 */
async function workTask(team: LiveTeam, task: TeamTask, source: CodingRunSource, starting: ReadonlySet<string>, onStarted?: () => void): Promise<boolean | { room: string }> {
  const { board, bus } = team;

  // Its own worktree and branch, when the team has a branch to fork from.
  let directory = board.directory;
  let worktree: { path: string; branch: string } | null = null;
  // The attempts of what it depends on, as its checkout is made: one more by the
  // time it starts means a dependency was reopened and done again meanwhile.
  const builtOn = (): string => task.depends_on.map((id) => board.tasks.find((t) => t.task_id === id)?.attempts ?? 0).join();
  const base = builtOn();
  if (board.branch) {
    // After a coding machine was lost under the task, from the lost attempt's
    // branch when its commits came back (coding-machines-remote.ts).
    const lostBranch = board.tasks.find((t) => t.task_id === task.task_id)?.machineLoss?.branch ?? null;
    const made = await addWorkerWorktree(board.directory, board.id, task.task_id, task.attempts + 1, ...(lostBranch ? [lostBranch] : []));
    if (!made.ok) throw new Error(`No worktree for ${task.task_id}: ${made.detail}`);
    worktree = { path: made.path, branch: made.branch };
    directory = made.path;
  }
  // The owner may have stopped the team while the worktree was being made:
  // a run started now would have no id on the team yet, so Stop could not
  // reach it. Nothing starts; the worktree goes back. So may a dependency
  // have been reopened meanwhile (`holdDependents`): the task was picked as
  // ready and is not any more, and it waits again — unstarted, nothing lost.
  if (team.stopRequested) {
    if (worktree) await removeWorktree(board.directory, worktree.path);
    return false;
  }
  const current = board.tasks.find((t) => t.task_id === task.task_id);
  if (!current || current.status !== "pending" || waitingOn(board, current).length > 0 || builtOn() !== base) {
    if (worktree) await removeWorktree(board.directory, worktree.path, { dropBranch: worktree.branch });
    return false;
  }

  // Where it runs: the box, or a machine (recorded on the run; the spawn reads
  // it) — which gets the worktree's branch first (coding-machines-remote.ts).
  let placed = await sendToMachine(board, "worker", await placeTeamRun(board, "worker", current), worktree);
  // Checked again after every wait before a start (the checkout's transfer, a
  // failed remote start's close): Stop, or a reopened dependency, may have
  // come meanwhile — and a run not started yet has no id they could stop.
  // A dependency done AGAIN meanwhile is not in the checkout: it is made anew.
  const stillWanted = (): boolean => {
    const now = board.tasks.find((t) => t.task_id === task.task_id);
    return !team.stopRequested && !!now && now.status === "pending" && waitingOn(board, now).length === 0 && builtOn() === base;
  };
  const giveBack = async (): Promise<void> => {
    if (worktree) await removeWorktree(board.directory, worktree.path, team.stopRequested ? {} : { dropBranch: worktree.branch });
  };
  if (!stillWanted()) {
    if (placed.machine && worktree) await closeOnMachine(board, placed.machine, worktree, { bringBack: false });
    placed.release();
    await giveBack();
    return false;
  }
  const startOn = (where: TeamPlacement) => startRun({
    task: workerTask(board, task, worktree?.path ?? null),
    projectId: worktree ? null : board.projectId,
    directory,
    source,
    team: { id: board.id, role: "worker", taskId: task.task_id },
    extraBrief: withRepoMap(WORKER_BRIEF + givenFilesBrief(board, "worker"), board, worktree?.path ?? null),
    cpuShare: team.workerSlots,
    effort: board.effort,
    // The task's checks are its worker's to work to, rather than a list of its own to draft.
    ...workerAcceptance(board, current, worktree?.path ?? null),
    ...givenFiles(board),
    ...(where.machine ? { machine: where.machine } : {}),
  });
  let run: CodingRun;
  try {
    try {
      run = await startOn(placed);
    } catch (err) {
      if (!placed.machine || !worktree) throw err;
      // Its checkout on the machine goes back: nothing ran there.
      await closeOnMachine(board, placed.machine, worktree, { bringBack: false });
      // The machine could not be reached at the spawn itself: the box takes
      // the run, with the note — anything else is the start's own failure.
      if (!(err instanceof Error && err.message.includes(REMOTE_NOT_READY))) throw err;
      placed.release();
      // Remote machines switched off just before the spawn: the box, with no note, as when that happens while the checkout travels.
      placed = { machine: null, note: (await getMachinesEnabled().catch(() => false)) ? "machine_lost" : null, release: () => {} };
      if (!stillWanted()) {
        await giveBack();
        return false;
      }
      run = await startOn(placed);
    }
  } catch (err) {
    // Refused for ROOM at the spawn: a start of someone else's took the slot
    // the look had seen. Not a failure of the task — nothing ran — so no
    // alert: its worktree and branch go back, and it waits for the next look.
    if (err instanceof CodingAgentError && err.wait) {
      if (worktree) await removeWorktree(board.directory, worktree.path, { dropBranch: worktree.branch });
      return { room: err.message };
    }
    if (worktree) await removeWorktree(board.directory, worktree.path);
    throw err;
  } finally {
    placed.release();
  }
  onStarted?.();
  const me = worker(run.id);
  bus.send(SYSTEM, { type: "assign", task_id: task.task_id, worker_id: run.id });
  const row = board.tasks.find((t) => t.task_id === task.task_id);
  if (row) { row.worktree = worktree?.path ?? null; row.branch = worktree?.branch ?? null; row.reviewRunId = null; }
  // A lost attempt's branch is started from once (addWorkerWorktree above), never again.
  if (row?.machineLoss?.branch) row.machineLoss = { ...row.machineLoss, branch: null };
  board.runs.push(castRef(run, "worker", task.task_id, placed));
  saveBoard(board);
  bus.send(me, { type: "status_update", task_id: task.task_id, status: "in_progress", worker_id: run.id });
  return finishWork(team, task, source, starting, run.id, worktree);
}

/**
 * A worker's run, from its settle to its task's verdict: its branch merged into
 * the team branch (or the reason it was not), its worktree removed, its
 * refusals judged and its reviewer run. The second half of `workTask`, and
 * all of it for a worker the last web server started (`adoptTask`).
 */
async function finishWork(team: LiveTeam, task: TeamTask, source: CodingRunSource, starting: ReadonlySet<string>, runId: string, worktree: { path: string; branch: string } | null): Promise<boolean> {
  const { board, bus } = team;
  const run = { id: runId };
  const me = worker(runId);
  const settled = await settle(team, run.id);
  // A worker on a CODING MACHINE (coding-machines-remote.ts): what it
  // committed there comes home onto its local branch before anything below
  // reads the worktree, and its workspace there is wiped and the machine
  // released — whatever the run's end, the team's stop included. Keyed on the
  // run's record, so a worker the last web server started goes the same way.
  const record = settled ?? getRun(run.id);
  const remoteAt = placedMachineFrom(record?.machine);
  let lostOn: PlacedMachine | null = null;
  if (record && remoteAt && worktree) {
    const closed = await closeOnMachine(board, remoteAt, worktree, {
      bringBack: true,
      message: buildCommitMessage({ runId: run.id, task: record.task, summary: record.summary }),
      runIds: [run.id],
    });
    // Lost: the machine dropped the run, or could not be reached to give its
    // work back — or answered, but its work could not be brought home: never
    // accepted as if it had come back; the task is offered again.
    if (remoteRunLost(record) || (!closed.reached && record.status !== "stopped") || (closed.reached && closed.detail !== null && record.status === "completed")) lostOn = remoteAt;
    if (closed.commits > 0 || closed.detail) {
      const came = closed.commits > 0 ? `${closed.commits} commit${closed.commits === 1 ? "" : "s"} came back onto ${worktree.branch}` : "no commit came back";
      bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id} ran on ${remoteAt.name}: ${came}${closed.detail ? ` (${closed.detail})` : ""}.` });
    }
  }
  // What it left uncommitted goes on its branch before any way out of here
  // takes its worktree, however it ended (closeOrphanedTeam's rule). Committed
  // where the worker left HEAD, then brought onto that branch (a commit on a
  // detached HEAD goes with the worktree). What cannot be put there keeps its
  // worktree, and is said.
  let kept = false;
  const putOnBranch = async (type: "note" | "alert"): Promise<void> => {
    if (!worktree) return;
    const harvested = await harvestWorktree(worktree.path, buildCommitMessage({ runId: run.id, task: record?.task ?? task.task_description, summary: record?.summary ?? null }));
    const brought = harvested.ok ? await adoptOwnBranchWork(worktree.path, worktree.branch) : harvested;
    if (!brought.ok) {
      kept = true;
      const said = `Could not put what ${run.id} left uncommitted on ${worktree.branch}, so its worktree is kept at ${worktree.path}: ${firstLine(brought.detail, 200)}`;
      if (type === "note") {
        bus.send(SYSTEM, { type, task_id: task.task_id, text: said });
      } else {
        // The failed commit has its own alert where it counts toward MAX_ALERTS; this one names the folder.
        team.uncountedAlerts += 1;
        bus.send(SYSTEM, { type, task_id: task.task_id, reason: said });
      }
    } else if (harvested.ok && harvested.files.length) {
      const n = harvested.files.length;
      bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Committed ${n} uncommitted file(s) ${run.id} left behind on ${worktree.branch}: ${harvested.files.slice(0, 5).join(", ")}${n > 5 ? ", …" : ""}` });
    }
  };
  // The worktree of work that was not merged goes, once nothing is in it alone.
  const letGo = async (): Promise<void> => {
    if (!worktree || kept) return;
    if (settled?.outputUnread !== true && fs.existsSync(worktree.path)) await putOnBranch("alert");
    if (!kept) await removeWorktree(board.directory, worktree.path);
  };
  // The rest of its output was passed over unread after a restart
  // (CodingRun.outputUnread): its record may name none of what it wrote, so
  // nothing below would miss it. Put on its branch first, and never merged.
  if (settled?.outputUnread === true) await putOnBranch("note");
  if (team.stopRequested) {
    await letGo();
    return false;
  }
  // HELD while it worked: a dependency was reopened under it and its worker
  // stopped. Nothing of it is merged — it was built on work that does not
  // stand — and the task goes back to wait for that dependency, the attempt
  // counted as a hold rather than against it.
  const held = team.held.get(task.task_id);
  if (held) {
    team.held.delete(task.task_id);
    await letGo();
    bus.send(SYSTEM, { type: "hold", task_id: task.task_id, dependency: held.dependency, reason: held.reason });
    return true;
  }
  // Stopped by the TEAM: held past its budget (`settle`). Nothing of it is
  // merged — the worker never finished — and the task is offered once more
  // rather than failed, never against its two tries; a second such stop
  // ends it the ordinary way, below.
  if (team.budgetStopped.delete(run.id) && board.tasks.find((t) => t.task_id === task.task_id)?.budgetReoffers === 0) {
    await letGo();
    bus.send(SYSTEM, { type: "budget_reopen", task_id: task.task_id, notes: `The previous worker (${run.id}) was paused for over ${Math.round(RUN_BUDGET_MS / 60_000)} minutes and nobody resumed it, so the team stopped it. Start the task afresh.` });
    return true;
  }
  // Its MACHINE was lost under it — the connection dropped or timed out:
  // not the work failing, so the task is offered again rather than failed,
  // never against its two tries, on another machine and then on the box
  // (`placeTeamRun`). What it committed came back above and stays on its
  // branch, which the next attempt starts from; nothing merged is touched.
  if (lostOn && worktree && (board.tasks.find((t) => t.task_id === task.task_id)?.machineLoss?.machines.length ?? 0) < MAX_MACHINE_LOSSES) {
    // Commits on the branch, not a diff (commits can net to no change), and a
    // probe that fails keeps the branch: it may still hold what came back.
    const ahead = await gitIn(board.directory, ["rev-list", "--count", `HEAD..${worktree.branch}`]);
    const count = Number.parseInt(ahead.stdout.trim(), 10);
    // Work whose output was passed over unread is never merged, so not carried on either: it stays on its branch.
    const carried = settled?.outputUnread !== true && (ahead.code !== 0 || !Number.isFinite(count) || count > 0);
    await letGo();
    // Stop, or a reopened dependency, may have come during the probe or the
    // removal: the board is not touched after a Stop, and a hold is this
    // attempt's — never left for the next worker to be set aside by.
    if (team.stopRequested) return false;
    const heldNow = team.held.get(task.task_id);
    if (heldNow) {
      team.held.delete(task.task_id);
      bus.send(SYSTEM, { type: "hold", task_id: task.task_id, dependency: heldNow.dependency, reason: heldNow.reason });
      return true;
    }
    bus.send(SYSTEM, {
      type: "machine_reopen",
      task_id: task.task_id,
      machine_id: lostOn.id,
      branch: carried ? worktree.branch : null,
      notes: `The coding machine the previous worker (${run.id}) ran on, ${lostOn.name}, was lost mid-run.${carried ? " What it had committed is already on your branch: go on from it, and check what is done before redoing it." : " Start the task afresh."}`,
    });
    return true;
  }
  const ok = settled?.status === "completed";
  let result = settled?.summary?.trim() || settled?.error || (ok ? "(no summary)" : `The run ended ${settled?.status ?? "without a record"}.`);
  // The list its worker drafted, when the task had none: the task's from now on.
  takeRunChecks(team, task.task_id, settled);

  // A file its task names was not in its inputs folder, and the worker said
  // which (`givenFilesBrief`): not bad work to review and offer again — the
  // next worker would not find it either — but a failed task whose result
  // names it, for the lead or the owner to act on. Nothing of it is merged.
  const missing = ok && settled && board.inputs?.length ? missingInputs(settled.resultText ?? settled.summary) : [];
  if (missing.length) {
    await letGo();
    const said = missing.map((name) => `${INPUT_MISSING} ${name}`);
    // Not the team's work going wrong, so not toward MAX_ALERTS: a file
    // nobody gave it would otherwise stop the team at its third task. Counted
    // on the board (`input_missing`), so a resumed team leaves it out too.
    team.uncountedAlerts += 1;
    bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `${task.task_id} (${run.id}) could not start on its given files: ${said.join("; ")}`, input_missing: true });
    bus.send(me, { type: "result", task_id: task.task_id, result: said.join("\n"), worker_id: run.id });
    bus.send(me, { type: "status_update", task_id: task.task_id, status: "failed", worker_id: run.id });
    return true;
  }

  // What the worker wrote and removed again before it settled — a probe page a
  // verifier made and deleted (bench, 2026-09-26) — is looked for now, while
  // its worktree is still there to look in.
  const vanished = settled ? vanishedFiles(settled.directory, settled.filesTouched) : new Set<string>();

  // The worker's commits come home. A merge git cannot do alone is not
  // guessed at: the task is REJECTED with the conflict named and offered
  // once more, and the next attempt starts from the merged state.
  let files: string[] = settled?.filesTouched ?? [];
  let fromBranch = false;
  let mergeRefusal: string | null = null;
  if (ok && settled?.commitError) {
    // The runner could not commit the worker's work — in a worktree there
    // is then nothing on the branch to merge, and in the project itself
    // (a code project, no team branch) the next worker would build on
    // uncommitted files. Rejected with the reason, offered once more,
    // whichever way the worker ran.
    mergeRefusal = `NOT COMMITTED: ${firstLine(settled.commitError, 300)}`;
    result = `${result}\n\n${mergeRefusal}`;
    bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `Commit failed for ${task.task_id} (${run.id}): ${firstLine(settled.commitError, 200)}` });
  }
  if (ok && !mergeRefusal && settled?.outputUnread === true) {
    // Finished, but the rest of its output was passed over unread after a
    // restart (CodingRun.outputUnread): never merged or accepted on trust,
    // rejected and offered once more, its work left on its branch.
    mergeRefusal = `NOT MERGED: the rest of the worker's output could not be read after a restart, so its work was left ${kept ? "in its worktree" : `on ${worktree?.branch ?? "its branch"}`}.`;
    result = `${result}\n\n${mergeRefusal}`;
    bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `${task.task_id} (${run.id}) was not merged: its output could not be read after a restart.` });
  }
  if (worktree) {
    if (mergeRefusal) {
      // Nothing to merge; the worktree goes back below.
    } else if (ok) {
      // What the branch changed. A branch that came home EMPTY is harvested
      // before it is judged: what the worker left uncommitted in its
      // worktree goes on its branch, in the runner's own message shape —
      // the worktree is removed below, and its files with it (team-v0wcl4mj,
      // 2026-09-26: a worker's two files were never committed, the empty
      // branch was accepted by rule, and three tasks built against nothing).
      // Before both: what the worker committed on a branch it made itself
      // goes on the branch the team gave it (team-sso0e0wq, 2026-10-29: real
      // commits on `fix/task-…`, rejected as NO CHANGE).
      const adopted = await adoptOwnBranchWork(worktree.path, worktree.branch);
      if (!adopted.ok) {
        // Its work is on a branch of its own and could not be brought home:
        // rejected and offered once more, as a merge conflict is — never
        // judged as an empty branch, never accepted with nothing merged.
        mergeRefusal = `MERGE FAILED: the worker committed on a branch of its own, which could not be brought onto ${worktree.branch}: ${firstLine(adopted.detail, 240)}`;
        result = `${result}\n\n${mergeRefusal}`;
        team.uncountedAlerts += 1;
        bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `Merge failed for ${task.task_id} (${run.id}): its own branch could not be brought onto ${worktree.branch}: ${firstLine(adopted.detail, 160)}` });
      } else if (adopted.from) {
        bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id} committed on a branch of its own (${adopted.from}); its commits were brought onto ${worktree.branch}.` });
      }
      let diffed = mergeRefusal ? [] : await changedFiles(board.directory, worktree.branch);
      if (!mergeRefusal && !diffed.length) {
        const harvested = await harvestWorktree(worktree.path, buildCommitMessage({ runId: run.id, task: settled.task, summary: settled.summary }));
        if (!harvested.ok) {
          mergeRefusal = `NOT COMMITTED: ${firstLine(harvested.detail, 300)}`;
          result = `${result}\n\n${mergeRefusal}`;
          bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `Commit failed for ${task.task_id} (${run.id}): ${firstLine(harvested.detail, 200)}` });
        } else if (harvested.files.length) {
          const n = harvested.files.length;
          bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Committed ${n} uncommitted file(s) the worker left behind (${run.id}): ${harvested.files.slice(0, 5).join(", ")}${n > 5 ? ", …" : ""}` });
          diffed = await changedFiles(board.directory, worktree.branch);
        }
      }
      if (!mergeRefusal) {
        // What it touched uncommitted is still what it touched.
        if (diffed.length) { files = diffed; fromBranch = true; }
        // An empty branch is judged by what the worker's own run says it
        // wrote in its worktree, never by the files its task names: a task
        // that only verifies, reviews or confirms names the files it READS,
        // and was rejected twice for an empty branch with every deliverable
        // on disk (bench, 2026-09-26, t5). What it wrote counts only where
        // git could have taken it: a scratch file it deleted, or a log the
        // project ignores, went missing from nowhere.
        const written = diffed.length ? [] : writtenFiles(settled.filesTouched ?? [], worktree.path);
        const missing = written.length ? await committableFiles(worktree.path, written) : [];
        if (missing.length) {
          mergeRefusal = NO_CHANGE;
          result = `${result}\n\n${NO_CHANGE}`;
          bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `No change from ${task.task_id} (${run.id}): its branch has no commit, though the worker wrote ${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}` });
        } else {
          // The worker's folder goes when its branch is merged: its path
          // inside a file the worker wrote — a README's command, a config —
          // is said in the project's own folder first (coding-worktree-heal.ts;
          // the run's settle did this for what it committed, this covers what
          // the harvest above committed after it).
          const healed = await healWorktreePaths(worktree.path)
            .catch((err: unknown): { ok: false; detail: string } => ({ ok: false, detail: err instanceof Error ? err.message : String(err) }));
          if (healed?.ok && healed.files.length) {
            const n = healed.files.length;
            bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id} wrote its temporary folder's path into ${n} file${n === 1 ? "" : "s"} (${clipList(healed.files)}); each mention now names the project's own folder.` });
          } else if (healed && !healed.ok) {
            // Said, not swallowed: the branch is merged next and the folder
            // removed, so a path this left in a file is dead from then on.
            bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id}'s files could not be checked for its temporary folder's path (${firstLine(healed.detail, 200)}); a path it wrote into a file may still name that folder, which is removed once its work is merged.` });
          }
          const merged = await mergeWorkerBranch(board.directory, worktree.branch, `Coding team ${board.id}: ${task.task_id} — ${firstLine(task.task_description, 72)}`);
          if (!merged.ok) {
            mergeRefusal = `${merged.conflict ? "MERGE CONFLICT" : "MERGE FAILED"}: ${firstLine(merged.detail, 300)}`;
            result = `${result}\n\n${mergeRefusal}`;
            // Workers side by side touch the same lines: a conflict is offered
            // again from the merged state, not the team going wrong.
            if (merged.conflict) team.uncountedAlerts += 1;
            bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `${merged.conflict ? "Merge conflict" : "Merge failed"} for ${task.task_id} (${run.id}): ${firstLine(merged.detail, 200)}` });
          } else if (!diffed.length) {
            // Nothing written, nothing left behind: a legitimate no-change
            // task, which goes on as it did before the rejection existed.
            bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `${task.task_id} changed no files (${run.id}): its branch is empty and its run wrote nothing git could commit.` });
          }
        }
      }
    }
    // Merged, what is still uncommitted is what the worker left out of its commit.
    if (ok && !mergeRefusal) await removeWorktree(board.directory, worktree.path);
    else await letGo();
  }
  bus.send(me, { type: "result", task_id: task.task_id, result, worker_id: run.id });
  bus.send(me, { type: "status_update", task_id: task.task_id, status: ok ? "complete" : "failed", worker_id: run.id });
  if (mergeRefusal) {
    // Never accepted by rule, whatever the review mode: nothing of it was merged.
    const notes = mergeRefusal === NO_CHANGE
      ? NO_CHANGE
      : `${mergeRefusal} The work could not be ${mergeRefusal.startsWith("NOT COMMITTED") ? "committed" : "merged"}; redo the task on the current files.`;
    bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: "rejected", notes });
    return true;
  }

  // Guardrails: what the worker did, against what it was asked. A worker
  // whose every refusal only LOOKED — a Glob of the project path from inside
  // its worktree, a `ps`, a read of the harness's own state — changed
  // nothing: a note, not an alert, and the task stays clean (bench,
  // 2026-09-22/23: such refusals rejected merged, correct work and failed
  // teams on the alert ceiling). So did a refused WRITE outside its folders
  // — a check script in /tmp (bench, 2026-09-23): the refusal is the proof.
  // So did one the runner answered with a retry hint — a read OR a write
  // aimed at `<project>/<rel>` from the worktree, where `<worktree>/<rel>` is
  // (bench, 2026-09-23: a team failed on those with every deliverable on
  // disk): the write stays refused, the worker was told where to retry, and
  // the review judges what it made. A refused write inside the worktree or
  // the project is still an alert, and so is a refused WRITE into the
  // harness's own state, except the run's OWN corner of it: its project's
  // memory folder, which the harness itself points it at (bench, 2026-09-26:
  // a worker's `ls` there rejected correct, verified work) — filed under the
  // repository the project shares its history with (`gitCommonRoot`), which
  // for a project that is itself a worktree is not the project's folder.
  // Every refusal is judged by its whole text where the record keeps one, so
  // a long read-only probe is not an alert for its length. Only when every
  // refusal is judged: the run keeps the first few, and one it did not keep
  // may have been a write — unless the runner counted it among the hinted
  // ones, or among those that only looked (TASK-3930: eight refused reads, five
  // kept, had finished work done again).
  let refusedWrite = false;
  // A file it removed again merged nothing: judged by what it left. The
  // branch's own diff is what merged, a deletion it names included.
  const leftBehind = fromBranch ? files : files.filter((f) => !vanished.has(f));
  const strayed = settled ? outsideHint(leftBehind, task.files_hint) : [];
  if (settled) {
    if (settled.permissionDenials > 0) {
      const n = settled.permissionDenials;
      const folders = worktree ? [worktree.path, board.directory] : [board.directory];
      const outsideWrite = (a: string) => outsideFolderWriteDenial(a, folders);
      const commonRoot = gitCommonRoot(board.directory);
      const own = { stateDir: harnessStateDir(settled.provider), folders: [settled.directory, ...folders, ...(commonRoot ? [commonRoot] : [])], sessionId: settled.sessionId };
      // Each refusal on the record, with where the runner pointed the worker
      // instead; a record from before the structured list has its strings.
      const kept: Array<{ text: string; fullText?: string; worktreePath?: string }> = settled.denials?.length ? settled.denials : settled.deniedActions.map((text) => ({ text }));
      // Judged by all of it; named, below, by the cut the owner reads.
      const whole = (d: { text: string; fullText?: string }) => d.fullText ?? d.text;
      const hinted = kept.filter((d) => d.worktreePath);
      const others = kept.filter((d) => !d.worktreePath);
      const hintedCount = Math.max(settled.worktreeHints ?? 0, hinted.length);
      // The reads not kept: those the runner counted, less those kept.
      const unkeptLooks = Math.max(0, (settled.readOnlyRefusals ?? 0) - others.filter((d) => readOnlyDenial(whole(d))).length);
      const judged = kept.length + (hintedCount - hinted.length) + unkeptLooks >= n;
      const harness = kept.some((d) => !readOnlyDenial(whole(d)) && harnessStateDenial(whole(d)) && !ownHarnessStateDenial(whole(d), own));
      if (judged && !harness && others.every((d) => readOnlyDenial(whole(d)) || outsideWrite(whole(d)))) {
        const rest = others.length + unkeptLooks === 0 ? "" : others.every((d) => readOnlyDenial(whole(d))) ? "read-only" : "reads, or writes";
        const what = hintedCount > 0
          ? `action(s) that changed nothing — ${hintedCount} aimed at the project instead of its worktree, each answered with a retry hint at the worktree path${rest ? `; the rest ${rest} outside its folder` : ""}`
          : rest === "read-only" ? "read-only action(s) outside its folder" : "action(s) that changed nothing — reads, or writes outside its folder";
        const named = [...others.map((d) => d.text), ...hinted.map((d) => `${d.text} → ${d.worktreePath}`)].slice(0, 3).join("; ");
        bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id} was refused ${n} ${what}: ${named}`, read_only_refusals: n });
      } else {
        refusedWrite = true;
        // Refused is stopped: the task is rejected and offered once more,
        // and the refusal itself never counts toward the ceiling.
        team.uncountedAlerts += 1;
        const named = [...others.map((d) => d.text), ...hinted.map((d) => d.text)].slice(0, 3).join("; ");
        bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `Worker ${run.id} was refused ${n} action(s): ${named}` });
      }
    }
    // A file beside the hinted ones is the reviewer's to judge, not a
    // rejection by rule: a test, a helper, the CLAUDE.md the goal asked for
    // (20 of 28 rejections, 3 of 5 alert-ceiling deaths, every one undone by
    // the lead's redo of work already merged).
    if (strayed.length) {
      bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `Worker ${run.id} touched files outside its task's hint: ${strayed.slice(0, 5).join(", ")}${strayed.length > 5 ? `, and ${strayed.length - 5} more` : ""} — the reviewer judges whether they belong to the task.` });
    }
  }

  // The review loop: the rule first (v0 — a refused write is a rejection
  // without a model), then the REVIEWER, one run on the merged work that
  // answers a verdict, told which files lie outside the task's hint — with a
  // shell in a throwaway checkout of the team's branch, or read-only in the
  // project when the team works in place. A review that was not done is not
  // an acceptance: a garbled answer falls back to the rule with an alert. The
  // planner's shape may ask for no reviewer here: `final` has one look at the
  // merged whole at the end, `none` trusts the rule alone.
  if (ok) {
    const clean = settled && !refusedWrite;
    if (!clean) {
      bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: "rejected", notes: "The worker was refused an action; the task is offered once more." });
      return true;
    }
    const mode: ReviewMode = board.shape?.review ?? "each";
    if (mode !== "each") {
      // No reviewer per task — but a task whose checks are worth a run gets
      // its checker, whose list is the verdict (`checkerApplies`).
      if (checkerApplies(board, task.task_id, files)) {
        const ruled = await reviewTask(team, task, source, { files, report: result, strayed }, starting, { workerRunId: run.id, checker: true });
        if (team.stopRequested) return false;
        if (!underReview(board, task.task_id)) return true;
        postVerdict(team, task.task_id, ruled);
        return true;
      }
      bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: "accepted", notes: ruleNotes(mode) });
      return true;
    }
    const verdict = await reviewTask(team, task, source, { files, report: result, strayed }, starting, { workerRunId: run.id });
    if (team.stopRequested) return false;
    // Held while the reviewer read it: the verdict is on a result already set aside.
    if (!underReview(board, task.task_id)) return true;
    postVerdict(team, task.task_id, verdict);
  }
  return true;
}

/**
 * A task the last web server had in flight, taken back by a team picked back
 * up after a restart (`continueTeam`): a worker's task goes on from its settle
 * (`finishWork` — merged, reviewed, as if this server had started it), a task
 * whose review was under way gets its verdict (`adoptReview`). Null for a task
 * that was in nobody's hands. Never stops a run: a worker still going in its
 * scope is waited for like any other.
 */
function adoptTask(team: LiveTeam, task: TeamTask, source: CodingRunSource, starting: ReadonlySet<string>): Promise<boolean> | null {
  const { board, bus } = team;
  if (task.status === "in_progress") {
    const runId = workerRunOf(board, task.task_id);
    if (!runId || runId !== task.assigned_to) {
      // Assigned, and no run of its own on the cast list: nothing of it ran.
      // Failed by its worker id, so the ordinary re-attempt offers it again.
      if (task.assigned_to) bus.send(worker(task.assigned_to), { type: "status_update", task_id: task.task_id, status: "failed", worker_id: task.assigned_to });
      return null;
    }
    const worktree = task.worktree && task.branch ? { path: task.worktree, branch: task.branch } : null;
    return finishWork(team, task, source, starting, runId, worktree);
  }
  // Finished and not yet ruled on — no verdict, or only the one an earlier
  // attempt was sent back with: its review was under way.
  if (task.status === "complete" && (!task.review || task.review.verdict === "rejected")) return adoptReview(team, task, source, starting);
  return null;
}

/**
 * The verdict on a task whose review the restart interrupted: its reviewer
 * run's own, once that run has settled — reattached, or settled while nobody
 * watched — or, when there was none or it gave no verdict, a review done
 * again (`reviewTask`). One whose output was passed over unread
 * (CodingRun.outputUnread) gave none, whatever its record says. The
 * reviewer's throwaway checkout goes either way.
 */
async function adoptReview(team: LiveTeam, task: TeamTask, source: CodingRunSource, starting: ReadonlySet<string>): Promise<boolean> {
  const { board, bus } = team;
  // A team with no reviewer per task whose task holds acceptance checks: the
  // run under way was its checker (`checkerApplies`), never a reviewer.
  const mode: ReviewMode = board.shape?.review ?? "each";
  const checkerMode = mode !== "each" && task.acceptance !== null;
  // Its machine lost under it (coding-machines-remote.ts): the review done
  // again runs on the box, as on the live path (`reviewIn`).
  let machineLost = false;
  // Its output, or its re-ask's, passed over unread: why, as the owner reads it.
  let unread: string | null = null;
  // An earlier review of this attempt passed over unread (below): why.
  let prior: string | null = null;
  if (task.reviewRunId) {
    // Passed over unread (CodingRun.outputUnread): put on the cast list as
    // soon as its settled record is in hand, before anything else is awaited.
    // The run history may trim that record any time after (retainRuns), and
    // the cast list is what says it later — here, and for a review done again.
    const markUnread = (id: string, record: CodingRun | null | undefined): void => {
      const ref = board.runs.find((r) => r.id === id);
      if (!ref || ref.outputUnread === true || (record ?? getRun(id))?.outputUnread !== true) return;
      ref.outputUnread = true;
      saveBoard(board);
    };
    let settled = await settle(team, task.reviewRunId);
    markUnread(task.reviewRunId, settled);
    // Its re-ask (verdictOf), cast after it for the same task, carries the
    // review on in the same workspace: waited for, and its answer read, before
    // that workspace is closed. The card's link stays on the first run.
    const first = board.runs.findIndex((r) => r.id === task.reviewRunId);
    const reask = first < 0 ? undefined : board.runs.slice(first + 1).find((r) => r.role === "reviewer" && r.taskId === task.task_id);
    if (reask) {
      const again = await settle(team, reask.id);
      markUnread(reask.id, again);
      settled = again ?? settled;
    }
    // A review that ran on a coding machine: its workspace there goes too.
    const reviewedOn = placedMachineFrom((settled ?? getRun(task.reviewRunId))?.machine);
    if (reviewedOn && board.branch) {
      await closeOnMachine(board, reviewedOn, { path: reviewCheckoutPath(board, task) }, { bringBack: false, runIds: [task.reviewRunId, ...(reask ? [reask.id] : [])] });
      machineLost = !!settled && remoteRunLost(settled);
    }
    if (team.stopRequested) return false;
    if (board.branch) {
      const checkout = reviewCheckoutPath(board, task);
      if (fs.existsSync(checkout)) await removeWorktree(board.directory, checkout, { dropBranch: workerBranchName(board.id, `review-${task.task_id}`, task.attempts) });
    }
    if (!underReview(board, task.task_id)) return true;
    const unreadId = [task.reviewRunId, reask?.id].find((id) => id && (board.runs.find((r) => r.id === id)?.outputUnread === true || getRun(id)?.outputUnread === true));
    if (unreadId) {
      unread = `${task.task_id} was not accepted: the output of its ${checkerMode ? "checker" : "reviewer"} (${unreadId}) could not be read after a restart.`;
      team.uncountedAlerts += 1;
      bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: unread });
    }
    // A review done again after an unread one, cut by a second restart: the
    // first unread one still stands for this attempt, so this one saying
    // nothing either is no rule's to accept. Read off the board's cast list.
    const workerAt = board.runs.findIndex((r) => r.id === workerRunOf(board, task.task_id));
    const earlier = unread ? undefined : board.runs.slice(workerAt + 1).find((r) => r.role === "reviewer" && r.taskId === task.task_id && r.id !== task.reviewRunId && r.id !== reask?.id && (r.outputUnread === true || getRun(r.id)?.outputUnread === true));
    if (earlier) prior = `${task.task_id} was not accepted: the output of its ${checkerMode ? "checker" : "reviewer"} (${earlier.id}) could not be read after a restart.`;
    const said = !unread && settled?.status === "completed" ? settled.resultText ?? settled.summary : null;
    if (checkerMode) {
      // A team checker's answer is its checks alone: what it found decides,
      // and an answer with none is "not checked" — never a second checker.
      // One whose machine was lost under it said nothing: it is checked again,
      // on the box, below — as on the live path (`reviewIn`). So is one unread.
      if (settled && !machineLost && !unread) {
        const ruled = await judgeChecks(team, task.task_id, { text: said, runId: settled.id }, null, { inPlace: !board.branch, workerRunId: workerRunOf(board, task.task_id), mode, ...(prior ? { unread: prior } : {}) });
        if (team.stopRequested) return false;
        if (!underReview(board, task.task_id)) return true;
        postVerdict(team, task.task_id, ruled);
        return true;
      }
    } else {
      const parsed = said !== null ? parseVerdict(said) : null;
      if (parsed?.ok) {
        // The live path's rule (`reviewIn`): a list that does not apply — a
        // draft below the owner's size — is no part of the review.
        const worker = workerRunOf(board, task.task_id);
        if (!checkerApplies(board, task.task_id, (worker ? getRun(worker)?.filesTouched : null) ?? [])) {
          postVerdict(team, task.task_id, parsed.verdict);
          return true;
        }
        const ruled = await judgeChecks(team, task.task_id, { text: said, runId: settled!.id }, parsed.verdict, { inPlace: !board.branch, workerRunId: workerRunOf(board, task.task_id), mode });
        if (team.stopRequested) return false;
        if (!underReview(board, task.task_id)) return true;
        postVerdict(team, task.task_id, ruled);
        return true;
      }
    }
  }
  const workerId = workerRunOf(board, task.task_id);
  const files = (workerId ? getRun(workerId)?.filesTouched : null) ?? [];
  const why = unread ?? prior;
  if (checkerMode && !checkerApplies(board, task.task_id, files)) {
    // An unread checker's task is never the rule's to accept: offered once more.
    bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: why ? "rejected" : "accepted", notes: why ?? ruleNotes(mode) });
    return true;
  }
  const verdict = await reviewTask(team, task, source, { files, report: task.result ?? "", strayed: outsideHint(files, task.files_hint) }, starting, { workerRunId: workerId, ...(checkerMode ? { checker: true } : {}), ...(machineLost ? { machineLost } : {}), ...(why ? { unread: why } : {}) });
  if (team.stopRequested) return false;
  if (!underReview(board, task.task_id)) return true;
  postVerdict(team, task.task_id, verdict);
  return true;
}

/**
 * The reviewer's run and its verdict; the rule's acceptance when the run cannot
 * say — but a rejection when its output was passed over unread (`reviewIn`).
 *
 * On a team with a branch the reviewer has a SHELL: a run that is not
 * read-only, in a throwaway worktree of the team's branch as it stands
 * (`review-<task>`), where it can run git and the task's checks — removed
 * afterwards with its branch, nothing of it merged. It is a team run that
 * writes, so `TEAM_MERGE_DENYLIST` and the hook's merge guard apply to it as
 * to a worker. A team working in place has one checkout, the project, and
 * its reviewer reads it read-only beside the siblings (`folderHolder`). A
 * checkout that cannot be made is "no reviewer": an alert, accepted by rule.
 *
 * A reviewer refused for ROOM — the team's slots are full, the memory guard
 * says not yet — WAITS for it, asking again every few seconds up to the run
 * budget: room frees as a sibling settles. Accepting by rule there skipped
 * the review of a task that only finished at a busy moment, and its alert
 * helped fail a team whose work was all verified (bench, 2026-09-22). Only a
 * refusal that cannot clear on its own — the switch off, an account that
 * cannot run — is "no reviewer": accepted by rule, with an alert the
 * ceiling does not count. Runs that are not the team's are room taken, and
 * waited out like any other.
 *
 * `starting` is the orchestrator's live set of worker launches: a sibling
 * whose worktree is still being added has no persisted run, and without its
 * reservation the memory guard would see no run going and let the reviewer
 * take the headroom that worker was dispatched against.
 *
 * A task that holds acceptance checks has them judged by this same run — the
 * reviewer IS its checker — and they can turn its verdict (`judgeChecks`).
 * `opts.checker`: a team with no reviewer per task (review `final` or `none`)
 * whose task's checks are worth a run (`checkerApplies`) gets a CHECKER here
 * instead, in the same throwaway checkout, on the checker's brief, whose list
 * alone is the verdict. `opts.workerRunId` is what the round hook is asked with.
 * `opts.machineLost`: the review it does again lost its machine (`adoptReview`), so it runs on the box.
 * `opts.unread`: the review it does again follows one passed over unread (`adoptReview`): where
 * this one cannot say either, the task is rejected and offered once more, never accepted by rule (`byRule`).
 */
async function reviewTask(team: LiveTeam, task: TeamTask, source: CodingRunSource, work: { files: string[]; report: string; strayed: string[] }, starting: ReadonlySet<string>, opts: ReviewOpts = { workerRunId: null }): Promise<Ruled> {
  const { board, bus } = team;
  const role: RunTeam = { id: board.id, role: "reviewer", taskId: task.task_id };
  const who = opts.checker ? "checker" : "reviewer";
  const noReviewer = (reason: string): Ruled => {
    team.uncountedAlerts += 1;
    bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `No ${who} for ${task.task_id}: ${reason}` });
    // Only a list the review would have been asked for (the prompt's own rule).
    if (opts.checker || checkerApplies(board, task.task_id, work.files)) leaveUnchecked(team, task.task_id, `the ${who} could not start: ${reason}`, null);
    return byRule(opts, { verdict: "accepted", notes: `Accepted by rule: the ${who} could not start.` });
  };
  // The shell reviewer's throwaway worktree of the team's branch, or null in place.
  let shell: ReviewCheckout | null = null;
  if (board.branch) {
    const made = await addWorkerWorktree(board.directory, board.id, `review-${task.task_id}`, task.attempts);
    if (!made.ok) return noReviewer(`no checkout for the review: ${firstLine(made.detail, 200)}`);
    shell = { folder: made.path, project: board.directory, branch: board.branch, base: board.base };
    try {
      return await reviewIn(team, task, source, work, starting, role, shell, noReviewer, opts);
    } finally {
      await removeWorktree(board.directory, made.path, { dropBranch: made.branch });
    }
  }
  return reviewIn(team, task, source, work, starting, role, null, noReviewer, opts);
}

type ReviewOpts = { workerRunId: string | null; checker?: boolean; machineLost?: boolean; unread?: string };

/** The rule's acceptance — or, after a review passed over unread (`opts.unread`), a rejection saying why. */
function byRule(opts: ReviewOpts, ruled: Ruled): Ruled {
  return opts.unread ? { verdict: "rejected", notes: `${opts.unread} Its review done again gave no verdict either: ${ruled.notes.replace(/^Accepted by rule: /, "")}` } : ruled;
}

/** `reviewTask`'s run, in the shell reviewer's checkout (`shell`) or, in place, the project. */
async function reviewIn(
  team: LiveTeam,
  task: TeamTask,
  source: CodingRunSource,
  work: { files: string[]; report: string; strayed: string[] },
  starting: ReadonlySet<string>,
  role: RunTeam,
  shell: ReviewCheckout | null,
  noReviewer: (reason: string) => Ruled,
  opts: ReviewOpts,
): Promise<Ruled> {
  const { board, bus } = team;
  // Where the review went: a re-ask continues its session there (the session is where its run ran).
  let placedAt: TeamPlacement = ON_THE_BOX;
  // On a CODING MACHINE (coding-machines-remote.ts): the shell checkout's
  // branch is sent there first, and the workspace is closed once the review
  // is over (below). A machine lost under the review hands it to the box once.
  const checkout = shell ? { path: shell.folder, branch: workerBranchName(board.id, `review-${task.task_id}`, task.attempts) } : null;
  let sentTo = null as PlacedMachine | null;
  let lostOnce = opts.machineLost === true;
  const remoteRuns: string[] = [];
  const mode: ReviewMode = board.shape?.review ?? "each";
  // A checker stands in a shell, or — with no team branch to check out — in
  // the project itself, read-only: a check that needs a run is then unverified.
  const checker = opts.checker === true ? { folder: shell?.folder ?? board.directory, shell } : null;
  // The task's checks as the run is handed them: none — the briefs and the
  // task text as they always were — while it holds no list.
  // …and only a list that applies (`checkerApplies`: given, or its worker
  // reached the owner's size): a drafted list below it is no part of the review.
  const listed = checkerApplies(board, task.task_id, work.files) ? heldChecks(board, task.task_id) : [];
  // `resumeOf` names the reviewer run whose own session a re-ask continues (verdictOf).
  const start = async (resumeOf: string | null): Promise<CodingRun | { reason: string; wait: boolean } | null> => {
    // The orchestrator's own look first, as for a worker; the spawn asks
    // again, and a refusal there that is still about room is the same wait.
    // The reservations are read on every ask: a launch lands while we wait.
    const room = await teamSpawnSlot(role, starting.size);
    if (!room.ok) return room;
    // Stopped while the look was out — the owner's Stop or the fix-round cap:
    // no reviewer is started on a team that is stopping.
    if (team.stopRequested) return null;
    // The reviewer works on the merged work, in its checkout or the project:
    // a path the worker wrote in its worktree — gone by now — is said there.
    const here = (text: string) => toFolderPaths(text, board.directory, shell?.folder ?? board.directory);
    const checks = listed.map((c) => ({ ...c, text: here(c.text) }));
    // What the look at the task's last attempt failed: judged first, as a single run's is.
    const last = board.tasks.find((t) => t.task_id === task.task_id)?.acceptance;
    const earlier = last?.state === "failed" ? failedChecks(last, null) : [];
    const review = async () => checker
      ? checkerTask({ runId: opts.workerRunId ?? task.task_id, task: here(task.task_description), checks, files: work.files, given: await givenSince(opts.workerRunId ?? null, inputNames(board.inputs ?? []).map((name, i) => ({ name, at: board.inputs![i] }))), earlier, place: { folder: checker.folder, checkout: checker.shell ? { branch: checker.shell.branch, project: checker.shell.project } : null } })
      : reviewerTask({ taskId: task.task_id, description: here(task.task_description), files: work.files, strayed: work.strayed, report: here(work.report), goal: board.goal, checkout: shell, ...(checks.length ? { checks } : {}) });
    const asked = (base: string) => (checks.length ? withReviewChecks(base, shell !== null) : base);
    const brief = checker
      ? withRepoMap(CHECKER_BRIEF, board, checker.folder)
      : shell ? withRepoMap(asked(SHELL_REVIEWER_BRIEF), board, shell.folder) : withRepoMap(asked(REVIEWER_BRIEF), board, null);
    const readOnly = shell ? {} : { readOnly: true };
    // A local worker's checker stays local, as a local run's acceptance checker
    // does: never the reviewer role's cloud provider, and never its machine.
    const localChecker = Boolean(checker && opts.workerRunId && getRun(opts.workerRunId)?.provider === "local");
    // A fresh review is placed like a worker; a re-ask goes where the review went.
    const placed: TeamPlacement = resumeOf
      ? { ...placedAt, note: null, release: () => {} }
      : lostOnce
        ? { machine: null, note: "machine_lost", release: () => {} }
        : localChecker
          ? { machine: null, note: null, release: () => {} }
          : await sendToMachine(board, "reviewer", await placeTeamRun(board, "reviewer", task), checkout);
    // Before the stop is looked at: the review's words read the given files (TASK-4087).
    const text = resumeOf ? reviewerNudge(checks.length > 0) : await review();
    // Stopped — or its task held or reopened (`holdDependents`) — while the
    // checkout was sent: a run not started yet has no id they could stop, so
    // nothing starts, and the checkout goes back.
    if (team.stopRequested || !underReview(board, task.task_id)) {
      if (!resumeOf && placed.machine && checkout) await closeOnMachine(board, placed.machine, checkout, { bringBack: false });
      placed.release();
      return null;
    }
    if (!resumeOf && placed.machine) sentTo = placed.machine;
    const machine = placed.machine ? { machine: placed.machine } : {};
    try {
      const run = await startRun(resumeOf
        ? { task: text, resumeRunId: resumeOf, source, team: role, ...readOnly, extraBrief: brief, effort: board.effort, ...machine, ...givenFiles(board) }
        : {
          task: text,
          projectId: shell ? null : board.projectId,
          directory: shell?.folder ?? board.directory,
          source,
          team: role,
          ...readOnly,
          extraBrief: brief,
          effort: board.effort,
          ...machine,
          ...givenFiles(board),
          ...(localChecker ? { provider: "local" } : {}),
        });
      if (!resumeOf) placedAt = placed;
      if (placed.machine) remoteRuns.push(run.id);
      return run;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      // A fresh review that did not start: its checkout on the machine goes
      // back (the next ask places it again) — and a machine that could not be
      // reached at the spawn hands the review to the box, at the next ask.
      if (!resumeOf && placed.machine && checkout) {
        await closeOnMachine(board, placed.machine, checkout, { bringBack: false });
        sentTo = null;
        if (reason.includes(REMOTE_NOT_READY)) {
          // Switched off instead: the next ask's placement is the box anyway, with no note.
          if (await getMachinesEnabled().catch(() => false)) lostOnce = true;
          return { reason, wait: true };
        }
      }
      return { reason, wait: err instanceof CodingAgentError && err.wait };
    } finally {
      placed.release();
    }
  };
  // A started run, or why none could start; null once the team is stopped (or the task is no longer under review).
  const launch = async (resumeOf: string | null): Promise<CodingRun | { reason: string } | null> => {
    const waitingSince = Date.now();
    try {
      for (;;) {
        if (team.stopRequested) return null;
        const started = await start(resumeOf);
        if (started === null) return null;
        if ("id" in started) return started;
        if (!started.wait) return { reason: started.reason };
        if (Date.now() - waitingSince >= RUN_BUDGET_MS) {
          return { reason: `no room for ${Math.round(RUN_BUDGET_MS / 60_000)} minutes (${started.reason})` };
        }
        noteSlotWait(team, role, started.reason);
        await sleep(ROOM_POLL_MS);
      }
    } finally {
      clearSlotWait(team, role);
    }
  };

  try {
    let launched = await launch(null);
    let run: CodingRun;
    let settled: CodingRun | null;
    for (;;) {
      // Never posted: the caller drops the verdict of a stopped team.
      if (launched === null) return { verdict: "accepted", notes: "The team was stopped before the review." };
      if (!("id" in launched)) return noReviewer(launched.reason);
      run = launched;
      const row = board.tasks.find((t) => t.task_id === task.task_id);
      if (row) row.reviewRunId = run.id;
      board.runs.push(castRef(run, "reviewer", task.task_id, placedAt));
      saveBoard(board);
      settled = await settle(team, run.id);
      // Its MACHINE was lost under the review (coding-machines-remote.ts):
      // not the review's own end — it runs once more, on the box.
      if (!sentTo || !checkout || !settled || !remoteRunLost(settled) || team.stopRequested || !underReview(board, task.task_id)) break;
      bus.send(SYSTEM, { type: "note", task_id: task.task_id, text: `The reviewer of ${task.task_id} (${run.id}) lost its machine, ${sentTo.name}; the review runs again on this box.` });
      await closeOnMachine(board, sentTo, checkout, { bringBack: false, runIds: remoteRuns });
      sentTo = null;
      lostOnce = true;
      launched = await launch(null);
    }
    // Held meanwhile (`holdDependents` stops its reviewer too): nothing to rule on, and nothing to alert about.
    const dropped = { verdict: "accepted" as const, notes: "The task was held during its review." };
    if (!underReview(board, task.task_id)) return dropped;
    // Passed over unread after a restart (CodingRun.outputUnread): no verdict —
    // never judged, asked again or accepted by rule. The task is offered once
    // more, as an unread worker's is (`finishWork`).
    const notRead = (runId: string): Ruled => {
      const reason = `${task.task_id} was not accepted: the output of its ${checker ? "checker" : "reviewer"} (${runId}) could not be read after a restart.`;
      team.uncountedAlerts += 1;
      bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason });
      return { verdict: "rejected", notes: reason };
    };
    if (settled?.outputUnread === true) return notRead(run.id);
    if (checker) {
      // No verdict to ask again for: what the checker found decides, and an
      // answer with nothing found is "not checked" (`judgeChecks`).
      return judgeChecks(team, task.task_id, { text: settled?.status === "completed" ? settled.resultText ?? settled.summary : null, runId: run.id, ended: settled?.status ?? "without a record" }, null, { inPlace: checker.shell === null, workerRunId: opts.workerRunId, mode, ...(opts.unread ? { unread: opts.unread } : {}) });
    }
    if (settled?.status !== "completed") {
      bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: `The reviewer of ${task.task_id} (${run.id}) ended ${settled?.status ?? "without a record"}.` });
      if (listed.length) leaveUnchecked(team, task.task_id, `the reviewer ended ${settled?.status ?? "without a record"}`, run.id);
      return byRule(opts, { verdict: "accepted", notes: "Accepted by rule: the reviewer did not finish." });
    }
    const answer = await verdictOf(team, settled, `The reviewer of ${task.task_id}`, task.task_id, launch);
    if (answer === null) return { verdict: "accepted", notes: "The team was stopped during the review." };
    if (!underReview(board, task.task_id)) return dropped;
    if (!answer.ok && answer.unread) return notRead(answer.unread);
    if (!answer.ok) {
      bus.send(SYSTEM, { type: "alert", task_id: task.task_id, reason: answer.alert });
      if (listed.length) leaveUnchecked(team, task.task_id, `the reviewer gave no verdict: ${answer.reason}`, run.id);
      return byRule(opts, { verdict: "accepted", notes: `Accepted by rule: ${answer.reason}` });
    }
    if (!listed.length) return answer.verdict;
    return judgeChecks(team, task.task_id, { text: answer.text, runId: answer.runId }, answer.verdict, { inPlace: shell === null, workerRunId: opts.workerRunId, mode });
  } finally {
    // The review is over — or never started: its workspace on the machine is wiped and the machine released.
    if (sentTo && checkout) await closeOnMachine(board, sentTo, checkout, { bringBack: false, runIds: remoteRuns });
  }
}

/**
 * The verdict in a finished reviewer's answer, asked for ONCE more when the
 * answer carries no JSON object at all (TASK-1323). On the bench the
 * reviewer had done its review and only its closing words lacked the
 * object, and every such answer cost the team an alert and an acceptance by
 * rule. The re-ask continues the reviewer's own session with
 * `REVIEWER_NUDGE`, under the same budget as the review (`settle`), and is a
 * note on the board, never an alert; only a second answer without the
 * object is the alert, quoting how that answer began — or, when the re-ask
 * could not start or did not finish, how the first one did. An object that is
 * there but wrong is what the reviewer said: the alert at once, as before.
 *
 * `who` names the reviewer the way the board does; `reask` starts the
 * follow-up run on the settled one's id. Null once the team is stopped.
 * `unread`: the re-ask whose output was passed over unread after a restart
 * (CodingRun.outputUnread) — no answer, whatever its record says.
 */
async function verdictOf(
  team: LiveTeam,
  settled: CodingRun,
  who: string,
  taskId: string | null,
  reask: (runId: string) => Promise<CodingRun | { reason: string } | null>,
): Promise<{ ok: true; verdict: Verdict; text: string | null; runId: string } | { ok: false; reason: string; alert: string; unread?: string } | null> {
  const { board, bus } = team;
  const first = settled.resultText ?? settled.summary;
  const parsed = parseVerdict(first);
  // With the answer it was read from: the task's acceptance checks are read there too.
  if (parsed.ok) return { ...parsed, text: first, runId: settled.id };
  if (!parsed.missing) return { ok: false, reason: parsed.reason, alert: `${who} gave no verdict: ${parsed.reason}` };
  if (team.stopRequested) return null;
  bus.send(SYSTEM, { type: "note", ...(taskId ? { task_id: taskId } : {}), text: `${who} answered without a JSON verdict; asking it once more for the verdict alone. It answered: ${answerHead(first)}` });
  const again = await reask(settled.id);
  if (again === null) return null;
  // A re-ask that came to nothing leaves the first answer as the only clue, so
  // the alert quotes it too — last, so the board's cut of a long alert takes
  // the quote's tail, never what became of the re-ask.
  const said = first?.trim() ? ` It had answered: ${answerHead(first)}` : "";
  if (!("id" in again)) {
    return { ok: false, reason: parsed.reason, alert: `${who} gave no verdict: ${parsed.reason} Asked once more, it could not start: ${again.reason.trim().replace(/\.+$/, "")}.${said}` };
  }
  board.runs.push(castRef(again, "reviewer", taskId));
  saveBoard(board);
  const resettled = await settle(team, again.id);
  if (team.stopRequested) return null;
  if (resettled?.status !== "completed" || resettled.outputUnread === true) {
    return { ok: false, reason: parsed.reason, alert: `${who} gave no verdict: ${parsed.reason} Asked once more, it (${again.id}) ended ${resettled?.status ?? "without a record"}.${said}`, ...(resettled?.outputUnread === true ? { unread: resettled.id } : {}) };
  }
  const second = resettled.resultText ?? resettled.summary;
  const reparsed = parseVerdict(second);
  if (reparsed.ok) return { ...reparsed, text: second, runId: resettled.id };
  if (!reparsed.missing) return { ok: false, reason: reparsed.reason, alert: `${who} gave no verdict: ${reparsed.reason}` };
  // Worded short: an alert is one line of 300 characters, and the quote is the point.
  return { ok: false, reason: reparsed.reason, alert: `${who} gave no verdict: asked twice, it answered ${second?.trim() ? `no JSON object — ${answerHead(second)}` : "nothing"}` };
}

// ─── Acceptance checks on a team's tasks ─────────────────────────────────────
//
// src/lib/coding-acceptance.ts holds the contract, and coding-agent.ts the
// single run's engine; this is the team's side. While the owner's switch is
// on, each task holds a record (`TeamTask.acceptance`): the planner's list, or
// none yet — its worker then drafts one as a single run's builder does, and
// it is copied onto the task when that worker settles (`takeRunChecks`).
// Under review `each` the task's reviewer is its checker, one run; under
// `final` or `none` a task whose list is worth a run gets a checker of its own
// (`checkerApplies`). A failed check rejects the task (`judgeChecks`) — the
// existing path, one more attempt — once the round hook was asked. Off, every
// task's record is null and nothing here runs.

/** A reviewer's (or a checker's) verdict on a task, and whether the round hook closed the task for good. */
type Ruled = Verdict & { close?: true };

/** The owner's acceptance switch with the owner's size, or null while it is off. Never throws: a switch that cannot be read is off. */
async function acceptanceSwitch(): Promise<{ minFiles: number } | null> {
  try {
    return (await getAcceptanceChecks()) ? { minFiles: await getAcceptanceMinFiles() } : null;
  } catch {
    return null;
  }
}

/** A new task's record: the planner's (or the lead's) list, given — or none yet, for its worker to draft. */
function taskAcceptance(on: { minFiles: number }, checks: readonly AcceptanceCheck[] | undefined): RunAcceptance {
  return newRunAcceptance(on.minFiles, checks?.length ? checks : null);
}

/** The plan's dropped lists on one line for the log: a note, never an alert. */
function droppedChecksNote(dropped: readonly DroppedChecks[]): string {
  return `Acceptance checks left out of the plan, so each of these tasks' workers drafts its own: ${dropped.map((d) => `${d.task_id} (${d.reason.replace(/\.$/, "")})`).join("; ")}.`;
}

/** The checks a task holds now, or none. */
function heldChecks(board: TeamBoard, taskId: string): AcceptanceCheck[] {
  return board.tasks.find((t) => t.task_id === taskId)?.acceptance?.checks ?? [];
}

/** A note as the record keeps it: one line, bounded. */
function acceptanceNote(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\s]+/g, " ").trim().slice(0, MAX_ACCEPTANCE_NOTE_CHARS);
}

/** The rule's acceptance of a task under review `final` or `none` — today's words. */
function ruleNotes(mode: ReviewMode): string {
  return mode === "final" ? "Accepted by rule; the team's final review checks the merged result." : "Accepted by rule: the plan asked for no reviewer run.";
}

/** A task's record replaced through the bus: only a record the box writes, and a refusal is already an alert on the board. */
function recordAcceptance(team: LiveTeam, taskId: string, next: RunAcceptance, line?: string): void {
  if (!parseRunAcceptance(next)) {
    console.error(`[coding-team] ${team.board.id}: ${taskId}'s acceptance record was not written: it is not one the box writes.`);
    return;
  }
  try {
    team.bus.send(SYSTEM, { type: "acceptance", task_id: taskId, acceptance: next, ...(line ? { note: line } : {}) });
  } catch {
    // Refused by the board: already on it as an alert.
  }
}

/**
 * A run's list onto its task: the run a task's worker was, or the one run a
 * one-task plan became (`run.team` null).
 *
 * A worker's, only while the task holds none — the list its worker drafted
 * (or the owner set on its run) is the task's from then on, for every
 * attempt; a task that holds a list keeps it. The single run's, as its own
 * checker left it, the planner's checks keeping their origin.
 */
function takeRunChecks(team: LiveTeam, taskId: string, run: Pick<CodingRun, "id" | "acceptance" | "team"> | null): void {
  const a = team.board.tasks.find((t) => t.task_id === taskId)?.acceptance;
  const held = run?.acceptance;
  if (!a || !run || !held || held.checks.length === 0) return;
  if (run.team) {
    if (a.checks.length > 0) return;
    const n = held.checks.length;
    recordAcceptance(team, taskId, { ...a, given: held.given, checks: held.checks.map((c) => ({ ...c })), state: "ready", note: null }, `Task ${taskId}'s worker (${run.id}) ${held.given ? "was given" : "drafted"} ${n} acceptance check${n === 1 ? "" : "s"}; they are the task's now.`);
    return;
  }
  const checks = held.checks.map((c) => ({ ...c, origin: a.checks.find((k) => k.text === c.text && k.evidence === c.evidence)?.origin ?? c.origin }));
  recordAcceptance(team, taskId, { ...held, checks, chain: null, checkout: null });
}

/** A task's checks as its worker's `acceptance`, said in the worker's folder where they still fit a check's line — or nothing. */
function workerAcceptance(board: TeamBoard, task: TeamTask, folder: string | null): { acceptance?: Array<{ text: string; evidence: AcceptanceEvidence }> } {
  const checks = task.acceptance?.checks ?? [];
  if (!checks.length) return {};
  const own = folder && folder !== board.directory ? folder : null;
  const list = checks.map((c) => {
    const text = own ? toFolderPaths(c.text, board.directory, own) : c.text;
    return { text: text.length <= MAX_CHECK_TEXT_CHARS ? text : c.text, evidence: c.evidence };
  });
  // Through the reader the runner uses: a list it would refuse never keeps the worker from starting.
  return readAcceptanceInput(list, "agent")?.ok ? { acceptance: list } : {};
}

/** The plan's checks as its one run's `acceptance`: every task's, when they fit one run's list — else none, and that run drafts its own. */
function singleRunAcceptance(tasks: readonly TeamTask[]): { acceptance?: Array<{ text: string; evidence: AcceptanceEvidence }> } {
  const list = tasks.flatMap((t) => t.acceptance?.checks ?? []).map((c) => ({ text: c.text, evidence: c.evidence }));
  if (!list.length) return {};
  return readAcceptanceInput(list, "agent")?.ok ? { acceptance: list } : {};
}

/**
 * Does a task of a team with no reviewer per task (review `final` or `none`)
 * get a checker run of its own? Where the team has a branch the checker
 * stands in a throwaway checkout of it; in place it reads the project,
 * read-only, and a check that needs a run is unverified — for a
 * task that holds a list it was GIVEN (by the planner or the lead) or whose
 * worker changed at least the owner's number of files: the single run's rule.
 */
function checkerApplies(board: TeamBoard, taskId: string, files: readonly string[]): boolean {
  const a = board.tasks.find((t) => t.task_id === taskId)?.acceptance;
  // With no team branch the checker reads the project in place (reviewIn).
  // A list that failed stays required until it is judged again, whatever
  // the size of the fix: only a first attempt below the size goes unchecked.
  return !!a && a.checks.length > 0 && (a.given || a.state === "failed" || files.length >= a.minFiles);
}

/** Neither pass nor fail: the reviewer or checker gave nothing to read for the task's checks this time. */
function leaveUnchecked(team: LiveTeam, taskId: string, reason: string, runId: string | null): void {
  const a = team.board.tasks.find((t) => t.task_id === taskId)?.acceptance;
  if (!a || a.checks.length === 0) return;
  const note = acceptanceNote(reason.replace(/\.+$/, ""));
  recordAcceptance(team, taskId, {
    ...a,
    state: "unchecked",
    results: [],
    rounds: a.rounds + (runId ? 1 : 0),
    checkerRunId: runId && RUN_ID_RE.test(runId) ? runId : a.checkerRunId,
    note,
    chain: null,
    checkout: null,
  }, `Task ${taskId}'s acceptance checks were not checked: ${note}.`);
}

/**
 * A task's acceptance checks judged from what its reviewer — or its checker —
 * answered, and the verdict that leaves.
 *
 * - No list: the reviewer's verdict as it always was (for a checker, which
 *   gives none, the rule's acceptance).
 * - No result for every check in the answer (the checker's strict parser):
 *   nothing decided. The record says not checked; the verdict is the
 *   reviewer's alone, or the rule's for a checker.
 * - Results go on the record. None failed (`unverified` never fails): the
 *   reviewer's verdict stands, a checker's is accepted. Any failed: REJECTED,
 *   the notes naming each failed check and what showed it — the existing path,
 *   one more attempt with its worker told what failed — once the round hook was
 *   asked with the worker's run id. Its `stop` closes the task rejected, no
 *   further attempt, with the hook's detail on the board; `off` and `fix` are
 *   the existing path.
 *
 * In place (`inPlace`: a read-only reviewer) a check that needs a run is
 * unverified, never a failure (`reviewChecks`).
 */
async function judgeChecks(
  team: LiveTeam,
  taskId: string,
  said: { text: string | null; runId: string; ended?: string },
  verdict: Verdict | null,
  opts: { inPlace: boolean; workerRunId: string | null; mode: ReviewMode; unread?: string },
): Promise<Ruled> {
  const row = team.board.tasks.find((t) => t.task_id === taskId);
  const a = row?.acceptance;
  if (!row || !a || a.checks.length === 0) return verdict ?? { verdict: "accepted", notes: ruleNotes(opts.mode) };
  const who = verdict ? "reviewer" : "checker";
  const tail = opts.mode === "each" ? "" : opts.mode === "final" ? " The team's final review checks the merged result." : " The plan asked for no reviewer run.";
  const read = said.text === null
    ? { ok: false as const, reason: `the ${who} ended ${said.ended ?? "without an answer"}` }
    : reviewChecks(said.text, a.checks, opts.inPlace, (text) => redactForRun(said.runId, opts.workerRunId ? redactForRun(opts.workerRunId, text) : text));
  if (!read.ok) {
    leaveUnchecked(team, taskId, read.reason, said.runId);
    return verdict ?? byRule({ workerRunId: opts.workerRunId, ...(opts.unread ? { unread: opts.unread } : {}) }, { verdict: "accepted", notes: `Accepted by rule: its checker gave no result for its acceptance checks (${read.reason.replace(/\.+$/, "")}).${tail}` });
  }
  const now = Date.now();
  // Bounded and redacted before it is stored: the evidence quotes what the run's commands printed.
  const redact = (text: string) => redactForRun(said.runId, opts.workerRunId ? redactForRun(opts.workerRunId, text) : text);
  const results = read.results.map((r) => ({ id: r.id, result: r.result, evidence: boundEvidence(redact(r.evidence)), checkedAt: now }));
  const checked: RunAcceptance = { ...a, results, checkedAt: now, rounds: a.rounds + 1, checkerRunId: RUN_ID_RE.test(said.runId) ? said.runId : null, note: null, chain: null, checkout: null };
  const failed = failedChecks(checked, null);
  const count = (value: string) => results.filter((r) => r.result === value).length;
  const tally = [`${count("pass")} passed`, ...(failed.length ? [`${failed.length} failed`] : []), ...(count("unverified") ? [`${count("unverified")} unverified`] : [])].join(", ");
  if (failed.length === 0) {
    recordAcceptance(team, taskId, { ...checked, state: "passed" }, `Task ${taskId}'s acceptance checks: ${tally} (its ${who}, ${said.runId}).`);
    // The single run's rule: unverified is not failed. A read-only reviewer
    // that rejected while the only checks it failed were ones it could not run
    // here (now unverified) gave no failure to send the task back for — when
    // it said so (`restsOnChecksOnly`). A finding of its own beside them, an
    // answer that does not say it has none, or a rejection with no check
    // failed at all is its own finding, and stands: never discarded.
    const raw = opts.inPlace && verdict?.verdict === "rejected" && said.text !== null ? parseCheckerAnswer(said.text, a.checks) : null;
    if (raw?.ok && raw.results.some((r) => r.result === "fail") && restsOnChecksOnly(said.text ?? "")) {
      return { verdict: "accepted", notes: `Accepted: the reviewer's rejection rested on checks it could not run here, which are unverified, not failed (${tally}).${tail}` };
    }
    return verdict ?? { verdict: "accepted", notes: `Its acceptance checks passed: ${tally}.${tail}` };
  }
  // Asked BEFORE the task goes back: a round-cap module may count the round, or stop here.
  const decision = opts.workerRunId ? await askAcceptanceRound(opts.workerRunId, acceptanceOpenPoint(failed)) : null;
  // Stopped while the hook was out: the attempt is the owner's to have
  // stopped, and its record is left as it was.
  if (team.stopRequested) return { verdict: "accepted", notes: "The team was stopped during the review." };
  // Held while it was out (holdDependents): no longer under review, so nothing is written onto it.
  if (!underReview(team.board, taskId)) return { verdict: "accepted", notes: "The task was held during the review." };
  const stop = decision?.action === "stop" ? decision : null;
  const detail = stop ? acceptanceNote(stop.detail) : "";
  const closing = detail.replace(/\.+$/, "");
  // The rejection offers the task once more unless its two tries are spent (`reviewTask` on the board).
  const again = stop === null && countedAttempts(row) < 2;
  recordAcceptance(
    team,
    taskId,
    { ...checked, state: "failed", fixRounds: a.fixRounds + (again ? 1 : 0), note: detail || null },
    `Task ${taskId}'s acceptance checks: ${tally} (its ${who}, ${said.runId})${stop ? `; the round cap stopped it${closing ? `: ${closing}` : ""}` : ""}.`,
  );
  const notes = [
    // First: the board keeps the head of a long verdict, its log line the
    // first line, and the next worker reads it all.
    failedChecksNotes(failed),
    verdict?.verdict === "rejected" ? verdict.notes : "",
    stop ? `No further attempt: ${closing || "the round cap stopped the task"}.` : "",
  ].filter(Boolean).join("\n\n");
  return { verdict: "rejected", notes, ...(stop ? { close: true as const } : {}) };
}

/** A rejection's head for failed checks: each one named, with what showed it. */
function failedChecksNotes(failed: ReturnType<typeof failedChecks>): string {
  return `Acceptance checks failed (${failed.map((f) => f.id).join(", ")}):\n${failed.map((f) => `- ${f.id}: ${firstLine(f.text, 160)} — ${firstLine(f.evidence, 240)}`).join("\n")}`;
}

/** A single run whose checker is still at it: the run back in a fix round (or held in one), or finished with its checker looking or a round on its way. */
function checksInFlight(run: CodingRun | null): boolean {
  const a = run?.acceptance;
  return !!run && !!a && (!isSettled(run.status) || (run.status === "completed" && (a.state === "checking" || a.state === "fixing")));
}

/** A ruled verdict onto the board in the reviewer's name — and a task the round hook stopped, closed rejected for good. */
function postVerdict(team: LiveTeam, taskId: string, ruled: Ruled): void {
  // A close goes with the rejection, in one board transition and one write.
  const { close, ...verdict } = ruled;
  team.bus.send(REVIEWER, { type: "review", task_id: taskId, ...verdict, ...(close ? { close: true } : {}) });
}

/**
 * Review mode `final`: ONE read-only reviewer over the merged result, once
 * every task passed the rule. Its verdict goes on the board either way; a
 * review that could not be done falls back to the rule with an alert, as a
 * task's reviewer does — but not one whose output was passed over unread after
 * a restart (CodingRun.outputUnread): it is no verdict, and the team fails
 * saying so. Null then, and when the team was stopped meanwhile. `tests` is
 * what the project's own suite said when the harness ran it green on this
 * tree (`suiteGate`) — the reviewer may not run it.
 */
async function finalReview(team: LiveTeam, source: CodingRunSource, tests: string | null, adopt: string | null = null): Promise<{ verdict: "accepted" | "rejected"; notes: string } | null> {
  const { board, bus } = team;
  setTeamStatus(board, SYSTEM, "reviewing");
  saveBoard(board);
  const byRule = (why: string, alert: string) => {
    bus.send(SYSTEM, { type: "alert", reason: alert });
    const verdict = { verdict: "accepted" as const, notes: `Accepted by rule: ${why}` };
    bus.send(REVIEWER, { type: "final_review", ...verdict });
    return verdict;
  };
  const failedUnread = (reviewer: CodingRun | null) => {
    if (reviewer?.outputUnread !== true) return false;
    const reason = `The merged work was not accepted: the output of its final reviewer (${reviewer.id}) could not be read after a restart.`;
    bus.send(SYSTEM, { type: "alert", reason });
    setTeamStatus(board, SYSTEM, "failed", reason);
    saveBoard(board);
    return true;
  };
  const files = [...new Set(board.tasks.filter((t) => t.status === "complete").flatMap((t) => t.files_hint))];
  const where = { goal: board.goal, branch: board.branch, base: board.base, files, tests };
  // A final reviewer the last web server started (`continueTeam`) is taken
  // back rather than started twice — one running on unwatched beside a second.
  const adopted = adopt ? getRun(adopt) : null;
  let run: CodingRun;
  if (adopted) run = adopted;
  else try {
    run = await startRun({
      // Workers' worktree paths in their results said in the project, where this reviewer reads: never longer.
      task: finalReviewerTask({ ...where, digest: toFolderPaths(boardDigest(board, null, Math.min(MAX_DIGEST_CHARS, finalReviewRoom(where))), board.directory, board.directory) }),
      projectId: board.projectId,
      directory: board.directory,
      source,
      team: { id: board.id, role: "reviewer", taskId: null },
      readOnly: true,
      extraBrief: withRepoMap(FINAL_REVIEWER_BRIEF, board, null),
      effort: board.effort,
      ...givenFiles(board),
    });
  } catch (err) {
    return byRule("the final reviewer could not start.", `No final reviewer: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!adopted) {
    board.runs.push(castRef(run, "reviewer", null));
    saveBoard(board);
  }
  const settled = await settle(team, run.id);
  if (team.stopRequested) return null;
  if (failedUnread(settled)) return null;
  if (settled?.status !== "completed") {
    return byRule("the final reviewer did not finish.", `The final reviewer (${run.id}) ended ${settled?.status ?? "without a record"}.`);
  }
  let answeredBy = settled.id;
  const reask = async (runId: string): Promise<CodingRun | { reason: string }> => {
    try {
      const again = await startRun({ task: REVIEWER_NUDGE, resumeRunId: runId, source, team: { id: board.id, role: "reviewer", taskId: null }, readOnly: true, extraBrief: withRepoMap(FINAL_REVIEWER_BRIEF, board, null), effort: board.effort, ...givenFiles(board) });
      answeredBy = again.id;
      return again;
    } catch (err) {
      return { reason: err instanceof Error ? err.message : String(err) };
    }
  };
  const answer = await verdictOf(team, settled, "The final reviewer", null, reask);
  if (answer === null) return null;
  if (failedUnread(getRun(answeredBy))) return null;
  if (!answer.ok) return byRule(answer.reason, answer.alert);
  bus.send(REVIEWER, { type: "final_review", ...answer.verdict });
  return answer.verdict;
}

/**
 * The project's own test suite on the merged result, once every task is in
 * (TASK-1321; detection and reading in `coding-team-suite.ts`). A team signed
 * off "done" with its own suite red — 11 of 56 failing — because its workers
 * were accepted by rule "since the final review checks the merged result" and
 * the final reviewer is read-only: nobody ran the tests (team-59631zvn,
 * nano-lab1, 2026-09-30). So the harness runs them itself, in the checkout the
 * merges landed in, before the final review and before "done".
 *
 * No suite: nothing on the board, and the team finishes as it always did. A
 * suite that passed, or that could not be judged: one note. A RED suite is a
 * rejection by rule, the failing tests named — while `mayReoffer`, of every
 * task the failure points at (`suiteSuspects`), each offered once more through
 * the ordinary review loop and returned in `reoffered`; after that, or with no
 * task left to offer it to, `failed` holds the words the team fails with.
 * `passed` is what a green suite said, for the final reviewer.
 */
async function suiteGate(team: LiveTeam, mayReoffer: boolean): Promise<{ reoffered: string[]; failed: string | null; passed: string | null }> {
  const { board, bus } = team;
  const nothing = { reoffered: [], failed: null, passed: null };
  const suite = await runProjectSuite(board.directory, suiteSandbox, SUITE_GATE_TIMEOUT_MS);
  if (team.stopRequested || suite.kind === "none") return nothing;
  if (suite.kind !== "fail") {
    bus.send(SYSTEM, { type: "note", text: suiteNote(suite) });
    return { ...nothing, passed: suite.kind === "pass" ? `${suite.command} — ${suite.summary}` : null };
  }
  // A suite still going at the deadline that names nothing points at nobody:
  // it may only be too slow for the gate's box, and re-offering every accepted
  // task to "fix" it cost a team two more workers and 50 minutes
  // (team-qghtdsy3). Only a task its output does name goes back; else the
  // note and the failure say so.
  const suspects = mayReoffer ? suiteSuspects(board.tasks, suite.files, { everyone: !suite.deadlineMinutes }) : [];
  bus.send(SYSTEM, { type: "note", text: suiteNote(suite, suspects.map((t) => t.task_id)) });
  if (!suspects.length) return { ...nothing, failed: suiteFailure(suite) };
  const notes = suiteRejection(suite);
  // Dependents first (a task is always posted after what it depends on): each
  // suspect gets the suite's own rejection, and a dependency rejected after
  // its dependents finds them pending already rather than holding them — a
  // hold is for the dependents the failure did NOT point at (holdDependents).
  for (const task of [...suspects].reverse()) {
    if (!underReview(board, task.task_id)) continue;
    bus.send(REVIEWER, { type: "review", task_id: task.task_id, verdict: "rejected", notes });
  }
  return { ...nothing, reoffered: suspects.map((t) => t.task_id) };
}

/**
 * The LEAD's turn after the workers of `taskIds` settled — every task that
 * settled since its last turn, in the order they did (only on a team started
 * with the `coding_team_dynamic` switch on): one short read-only run — the
 * planner's brief for writing tasks, the REPLAN_BRIEF for what it may do —
 * that reads the goal, the board's digest, those tasks' results and the
 * messages sent to the lead since its last turn, and answers `{ add, retire,
 * note }`. Every accepted change goes through the bus in the planner's name;
 * an answer that is not one, or that breaks a bound, is an alert and the
 * plan stands as it was — never repaired.
 *
 * No run is spent when there is nothing to decide: every task left is
 * complete, the team is stopping, the lead has no add and no retire left, or
 * the batch was accepted clean with no blocker and no message to the lead
 * (`leadShouldRun`) — skipped without a word on the board.
 * `dispatched` names the tasks a worker is going on or being started on —
 * the latter still read pending on the board and must not be retired from
 * under it. `reserved` counts the workers whose run is not persisted yet (a
 * worktree being added): the spawn slot must see them, or the lead could
 * take the seat a worker is seconds from filling.
 */
async function leadTurn(team: LiveTeam, taskIds: string[], source: CodingRunSource, dispatched: () => ReadonlySet<string>, reserved: () => number): Promise<void> {
  const { board, bus } = team;
  if (team.stopRequested || isSettledStatus(board.status)) return;
  if (board.tasks.every((t) => t.status === "complete" || t.status === "retired")) return;
  const room = leadRoom(replanContext(board, dispatched()));
  if (room.adds === 0 && room.retires === 0) return;
  // An unread message calls the lead back once, not after every batch (leadTurnsAt).
  if (!leadShouldRun(board, taskIds, Math.max(board.lastLeadAt, team.leadTurnsAt[0])).run) return;
  // The run is filed under the batch's latest task; the alerts name them all.
  const taskId = taskIds[taskIds.length - 1];
  const after = taskIds.join(", ");
  // A seat beside the workers still going, and beside whatever else the box
  // runs: the room is waited out the way a worker's is; a refusal that
  // cannot clear by waiting is an alert.
  const lead: RunTeam = { id: board.id, role: "lead", taskId };
  // The inbox is written from what was said up to now; what is said after
  // waits for the next turn. It counts as read only once the lead gave an
  // answer the team can act on (below): a lead that failed, ran out of
  // budget or answered nothing usable leaves it unread — shown to every
  // later turn, and calling the next one back on its own once.
  let writtenAt = Date.now();
  let run: CodingRun | null;
  try {
    run = await startWhenRoom(team, lead, reserved, () => {
      writtenAt = Date.now();
      return startRun({
        task: leadTask(board, taskIds, replanContext(board, dispatched())),
        projectId: board.projectId,
        directory: board.directory,
        source,
        team: lead,
        readOnly: true,
        extraBrief: REPLAN_BRIEF + givenFilesBrief(board, "planner"),
        effort: board.effort,
        ...givenFiles(board),
      });
    });
  } catch (err) {
    bus.send(SYSTEM, { type: "alert", task_id: taskId, reason: `No lead after ${after}: ${err instanceof Error ? err.message : String(err)}` });
    return;
  }
  if (!run) return;
  team.leadTurnsAt = [team.leadTurnsAt[1], writtenAt];
  board.runs.push(castRef(run, "lead", taskId));
  saveBoard(board);
  const settled = await settle(team, run.id);
  if (team.stopRequested) return;
  if (settled?.status !== "completed") {
    bus.send(SYSTEM, { type: "alert", task_id: taskId, reason: `The lead after ${after} (${run.id}) ended ${settled?.status ?? "without a record"}; the plan is unchanged.` });
    return;
  }
  // Read against the board as it is NOW: workers went on while the lead thought.
  const replan = parseReplan(settled.resultText ?? settled.summary, replanContext(board, dispatched()));
  if (!replan.ok) {
    bus.send(SYSTEM, { type: "alert", task_id: taskId, reason: `The lead after ${after} gave no usable answer: ${replan.reason} The plan is unchanged.` });
    return;
  }
  // Saved on its own: an answer of `{}` sends nothing on the bus to save it.
  board.lastLeadAt = writtenAt;
  saveBoard(board);
  for (const id of replan.retire) {
    try {
      bus.send(PLANNER, { type: "retire", task_id: id, reason: replan.note });
    } catch {
      // Refused by the board: already on it as an alert.
    }
  }
  // A task the lead adds holds acceptance checks as a planned one does, while the owner's switch is on.
  const checksOn = replan.add.length ? await acceptanceSwitch() : null;
  for (const { checks, ...task } of replan.add) {
    try {
      bus.send(PLANNER, { type: "task", ...task, origin: "lead", note: replan.note, ...(checksOn ? { acceptance: taskAcceptance(checksOn, checks) } : {}) });
    } catch {
      // Refused by the board: already on it as an alert.
    }
  }
  if (replan.clipped) bus.send(SYSTEM, { type: "note", text: clippedNote(replan.clipped) });
  // A list the lead wrote that the reader refused: said, as a plan's is.
  if (checksOn && replan.droppedChecks) bus.send(SYSTEM, { type: "note", text: droppedChecksNote(replan.droppedChecks) });
}

/** A pause that never keeps the process alive on its own: the loop's timer beside a race it may lose. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * Start one of the team's runs once the box has room for it — the planner,
 * a re-asked planner, a lead. Asked first (`teamSpawnSlot`, the workers
 * still being started counted by `reserved`), then the spawn, whose own
 * refusal for room is the same wait: the look and the spawn may race a start
 * of someone else's. It waits as long as it takes, saying so on the board
 * (`noteSlotWait`) — the box frees slots as runs settle, and a team is never
 * failed for being asked at a busy moment. The owner's Stop ends the wait
 * (null). A refusal that cannot clear by waiting — the switch off, an
 * account that cannot run — is thrown, as before.
 */
async function startWhenRoom(team: LiveTeam, who: RunTeam, reserved: () => number, start: () => Promise<CodingRun>): Promise<CodingRun | null> {
  try {
    for (;;) {
      if (team.stopRequested) return null;
      const slot = await teamSpawnSlot(who, reserved());
      if (!slot.ok && !slot.wait) throw new CodingAgentError("busy", slot.reason);
      if (slot.ok) {
        try {
          return await start();
        } catch (err) {
          if (!(err instanceof CodingAgentError) || !err.wait) throw err;
          noteSlotWait(team, who, err.message);
        }
      } else {
        noteSlotWait(team, who, slot.reason);
      }
      await sleep(ROOM_POLL_MS);
    }
  } finally {
    clearSlotWait(team, who);
  }
}

/** "the planner", "the worker of t2", "the lead after t3". */
function slotWaitName(who: Pick<SlotWait, "role" | "taskId">): string {
  if (!who.taskId) return `the ${who.role}`;
  return who.role === "lead" ? `the lead after ${who.taskId}` : `the ${who.role} of ${who.taskId}`;
}

/**
 * On the board: `who` waits for a free slot on the box, and why — what
 * coding_team_status says for a team that waits, rather than a failure. One
 * note when the wait begins, and the board written then. A new reason only
 * updates the entry on the live board, which is what a live team is read
 * from: the memory guard's figure moves on nearly every look, and a board
 * file rewritten every few seconds of a long wait buys nothing.
 */
function noteSlotWait(team: LiveTeam, who: Pick<SlotWait, "role" | "taskId">, reason: string): void {
  const { board, bus } = team;
  // A refusal read after the owner's Stop: nothing of a stopped team waits.
  if (team.stopRequested || isSettledTeamStatus(board.status)) return;
  const waits = board.slotWaits ?? [];
  const at = waits.findIndex((w) => w.role === who.role && w.taskId === who.taskId);
  if (at >= 0) {
    waits[at] = { ...waits[at], reason };
    return;
  }
  waits.push({ role: who.role, taskId: who.taskId, reason, since: Date.now() });
  board.slotWaits = waits;
  bus.send(SYSTEM, { type: "note", ...(who.taskId ? { task_id: who.taskId } : {}), text: `Waiting for a free slot on the box before ${slotWaitName(who)} starts: ${reason}` });
  saveBoard(board);
}

/** `who` waits no more: it started, or never will. */
function clearSlotWait(team: LiveTeam, who: Pick<SlotWait, "role" | "taskId">): void {
  const { board } = team;
  const waits = board.slotWaits;
  if (!waits?.some((w) => w.role === who.role && w.taskId === who.taskId)) return;
  const left = waits.filter((w) => !(w.role === who.role && w.taskId === who.taskId));
  if (left.length) board.slotWaits = left;
  else delete board.slotWaits;
  saveBoard(board);
}

/** The worker the orchestrator's last round left waiting for room — at most one — or none. */
function setWorkerSlotWait(team: LiveTeam, wait: { taskId: string; reason: string } | null): void {
  for (const w of team.board.slotWaits ?? []) {
    if (w.role === "worker" && w.taskId !== wait?.taskId) clearSlotWait(team, w);
  }
  if (wait) noteSlotWait(team, { role: "worker", taskId: wait.taskId }, wait.reason);
}

/**
 * Wait for a run to settle, in slices, honouring a stop and the budget; what
 * it spent goes on the board. The budget is for a run that is NOT live — held
 * (paused) that long with nobody resuming it; a LIVE run is bounded by its own
 * idle timeout and the owner's ceilings, never a wall clock (RUN_BUDGET_MS). A
 * stop — the owner's or the budget's — is waited out: the runner commits and
 * cleans up after the signal, and a worktree removed under it lost the commit
 * ("cannot change to …/worktrees/t3-1", team-ac2dlilw).
 */
async function settle(team: LiveTeam, runId: string): Promise<CodingRun | null> {
  team.currentRunIds.add(runId);
  // Since when the run has been seen held — paused — or null while it is live.
  let heldSince: number | null = null;
  const spent = (run: CodingRun | null): CodingRun | null => {
    noteTokens(team.board, run);
    // A run that has ended hears no answer: what it asked the owner is overtaken.
    if (run && isSettled(run.status)) supersedeDecisions({ runId: run.id, reasons: ["teamQuestion"] });
    return run;
  };
  const stopped = async (): Promise<CodingRun | null> => {
    try { stopRun(runId); } catch { /* raced with its own settle */ }
    return spent(await settledAfterStop(runId));
  };
  try {
    for (;;) {
      const run = await waitForRun(runId, WAIT_SLICE_MS);
      if (!run) return null;
      // SETTLED, not merely "no process": a PAUSED worker is held by the
      // owner and can still be resumed. Taking it as an outcome recorded
      // "The run ended paused." as the task's result, failed the task and
      // the team, and removed the worktree — while the run's own page went
      // on offering Resume into a folder that was no longer there. The
      // budget below is what ends a pause nobody comes back to.
      if (isSettled(run.status)) return spent(run);
      if (team.stopRequested) return stopped();
      if (isLive(run.status)) {
        heldSince = null;
        continue;
      }
      // A round waiting for a free slot (TASK-4084) waits on the box, not on a person: not counted.
      heldSince = run.queued?.round ? Date.now() : heldSince ?? Date.now();
      // An allowance pause is the box's to end, at the reset upstream named
      // (`resumeRunsWaitingForAnthropic`): the budget counts from that reset,
      // not from the pause. Counted from the pause, a reset past the hour
      // found the worker stopped, its worktree gone and its task reoffered
      // into the same spent allowance. A pause with no reset named, or one
      // that passed without a resume, is held the plain budget.
      const resetsAt = run.pauseReason?.kind === "allowance" && run.pauseReason.resetsAt ? Date.parse(run.pauseReason.resetsAt) : NaN;
      const heldFrom = Number.isFinite(resetsAt) ? Math.max(heldSince, resetsAt) : heldSince;
      if (Date.now() - heldFrom > RUN_BUDGET_MS) {
        // The team's own doing, not its work going wrong: uncounted, and a
        // worker's task is offered once more (`workTask`).
        team.budgetStopped.add(runId);
        team.uncountedAlerts += 1;
        team.bus.send(SYSTEM, { type: "alert", reason: `Run ${runId} was held (${run.status}) for over ${Math.round(RUN_BUDGET_MS / 60_000)} minutes with nobody resuming it, and was stopped.` });
        return stopped();
      }
      // waitForRun answers AT ONCE for a run that is not running, so a held
      // one (paused, a draft) would spin this loop; look again in a moment.
      await sleep(HELD_POLL_MS);
    }
  } finally {
    team.currentRunIds.delete(runId);
  }
}

/** The run once its stop has gone through, or as it stands after STOP_SETTLE_MS. */
async function settledAfterStop(runId: string): Promise<CodingRun | null> {
  const until = Date.now() + STOP_SETTLE_MS;
  for (;;) {
    const run = await waitForRun(runId, Math.min(WAIT_SLICE_MS, Math.max(0, until - Date.now())));
    if (!run || isSettled(run.status) || Date.now() >= until) return run;
    if (!isLive(run.status)) await sleep(HELD_POLL_MS);
  }
}

/**
 * A settled run's tokens — the total and the same by kind — account and
 * model, from its own record, onto its line in the board's cast list: what
 * the team's metrics add up, by role and by provider. The model is brought up
 * to what ANSWERED (`answeredModel`).
 */
function noteTokens(board: TeamBoard, run: CodingRun | null): void {
  if (!run) return;
  const ref = board.runs.find((r) => r.id === run.id);
  if (!ref) return;
  const paid = runModelFields(run, answeredModel(run));
  const tokens = run.tokensUsed;
  const counted = typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0;
  // Read as unknown: a record from before the field has none.
  const kinds = (run as { tokenBreakdown?: unknown }).tokenBreakdown;
  const breakdown = kinds && typeof kinds === "object" && !Array.isArray(kinds) ? readTokenBreakdown(kinds) : null;
  if (!counted && !paid && !breakdown) return;
  if (paid) Object.assign(ref, paid);
  if (counted) ref.tokens = tokens;
  if (breakdown) ref.tokenBreakdown = breakdown;
  saveBoard(board);
}

/**
 * A run's line in the board's cast list, with the account it was paid from,
 * its model there and the role its choice was made for, from the record its
 * start answered — so a team on several providers keeps each run's own. And
 * where it was placed (`placement`, the decision its start was given): the
 * machine's name, or why it is on the box when something else was asked for —
 * neither for a run on the box by choice.
 */
function castRef(run: CodingRun, role: TeamRunRef["role"], taskId: string | null, placement?: PlacementDecision): TeamRunRef {
  const paid = runModelFields(run, refModel(run.requestedModel) ?? null);
  const machine = placedMachineFrom(run.machine ?? placement?.machine);
  const where = machine ? { machine: machine.name } : placement?.note ? { placementNote: placement.note } : {};
  return { id: run.id, role, taskId, ...(paid ?? {}), ...where };
}

/** The provider, model and model role a ref keeps off a record — null for a record that names no provider it could have been paid from. */
function runModelFields(run: CodingRun, model: string | null): Pick<TeamRunRef, "provider" | "model" | "modelRole"> | null {
  if (!isCodingProvider(run.provider)) return null;
  // Read as unknown: a record from before the field has none.
  const role: unknown = run.modelRole;
  return {
    provider: run.provider,
    model,
    ...((MODEL_ROLES as readonly unknown[]).includes(role) ? { modelRole: role as ModelRole } : {}),
  };
}

/**
 * The model that did a settled run's work: what the CLI said its main loop
 * ran on, else what the run was started with, else the one model its usage
 * names — null where the provider's plan chose and nothing said which.
 */
function answeredModel(run: CodingRun): string | null {
  const used = Array.isArray(run.modelsUsed) && run.modelsUsed.length === 1 ? refModel(run.modelsUsed[0]) : undefined;
  return refModel(run.model) ?? refModel(run.requestedModel) ?? used ?? null;
}

// ─── Words ───────────────────────────────────────────────────────────────────

/**
 * The planner's repo map as a worker's or a reviewer's brief carries it, said
 * in the reader's own folder (`toFolderPaths`) — a worker in its worktree must
 * never be handed the project's path. Null with no map.
 */
export function repoMapBrief(board: TeamBoard, folder: string | null): string | null {
  const text = repoMapText(board.repoMap);
  if (!text) return null;
  const said = folder && folder !== board.directory ? toFolderPaths(text, board.directory, folder) : text;
  return `Repo map — the team planner's map of the parts of this project the goal touches. Start from it instead of exploring the project again, and read further only where it is silent:\n${said}`;
}

/** A role's brief with the repo map after it, when the planner gave one. */
function withRepoMap(brief: string, board: TeamBoard, folder: string | null): string {
  const map = repoMapBrief(board, folder);
  return map ? `${brief}\n\n${map}` : brief;
}

/**
 * The task of the ONE run a one-task plan becomes: the owner's goal in their
 * own words — it is the whole of the work — and the planner's description of
 * it after, when it says more. A plan of tasks that mostly touch the same
 * files becomes one run too, and its tasks are listed in order after the goal.
 * Cut at the run route's cap from the end.
 */
export function singleRunTask(board: TeamBoard, tasks: readonly TeamTask[]): string {
  const goal = board.goal.trim();
  const parts = [goal];
  if (tasks.length === 1) {
    const [task] = tasks;
    const planned = task.task_description.trim();
    if (planned && planned !== goal) parts.push(`The team's planner wrote it up as: ${planned}`);
    if (task.files_hint.length) parts.push(`Files it is expected to touch: ${task.files_hint.join(", ")}`);
  } else {
    const steps = tasks.map((t, i) => `${i + 1}. ${t.task_description.trim()}${t.files_hint.length ? ` (files: ${t.files_hint.join(", ")})` : ""}`);
    parts.push(`The team's planner split it into ${tasks.length} parts that touch the same files, so they are all yours, in this one run, in this order:\n${steps.join("\n")}`);
  }
  const text = parts.join("\n\n");
  return text.length > MAX_TASK_CHARS ? `${text.slice(0, MAX_TASK_CHARS - 1)}…` : text;
}

/** Heads the board's digest in a worker's task text. */
const DIGEST_LABEL = "\n\nThe team's board — every other task, then the latest alerts and messages:\n";
/** Heads the goal in a worker's task text. */
const GOAL_LABEL = "Team goal: ";
/**
 * The least of the goal a worker is shown, however much the rest of its text
 * takes: the goal's head says what the team is for; its tail is the
 * planner's to carry into the task description (TASK_RULES).
 */
const WORKER_GOAL_FLOOR_CHARS = 800;

/**
 * One worker's task text: its own task, where to work, the goal, the files
 * it is expected to touch, why a previous attempt was rejected, who else is
 * at work — and the whole board, compact (`boardDigest`), in whatever room
 * that leaves inside TEAM_TASK_CHARS. `folder` is the worker's own
 * worktree, when it has one.
 *
 * The goal is budgeted the way the digest is: the task line, the folder
 * line, the files hint, a rejection, a hold and the teammates are reserved
 * FIRST and the goal takes what they leave, down to WORKER_GOAL_FLOOR_CHARS.
 * Cut from the end at the typed 4,000 instead, 7 of 8 worker texts of one
 * live team ended inside the pasted goal: no files hint (the worktree
 * containment then punished the stray), no rejection reason on a retry, no
 * run ids for `team_message`.
 *
 * A worker in a worktree is told that folder as its ONLY one, and the
 * project folder is never named to it: every path in the text — the goal's,
 * a task description's, a previous rejection's, the board's, a sibling's
 * worktree — is said inside its own folder (`toFolderPaths`), and the files
 * its task names are given as absolute paths there (`hintInFolder`). Told
 * the project's path, or a hint it took as relative to the project, a
 * worker read and wrote `<project>/<file>`, was refused (the run is
 * contained to its worktree), and the refusal failed the task (bench,
 * 2026-09-22/23).
 */
export function workerTask(board: TeamBoard, task: TeamTask, folder: string | null = null): string {
  const own = folder && folder !== board.directory ? folder : null;
  const here = (text: string): string => (own ? toFolderPaths(text, board.directory, own) : text);
  // The task line comes FIRST: a run's commit subject and its row in the
  // app are the task text's first line, and "Team goal: …" four times over
  // told the owner nothing about which worker did what.
  const parts = [`Your task (${task.task_id} of ${board.tasks.length}): ${here(task.task_description)}`];
  // Right after the task line, ahead of a goal that may be long enough to
  // push it past the cut below.
  if (own) {
    parts.push(`Your folder: ${own} — your own working copy of the project, and the ONLY folder you work in. Read and write there and nowhere else; the files below are given with their full path in it. It is temporary — it is removed once your work is merged — so inside the files you write (a README's commands, a config, a script) use paths relative to the project's root, never this folder's absolute path.`);
  }
  const files = own ? task.files_hint.map((f) => hintInFolder(f, board.directory, own)) : task.files_hint;
  let hint = files.length ? `Files this task is expected to touch: ${files.join(", ")}` : "";
  // The task's acceptance checks — the planner's, or the list an earlier
  // attempt's worker drafted — reserved like the hint: they are its done.
  const listed = task.acceptance?.checks ?? [];
  const checks = listed.length ? `Acceptance checks — this task is done when these hold; work to them and verify each before you finish:\n${listed.map((c) => `- ${c.id} (${c.evidence}): ${here(c.text)}`).join("\n")}` : "";
  // With what the assistant said as it brought the team back past its cap (helpTeam).
  const guidance = board.helpRounds?.findLast((r) => r.outcome === "working")?.guidance;
  const rejected = `${task.attempts > 0 && task.review?.verdict === "rejected" ? `\n\nA previous attempt was rejected: ${here(task.review.notes)}` : ""}${guidance ? `\n\nThe assistant's guidance for this round: ${here(guidance)}` : ""}`;
  // Held (`holdTask`): the attempt before this one stood on a dependency that
  // was reopened since — said with what became of it, so this attempt builds
  // on the dependency as it is NOW instead of repeating the last one.
  const held = task.hold
    ? `\n\nThis task was ${task.hold.was === "complete" ? "done" : "started"} before on top of ${task.hold.dependency}, which has since been reopened${task.hold.reason ? ` (${here(task.hold.reason)})` : ""} and is accepted again now. ${task.hold.was === "complete" ? `What that attempt merged is already in the files: check it against ${task.hold.dependency} as it stands now and redo what no longer fits.` : "That attempt was stopped before it finished and nothing of it was kept; work from the current files."}`
    : "";
  // Who else is at work, by the run id `team_message` needs: the one way a
  // worker learns which run to tell when it is blocked on a sibling's part.
  // LAST, because the text is cut at TEAM_TASK_CHARS from the end: a list a
  // NOT_IN_TEAM refusal can also give must never push out a retry's reason.
  const working = board.tasks
    .filter((t) => t.task_id !== task.task_id && t.status === "in_progress" && t.assigned_to)
    .map((t) => `- ${t.assigned_to} on ${t.task_id}: ${firstLine(here(t.task_description), TEAMMATE_QUOTE_CHARS)}`);
  const teammates = working.length ? `\n\nTeammates at work now (reach one with team_message, to="sibling"):\n${working.join("\n")}` : "";
  // The goal takes the room everything that must reach the worker leaves,
  // never less than its floor; said in the worker's folder it can grow, so
  // it is cut after the rewrite.
  const reserved = [...parts, GOAL_LABEL, ...(hint ? [hint] : []), ...(checks ? [checks] : [])].join("\n\n").length + rejected.length + held.length + teammates.length;
  // On a retry the rejection must reach the worker whole: the goal gives way
  // below its floor first, rather than the final cut taking the reason.
  const goalRoom = rejected ? Math.max(0, TEAM_TASK_CHARS - reserved) : Math.max(WORKER_GOAL_FLOOR_CHARS, TEAM_TASK_CHARS - reserved);
  const goal = here(board.goal);
  parts.push(`${GOAL_LABEL}${goal.length > goalRoom ? `${goal.slice(0, Math.max(0, goalRoom - 1))}…` : goal}`);
  // Still over with the goal given way (a long task, a long hint, long
  // checks): the hint gives way next, then the task text's end — never the
  // checks, and never a retry's reason.
  if (rejected) {
    const clip = (t: string, n: number) => (t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t);
    const size = () => [...parts, ...(hint ? [hint] : []), ...(checks ? [checks] : [])].join("\n\n").length + rejected.length + held.length + teammates.length;
    if (hint && size() > TEAM_TASK_CHARS) hint = clip(hint, hint.length - (size() - TEAM_TASK_CHARS));
    if (size() > TEAM_TASK_CHARS) parts[0] = clip(parts[0], parts[0].length - (size() - TEAM_TASK_CHARS));
  }
  if (hint) parts.push(hint);
  if (checks) parts.push(checks);
  const head = parts.join("\n\n");
  // The board's digest takes the room the rest leaves, so it never pushes a
  // retry's reason or the teammates' run ids out of the text. Said in the
  // worker's folder it can grow (a worktree path is longer than the
  // project's): built once more for the room the growth leaves, and cut
  // only if that is still over.
  const room = TEAM_TASK_CHARS - head.length - DIGEST_LABEL.length - rejected.length - held.length - teammates.length;
  let digest = room > 0 ? here(boardDigest(board, task.task_id, Math.min(MAX_DIGEST_CHARS, room))) : "";
  if (digest.length > room && room > 0) {
    const smaller = room - (digest.length - room);
    digest = smaller > 0 ? here(boardDigest(board, task.task_id, Math.min(MAX_DIGEST_CHARS, smaller))) : "";
    if (digest.length > room) digest = `${digest.slice(0, room - 1)}…`;
  }
  let text = `${head}${digest ? `${DIGEST_LABEL}${digest}` : ""}${rejected}${held}${teammates}`;
  if (text.length > TEAM_TASK_CHARS) text = `${text.slice(0, TEAM_TASK_CHARS - 1)}…`;
  return text;
}

/**
 * Files a worker touched that its task's hint does not cover (a hint names
 * files or folders; a planner's `src/**` is the folder, and `**` is
 * anywhere — read as literal names, both matched nothing and every file was
 * a stray). `scratch: false` counts a scratch-named file like any other, for
 * a caller that is not judging what a worker left behind.
 */
export function outsideHint(touched: string[], hint: string[], { scratch = true }: { scratch?: boolean } = {}): string[] {
  if (hint.length === 0) return [];
  const norm = (p: string) => p.replace(/^\.\//, "").replace(/\/\*\*$/, "").replace(/\/+$/, "");
  const hints = hint.map(norm);
  if (hints.includes("**")) return [];
  // A build or an interpreter writes its own files beside the source it was
  // pointed at — a worker asked to edit calc.py cannot help CPython leaving
  // __pycache__/calc.cpython-310.pyc there. Counting that as straying failed
  // three correct tasks and killed a run on the alert ceiling (team-6rgz8cyx,
  // team-5oxkp7a9, 2026-09-06). It is noise, not a trespass. So is a scratch
  // file a worker made to check its work (`isScratchFile`).
  return touched
    .map(norm)
    .filter((f) => !isGeneratedArtifact(f) && !(scratch && isScratchFile(f)))
    .filter((f) => !hints.some((h) => f === h || f.startsWith(`${h}/`)));
}

/**
 * The files a worker in `folder` (its worktree) says it wrote there — its
 * run's `filesTouched`, relative to the run's folder and absolute outside it —
 * generated artifacts and `.clawbox/` aside: the harvest never commits those
 * either. Never the files its task's hint names, which a check-only task only
 * reads. Empty for a worker that wrote nothing in its worktree.
 */
export function writtenFiles(touched: string[], folder: string): string[] {
  const root = folder.replace(/\/+$/, "");
  const inside = (f: string): string | null => {
    const rel = f.startsWith("/") ? (f.startsWith(`${root}/`) ? f.slice(root.length + 1) : null) : f;
    if (rel === null) return null;
    const norm = rel.replace(/^(\.\/)+/, "").replace(/\/+$/, "");
    return norm && norm !== "." && norm !== ".." && !norm.startsWith("../") && !isGeneratedArtifact(norm) && !/^\.clawbox(\/|$)/.test(norm) ? norm : null;
  };
  return [...new Set(touched.map(inside).filter((f): f is string => f !== null))];
}

/**
 * A name nobody gives a deliverable: `__verify_probe.html`, `check.tmp`,
 * `.probe-1` — what a worker writes to try something and means to remove
 * (bench, 2026-09-26: a verifier's probe page counted as straying and cost a
 * correct task a second attempt). By the file's own name; a dunder name such
 * as `__init__.py` is source, not scratch.
 */
export function isScratchFile(file: string): boolean {
  const name = file.replace(/\/+$/, "").split("/").pop() ?? "";
  if (/^__\w+__(?:\.\w+)?$/.test(name)) return false;
  return name.startsWith("__") || name.endsWith(".tmp") || name.startsWith(".probe");
}

/**
 * The toplevel of the repository `dir` shares its history with — where the
 * harness files a project's memory (`harnessProjectSlug` of the folder that
 * owns the `.git`). `dir`, or the first folder above it, that holds a `.git`
 * FOLDER is its own root; one whose `.git` is a FILE is a worktree, and the
 * file names its gitdir, whose `commondir` names the shared `.git` — its
 * parent is the root. Null when nothing up the tree is a repository, or the
 * file cannot be read.
 */
export function gitCommonRoot(dir: string): string | null {
  for (let at = path.resolve(dir); ; at = path.dirname(at)) {
    const dotGit = path.join(at, ".git");
    let stat: fs.Stats | null = null;
    try { stat = fs.statSync(dotGit); } catch { /* not here */ }
    if (stat?.isDirectory()) return at;
    if (stat?.isFile()) {
      try {
        const named = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
        if (!named) return null;
        let gitdir = path.resolve(at, named);
        try {
          const common = fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim();
          if (common) gitdir = path.resolve(gitdir, common);
        } catch { /* a gitdir of its own */ }
        return path.dirname(gitdir);
      } catch {
        return null;
      }
    }
    if (path.dirname(at) === at) return null;
  }
}

/**
 * The files of `touched` (relative to `dir`, as the runner records them) that
 * are no longer there. None when `dir` itself is not: a folder that is gone
 * says nothing about what the worker left in it.
 */
export function vanishedFiles(dir: string, touched: readonly string[]): Set<string> {
  const gone = new Set<string>();
  if (!path.isAbsolute(dir) || !fs.existsSync(dir)) return gone;
  for (const file of touched) {
    try {
      // lstat: a link the worker left is there, wherever it points.
      fs.lstatSync(path.resolve(dir, file));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") gone.add(file);
    }
  }
  return gone;
}

/**
 * The tasks a red suite goes back to: the complete tasks with an attempt left
 * (a rejection on the second one would end the task rather than retry it)
 * whose files the failure names — a traceback's frame, a failing spec's path —
 * or, when it names none of theirs and `everyone` (the default), every one of
 * them: a suite broken between tasks is not any one task's to fix alone. A
 * suite that only ran out of time names nobody that way (`everyone: false`).
 * A named file whose name says scratch is still judged by the hints: a
 * left-over probe that fails the suite is not every task's.
 */
export function suiteSuspects(tasks: TeamTask[], named: string[], { everyone = true }: { everyone?: boolean } = {}): TeamTask[] {
  const open = tasks.filter((t) => t.status === "complete" && countedAttempts(t) < 2);
  const pointed = open.filter((t) => named.some((f) => outsideHint([f], t.files_hint, { scratch: false }).length === 0));
  return pointed.length || !everyone ? pointed : open;
}

/** A path as a reviewer writes one in its notes: at least one folder, or a file with an extension. */
const NOTES_PATH_RE = /(?:[\w.@~-]+\/)+[\w.@-]+|[\w@-]+\.[A-Za-z][\w]{0,7}\b/g;

/** The files a final reviewer's notes name, as the tasks' hints say them (no leading `./`, no trailing dot). */
export function filesNamedIn(notes: string): string[] {
  const named = new Set<string>();
  for (const hit of notes.match(NOTES_PATH_RE) ?? []) {
    const file = hit.replace(/^\.\//, "").replace(/[.,;:]+$/, "");
    if (file && !/^\d+(\.\d+)*$/.test(file)) named.add(file);
  }
  return [...named];
}

/**
 * The task a REJECTING final review goes back to — ONE, never every task as a
 * red suite does: a final review's findings are a list for one pass over the
 * merged files, and its notes name files as context as often as files to fix
 * (a rejection over four paths in one README named three tasks' files).
 *
 * It is a task NOTHING ELSE STANDS ON (no task that is not retired depends on
 * it), so reopening it holds no dependent and costs one worker: the last such
 * task whose files the findings name, else the last one — the task that
 * finished the plan and integrated the rest. A file a path in the notes ENDS
 * with counts too: the reviewer reads the project and writes
 * `/home/…/mcp/README.md` where the hint says `mcp/README.md`.
 */
export function finalFixTasks(tasks: TeamTask[], notes: string): TeamTask[] {
  const leaves = tasks.filter((t) => t.status === "complete" && !tasks.some((o) => o.status !== "retired" && o.depends_on.includes(t.task_id)));
  if (!leaves.length) return [];
  const named = filesNamedIn(notes);
  const covers = (t: TeamTask, file: string): boolean => {
    if (!t.files_hint.length) return false;
    const parts = file.split("/").filter(Boolean);
    // Every suffix of the named path: the hint is relative to the project.
    for (let i = 0; i < parts.length; i++) {
      if (outsideHint([parts.slice(i).join("/")], t.files_hint, { scratch: false }).length === 0) return true;
    }
    return false;
  };
  const pointed = leaves.filter((t) => named.some((f) => covers(t, f)));
  return [(pointed.length ? pointed : leaves).at(-1)!];
}

/** What a task re-offered by the final review tells its next worker. */
export function finalFixNotes(notes: string): string {
  return `The team's final review of the MERGED result rejected it. Every task's work is already merged into your folder: fix exactly what the review names below, in the files as they are now, run the checks it names, and change nothing else — do not redo the task.\n\n${notes}`;
}

/**
 * A task went back — its reviewer rejected it, the suite gate reopened it, or
 * it was itself held — so whatever STARTED on top of it is set back
 * (`startedDependents`): dispatch waits for an accepted dependency
 * (`readyTasks`), and a dependent that got going before the dependency fell
 * through must not finish, or stand, on work that does not.
 *
 *  - Running: its worker is stopped and the task held once that worker
 *    settles (`workTask`), its work never merged. Said on the board now.
 *  - Finished, reviewed or not: held at once, its result set aside, and a
 *    reviewer still reading it is stopped — its verdict is dropped.
 *
 * A hold is itself a reopening, so the subscriber this runs as carries it on
 * down the chain. Bounded by the chain: every hold starts at a counted
 * rejection, and a task has two of those at most.
 */
function holdDependents(team: LiveTeam, delivered: Delivered): void {
  const { board, bus } = team;
  const m = delivered.message;
  if (team.stopRequested || isSettledStatus(board.status)) return;
  const reopened = m.type === "review" && m.verdict === "rejected"
    ? { id: m.task_id, reason: `rejected — ${firstLine(m.notes, 300)}` }
    : m.type === "hold"
      ? { id: m.task_id, reason: `held, because its own dependency ${m.dependency} was reopened` }
      : m.type === "ci_reopen"
        ? { id: m.task_id, reason: `re-offered for the pull request's failing checks — ${firstLine(m.notes, 300)}` }
        : m.type === "final_reopen"
          ? { id: m.task_id, reason: `re-offered for the final review's findings — ${firstLine(m.notes, 300)}` }
          : null;
  if (!reopened) return;
  // A task its machine dropped, waiting to go on from the lost attempt's
  // branch (`workTask`): that branch was built on the result just reopened, so
  // the next attempt starts from the team branch instead. The branch stays in git.
  for (const waiting of board.tasks) {
    if (waiting.status !== "pending" || !waiting.depends_on.includes(reopened.id) || !waiting.machineLoss?.branch) continue;
    waiting.machineLoss = { ...waiting.machineLoss, branch: null };
    // The loss's part of the notes is rewritten; a review before it that still applies is kept (machineLossNotes).
    if (waiting.review) waiting.review = { ...waiting.review, notes: machineLossNotes(`The coding machine the previous worker ran on was lost mid-run, and ${reopened.id}, which that attempt was built on, has been reopened since. Start the task afresh.`, waiting.machineLoss.lastReview) };
    saveBoard(board);
  }
  for (const dependent of startedDependents(board, reopened.id)) {
    if (dependent.status === "in_progress") {
      if (team.held.has(dependent.task_id)) continue;
      team.held.set(dependent.task_id, { dependency: reopened.id, reason: reopened.reason });
      try {
        bus.send(SYSTEM, { type: "note", task_id: dependent.task_id, text: `Holding ${dependent.task_id}: its dependency ${reopened.id} was ${reopened.reason}. Its worker ${dependent.assigned_to ?? "(none)"} is being stopped; ${dependent.task_id} starts again once ${reopened.id} is accepted.` });
      } catch {
        // Refused by the board: already on it as an alert.
      }
      if (dependent.assigned_to) {
        try { stopRun(dependent.assigned_to); } catch { /* already settled */ }
      }
      continue;
    }
    const reviewer = dependent.reviewRunId;
    try {
      bus.send(SYSTEM, { type: "hold", task_id: dependent.task_id, dependency: reopened.id, reason: reopened.reason });
    } catch {
      // Refused by the board: already on it as an alert.
      continue;
    }
    if (reviewer && isHeldRun(reviewer)) {
      try { stopRun(reviewer); } catch { /* already settled */ }
    }
  }
}

// ─── The team's pull request ─────────────────────────────────────────────────

/** How often the team's pull request's checks are read, and how long one round's are waited for. */
let teamPrPollMs = 20_000;
let teamPrMaxWaitMs = 45 * 60_000;

/** Tests only: a pull request's checks are not waited on for real minutes. */
export function _setTeamPrTimingForTests(pollMs: number, maxWaitMs: number): void {
  teamPrPollMs = pollMs;
  teamPrMaxWaitMs = maxWaitMs;
}

/**
 * The pull request the team's goal asks for (`goalWantsPullRequest`, `asked`)
 * or the owner's pull-request switch publishes, as it does a single run's — the
 * ORCHESTRATOR's, never a worker's (a team's runs are refused every merge and
 * push: TEAM_MERGE_DENYLIST, the hook's merge guard). Reached only once every
 * task is accepted, the suite gate is green and the final review passed.
 *
 * Opened from the team's branch into the branch it forked from (or, on a later
 * round, the branch pushed again), then its checks are watched under the
 * single runs' own merge rules (`decideMerge`: a failed check, a conflict, a
 * hold label, no checks at all — each is a no). Then:
 *
 *  - RED: the failed jobs' logs are read (bounded), the failing tests and files
 *    named, and the tasks whose files_hint covers a failing file — every
 *    finished task when none does — go back to pending with the failure
 *    (`reopenForCi`, dependents first, what started on them held): answered
 *    `reoffered`, and the loop works them; after MAX_TEAM_CI_ROUNDS rounds the
 *    team fails with what still fails.
 *  - GREEN: merged when the goal asks for the merge (`goalWantsMerge`, read once,
 *    when it opened), else left open for the owner.
 *  - anything else that is not a merge: left open, and why.
 *
 * Null once the team was stopped.
 */
async function teamPullRequest(team: LiveTeam, asked: boolean): Promise<{ kind: "done" } | { kind: "reoffered"; tasks: string[] } | { kind: "failed"; detail: string } | null> {
  const { board, bus } = team;
  if (!board.branch || !board.base) return { kind: "done" };
  setTeamStatus(board, SYSTEM, "reviewing", board.pr ? `Pushing the fixes to pull request #${board.pr.number}` : asked ? "Opening the pull request the goal asks for" : "Publishing the team's branch as a pull request");
  saveBoard(board);
  // A watch-only look (the owner's Check again) stays one until it ends: a
  // restart mid-watch watches again rather than pushing. Every ending drops it.
  const record = (pr: TeamPr, note: string): TeamPr => {
    const { watchOnly, ...ended } = pr;
    bus.send(SYSTEM, { type: "pr", pr: watchOnly && pr.phase === "checks" ? pr : ended, note });
    return board.pr ?? pr;
  };
  let pr: TeamPr;
  if (!board.pr) {
    const opened = await openPullRequest({ directory: board.directory, branch: board.branch, base: board.base, title: teamPrTitle(board), body: teamPrBody(board, await getPrBodyIncludesTask(), await teamProofSections(board)) });
    if (team.stopRequested) return null;
    if (!opened.ok) return { kind: "failed", detail: asked ? `The goal asks for a pull request, and it could not be opened: ${opened.detail}` : `The team's pull request could not be opened: ${opened.detail}` };
    const now = Date.now();
    pr = record({
      number: opened.number, url: opened.url, branch: board.branch, base: board.base, phase: "checks",
      checks: { total: 0, passed: 0, failed: 0, pending: 0 }, merge: goalWantsMerge(board.goal), ciRounds: 0, failure: null, detail: null, openedAt: now, updatedAt: now,
    }, `Opened pull request #${opened.number} from ${board.branch} into ${board.base}${goalWantsMerge(board.goal) ? "; the goal asks for the merge, made once every check passes" : ""}.`);
  } else if (board.pr.watchOnly) {
    // The owner's Check again: the pull request as it is on GitHub. Its head
    // (the owner's own commits on it too) comes into the team branch first, so
    // a repair round builds on what the checks read and its push is a
    // fast-forward; work the team did since (the suite gate's re-offer) is
    // pushed, so what is watched and merged holds it.
    const watched = board.pr;
    const left = (detail: string) => {
      record({ ...watched, phase: "left_open", detail }, `Pull request #${watched.number} is left open: ${firstLine(detail, 300)}`);
      return { kind: "done" as const };
    };
    // Into its own remote-tracking ref, never FETCH_HEAD: a run's settle fetches the base in this folder too.
    const tracking = `refs/remotes/origin/${board.pr.branch}`;
    const fetched = await gitIn(board.directory, ["fetch", "--quiet", "origin", `+refs/heads/${board.pr.branch}:${tracking}`]);
    if (team.stopRequested) return null;
    if (fetched.code !== 0) return left(`its branch could not be read from GitHub: ${firstLine(fetched.stderr || fetched.stdout, 300)}`);
    const synced = await mergeWorkerBranch(board.directory, tracking, `Coding team ${board.id}: pull request #${board.pr.number} as it is on GitHub`);
    if (team.stopRequested) return null;
    if (!synced.ok) return left(`its branch on GitHub could not be brought into the team's: ${firstLine(synced.detail, 300)}`);
    const ahead = await gitIn(board.directory, ["rev-list", "--count", `${tracking}..HEAD`]);
    if (ahead.code === 0 && ahead.stdout.trim() === "0") {
      pr = record({ ...board.pr, phase: "checks", detail: null }, `Watching pull request #${board.pr.number} again, as it is on GitHub.`);
    } else {
      const pushed = await pushBranch(board.directory, board.branch);
      if (team.stopRequested) return null;
      if (!pushed.ok) return left(`the team's work since could not be pushed to it: ${firstLine(pushed.detail, 300)}`);
      pr = record({ ...board.pr, phase: "checks", detail: null }, `Pushed the team's work since to pull request #${board.pr.number}; its checks run again.`);
    }
  } else {
    const pushed = await pushBranch(board.directory, board.branch);
    if (team.stopRequested) return null;
    if (!pushed.ok) return { kind: "failed", detail: `The fixes could not be pushed to pull request #${board.pr.number}: ${pushed.detail}` };
    pr = record({ ...board.pr, phase: "checks", detail: null }, `Pushed round ${board.pr.ciRounds} of fixes to pull request #${board.pr.number}; its checks run again.`);
  }

  const startedAt = Date.now();
  // When this box marked a draft of it ready: the post-ready grace decideMerge
  // keeps, and the one ready it makes — a draft again after that is left open.
  let readyAt: number | null = null;
  for (;;) {
    await sleep(teamPrPollMs);
    if (team.stopRequested) return null;
    const snapshot = await readPullRequest(board.directory, pr.number);
    if (team.stopRequested) return null;
    if ("error" in snapshot) {
      if (Date.now() - startedAt < teamPrMaxWaitMs) continue;
      record({ ...pr, phase: "left_open", detail: snapshot.error }, `Pull request #${pr.number} could not be read from GitHub; it is left open. ${firstLine(snapshot.error, 300)}`);
      return { kind: "done" };
    }
    // Where its checks stand, on the board for the card — not a log line per poll.
    if (board.pr) {
      board.pr = { ...board.pr, checks: snapshot.checks, updatedAt: Date.now() };
      saveBoard(board);
      pr = board.pr;
    }
    const verdict = decideMerge({ snapshot, waitedMs: Math.min(Date.now() - startedAt, teamPrMaxWaitMs), reviewOk: true, sinceReadyMs: readyAt === null ? null : Date.now() - readyAt });
    if (verdict.action === "wait") {
      if (Date.now() - startedAt < teamPrMaxWaitMs) continue;
      record({ ...pr, phase: "left_open", detail: "Gave up waiting for its checks." }, `Pull request #${pr.number}: gave up waiting for its checks after ${Math.round(teamPrMaxWaitMs / 60_000)} minutes; it is left open.`);
      return { kind: "done" };
    }
    if (verdict.action === "ready") {
      // Somebody made a draft of it: readied once, and its checks waited on
      // again under the same ceiling. A ready GitHub refuses is left open.
      const readied = Date.now() - startedAt < teamPrMaxWaitMs
        ? await markPullRequestReady(board.directory, pr.number)
        : { ok: false as const, detail: "Gave up waiting for its checks." };
      if (team.stopRequested) return null;
      if (!readied.ok) {
        record({ ...pr, phase: "left_open", detail: readied.detail }, `Pull request #${pr.number} is a draft and could not be marked ready; it is left open. ${firstLine(readied.detail, 300)}`);
        return { kind: "done" };
      }
      readyAt = Date.now();
      continue;
    }
    if (verdict.action === "merge") {
      if (!pr.merge) {
        // With the base it targets now: the owner's choices follow a retarget (teamWait).
        record({ ...pr, phase: "green", base: snapshot.base ?? pr.base }, `Every check on pull request #${pr.number} passed. The goal did not ask for a merge, so it is left open for the owner.`);
        return { kind: "done" };
      }
      // The base it targets NOW, as this very read says: a retarget onto a
      // protected base since it opened is never merged.
      const base = snapshot.base ?? pr.base;
      if (isProtectedMergeBase(base)) {
        record({ ...pr, phase: "left_open", detail: `ClawBox never merges into ${base}.` }, `Pull request #${pr.number} is green, but it now targets ${base}, which ClawBox never merges into; it is left open for the owner.`);
        return { kind: "done" };
      }
      // A watch an answer brought back merges only the head its checks were
      // read on: read again with their commit in one response, the merge
      // bound to it. One nobody answered merges as it always has.
      let headSha: string | undefined;
      if (pr.rearmedByAnswer) {
        const at = await readPullRequestAtHead(board.directory, pr.number);
        if (team.stopRequested) return null;
        const still = "error" in at ? null : decideMerge({ snapshot: at, waitedMs: 0, reviewOk: true, sinceReadyMs: null });
        if ("error" in at || still?.action !== "merge" || !at.headSha || isProtectedMergeBase(at.base ?? pr.base)) {
          const why = "error" in at ? at.error : !at.headSha ? "GitHub did not say which commit it is at" : "it changed while it was being merged";
          record({ ...pr, phase: "left_open", detail: why }, `Pull request #${pr.number} is green, but was not merged: ${firstLine(why, 300)}. It is left open for the owner.`);
          return { kind: "done" };
        }
        headSha = at.headSha;
      }
      const merged = await mergePullRequest(board.directory, pr.number, ...(headSha ? [headSha] : []));
      if (!merged.ok) {
        record({ ...pr, phase: "left_open", detail: merged.detail }, `Pull request #${pr.number} is green but could not be merged: ${firstLine(merged.detail, 300)}`);
        return { kind: "done" };
      }
      record({ ...pr, phase: "merged" }, `Merged pull request #${pr.number}: every task accepted, the suite green, the final review passed and every check green.`);
      return { kind: "done" };
    }
    // Blocked. Failing checks: read, and the tasks they point at go back.
    if (snapshot.checks.failed > 0) {
      const failure = await readTeamCiFailure(board.directory, pr.number);
      if (team.stopRequested) return null;
      // The rounds it may have: more when the owner gave it one (`reopenTeam`).
      const cap = pr.maxCiRounds ?? MAX_TEAM_CI_ROUNDS;
      if (pr.ciRounds >= cap) {
        record({ ...pr, phase: "failed", failure }, `${ciFailureLine(failure)} — still red after ${cap} rounds of fixes.`);
        return { kind: "failed", detail: `The pull request's CI is still red after ${cap} rounds of fixes: ${ciFailureLine(failure)}.` };
      }
      const suspects = ciSuspects(board.tasks, failure.files);
      // A suspect that has had its fix rounds (TASK-3448): no CI round is spent
      // and nothing is said to be offered — the board refuses the send-back
      // and the team stops for the owner in that step.
      const capped = suspects.find((t) => underReview(board, t.task_id) && pastFixCap(board, t));
      if (capped) {
        record({ ...pr, phase: "failed_checks", failure }, `${ciFailureLine(failure)}. ${capped.task_id} has used its fix rounds, so nothing is offered again.`);
        bus.send(SYSTEM, { type: "ci_reopen", task_id: capped.task_id, notes: ciFixNotes(failure, { push: false, excerptChars: TEAM_CI_EXCERPT_CHARS }) });
        return null;
      }
      const round = pr.ciRounds + 1;
      record({ ...pr, phase: "failed_checks", failure, ciRounds: round }, `${ciFailureLine(failure)}. Offering ${suspects.map((t) => t.task_id).join(", ") || "nothing"} once more with the failure (round ${round} of ${cap}).`);
      const notes = ciFixNotes(failure, { push: false, excerptChars: TEAM_CI_EXCERPT_CHARS });
      // Dependents first, as the suite gate does: each suspect gets the
      // failure itself, and only what the failure did not point at is held.
      for (const task of [...suspects].reverse()) {
        if (!underReview(board, task.task_id)) continue;
        bus.send(SYSTEM, { type: "ci_reopen", task_id: task.task_id, notes });
      }
      return { kind: "reoffered", tasks: suspects.map((t) => t.task_id) };
    }
    record({ ...pr, phase: "left_open", detail: verdict.detail }, `Pull request #${pr.number} is left open: ${firstLine(verdict.detail, 300)}`);
    return { kind: "done" };
  }
}

/** The failure text a re-offered task's worker reads — shorter than a run's: the board keeps 2,000 characters of a rejection. */
const TEAM_CI_EXCERPT_CHARS = 900;

/** The team pull request's failing checks, read: their logs fetched (bounded), the tests and files named. */
async function readTeamCiFailure(dir: string, prNumber: number): Promise<CiFailure> {
  const snapshot = await readReviewSnapshot(dir, prNumber);
  const failed = "error" in snapshot ? [] : snapshot.checks.filter((c) => c.state === "fail");
  const logs = failed.length ? await readFailedCheckLogs(dir, failed) : [];
  return readCiFailure(prNumber, logs);
}

/**
 * The tasks a red CI goes back to: the finished tasks whose files_hint covers
 * a file the failure names — or, when it names none of theirs, every one of
 * them, as the suite gate does. Not limited by a task's two tries: the team's
 * CI rounds are the bound (`reopenForCi`).
 */
export function ciSuspects(tasks: TeamTask[], named: string[]): TeamTask[] {
  const open = tasks.filter((t) => t.status === "complete");
  const pointed = open.filter((t) => named.some((f) => outsideHint([f], t.files_hint, { scratch: false }).length === 0));
  return pointed.length ? pointed : open;
}

function teamPrTitle(board: TeamBoard): string {
  return `Coding team: ${firstLine(board.goal, 72)}`;
}

/**
 * What the pull request says: the goal, each task and what came of it —
 * redacted again where it is published (openPullRequest). The owner's "none"
 * for what a pull request carries of the task (`getPrBodyIncludesTask`, as a
 * single run's) leaves out the goal and the tasks' descriptions, its words.
 */
function teamPrBody(board: TeamBoard, taskMode: PrBodyTaskMode, proofs: readonly string[] = []): string {
  const withTask = taskMode !== "none";
  const tasks = board.tasks
    .filter((t) => t.status === "complete")
    .map((t) => `- ${t.task_id}${withTask ? `: ${firstLine(t.task_description, 160)}` : ""}${t.result ? ` — ${firstLine(t.result, 200)}` : ""}`);
  const lines = [
    ...(withTask ? [`Opened by ClawBox's coding team \`${board.id}\` for this goal:`, "", `> ${firstLine(board.goal, 600)}`] : [`Opened by ClawBox's coding team \`${board.id}\`.`]),
    "",
    "Tasks, each accepted:",
    ...tasks,
  ];
  // The public part of each accepted task's run's proof pack, as the project publishes it.
  const body = [...lines, ...proofs.flatMap((p) => ["", p])].join("\n");
  // Optional proof never costs the team its pull request: past the cap, one line says where the packs are.
  if (body.length <= TEAM_PR_BODY_MAX_CHARS) return body;
  return [...lines, "", "The accepted tasks' proof packs are left out: together they are too long for this description. Each is on its run's page in the Coding Agent app."].join("\n");
}

/** Where a team's pull request body stops taking proof blocks: GitHub refuses a body past 65,536 characters. */
const TEAM_PR_BODY_MAX_CHARS = 60_000;

/** The public part of the proof pack of each accepted task's run, ready for GitHub (publicProofSections). */
async function teamProofSections(board: TeamBoard): Promise<string[]> {
  try {
    const runIds = board.tasks.filter((t) => t.status === "complete" && t.assigned_to).map((t) => t.assigned_to as string);
    if (!runIds.length) return [];
    const project = await proofProjectFor({ id: board.id, projectId: board.projectId ?? null, directory: board.copyOf ?? board.directory, folderProject: board.folderProject, projectInstance: board.projectInstance }).catch(() => null);
    return await publicProofSections(runIds, project);
  } catch {
    // A pull request without its proof blocks is still the team's pull request.
    return [];
  }
}

/** Is `taskId` still the finished result its reviewer is reading — not held, not reopened, since? */
function underReview(board: TeamBoard, taskId: string): boolean {
  return board.tasks.find((t) => t.task_id === taskId)?.status === "complete";
}

// ─── Internals ───────────────────────────────────────────────────────────────

function isSettledStatus(status: TeamBoard["status"]): boolean {
  return isSettledTeamStatus(status);
}

/**
 * A board that says "working" with nobody working — the web server restarted
 * under it and the boot sweep (`closeOrphanedTeams`) has not reached it. A
 * queued one is not: it waits on disk for its turn. One the sweep is closing
 * is read as it stands: the sweep settles it, with the branches named.
 */
function settleOrphan(board: TeamBoard): TeamBoard {
  if (isSettledStatus(board.status) || live.has(board.id) || sweeping.has(board.id) || board.status === "queued") return board;
  setTeamStatus(board, SYSTEM, "failed", "The web server restarted while the team was working.");
  saveBoard(board);
  return board;
}

/** The board as the routes answer it, with the agent count worked out from it and the figures as of now (a working team's clock runs). */
function snapshot(board: TeamBoard, queue?: readonly string[]): TeamView {
  const at = board.status === "queued" ? (queue ?? queuedBoards().map((b) => b.id)).indexOf(board.id) : -1;
  return { ...(JSON.parse(JSON.stringify(board)) as TeamBoard), ...(board.helpRounds ? { helpRounds: endHelpRound(board.helpRounds, teamHelpOutcome(board)) } : {}), agents: teamAgents(board), metrics: teamMetrics(board), advice: shownAdvice(board), ...(at >= 0 ? { queuePosition: at + 1 } : {}) };
}

/**
 * `teamAdvice` as the card shows it: none for a team that left its
 * integration step out of the overlap measure and ran as planned
 * (`catchAllLeftOut`) — its note says why, and "a single run would have been
 * cheaper" beside it would say the opposite.
 */
function shownAdvice(board: TeamBoard): TeamAdvice | null {
  const advice = teamAdvice(board);
  if (board.singleRun || !advice?.catchAll?.length) return advice;
  return catchAllLeftOut(board, advice.catchAll).leftOut ? null : advice;
}

function firstLine(text: string, max: number): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
