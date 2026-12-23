"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMobileBack, usePhoneLayout } from "@/lib/mobile-back";
import { estimateRunProgress } from "@/lib/coding-agent-progress";
import { boxNowMs, noteBoxClock } from "@/lib/box-clock";
import { readCodingStarts, runRecordStartStep, START_POLL_MS, teamStartStep, type CodingStartView } from "@/lib/coding-start-phase";
import { samePlainData } from "@/lib/same-plain-data";
import { holdsResumableSession, isHeld, isLive, isSettled, type CodingPauseReason, type CodingRunStatus } from "@/lib/coding-agent-status";
import { pauseReasonText } from "@/lib/coding-pause-reason-copy";
import { isPrPending, type PrState } from "@/lib/coding-pr-state";
import type { Deliverable, DeliverableVerdict, RunAttempt } from "@/lib/coding-deliverable";
import type { RunAcceptance } from "@/lib/coding-acceptance";
import CodingRunAcceptance from "./CodingRunAcceptance";
import type { FinishStepsRecord } from "@/lib/coding-finish-steps";
import { foldReviewChecks, type ReviewLoop } from "@/lib/coding-review-state";
import { FIX_CAP_REASON_KEYS, type FixRounds } from "@/lib/coding-fix-rounds";
import { useT } from "@/lib/i18n";
import StatusMessage from "./StatusMessage";
import CodingAgentSettingsPanel from "./CodingAgentSettingsPanel";
import CodingAgentResetCard from "./CodingAgentResetCard";
import HelpTip from "./HelpTip";
import InstalledAppIcon from "./InstalledAppIcon";
import CodingAgentSetupWizard from "./CodingAgentSetupWizard";
import { APP_GROUND, BTN_BASE, BTN_DANGER, BTN_PRIMARY, BTN_PRIMARY_WIDE, BTN_QUIET, BTN_SECONDARY, CARD, CARD_SURFACE, INSET_SURFACE, PAGE_PAD, SECTION_LABEL, SEGMENT_OFF, SEGMENT_ON, SEGMENTED_TRACK } from "./coding-agent-ui";
import CodingProjectDeleteDialog from "./CodingProjectDeleteDialog";
import { HARNESS_TEST_PROJECT } from "@/lib/coding-agent-harness-test";
import { buildHarnessTestPrompt, dispatchChatMessage, openNewAppCard } from "@/lib/ui-events";
import { buildRunNotesPrompt } from "@/lib/coding-project-prompts";
import { renderText } from "@/lib/chat-markdown";
import { githubRepoName, githubWebUrl } from "@/lib/github-url";
import CodingRunTimeline, { describeStep } from "./CodingRunTimeline";
import CodingRunDenials, { type RunDenial } from "./CodingRunDenials";
import CodingRunCiCard, { type RunCiView } from "./CodingRunCiCard";
import CodingRunWorktreeCard, { worktreeCardApplies, type RunWorktreeView } from "./CodingRunWorktreeCard";
import CodingTaskDialog, { hasRunInputs, type RunInputs } from "./CodingTaskDialog";
import type { RunMessage } from "@/lib/coding-run-messages";
import RunProgressBar, { RUN_TONE } from "./RunProgressBar";
// The "3h ago" the rest of the desktop speaks — ClawKeep's helper and its
// keys, translated in every locale, rather than a second English-only one.
import { timeAgo } from "./clawkeep-ui";
import { formatBytes } from "@/lib/format-bytes";
import { artifactUrl } from "@/lib/use-coding-agent-activity";
import AnimatedNumber from "./AnimatedNumber";
import CodingRunSummary from "./CodingRunSummary";
import {
  OPEN_CODING_DECISION_EVENT,
  OPEN_CODING_RUN_EVENT,
  OPEN_CODING_TEAM_EVENT,
  dispatchOpenApp,
  dispatchOpenChat,
  notifyCodingAgentChanged,
  notifyCodingRunStarted,
  onCodingAgentChanged,
  onCodingDecisionChanged,
  onCodingRunStarted,
  onCodingTeamChanged,
  onStandaloneAppPage,
  standaloneAppHref,
  takePendingCodingDecision,
  takePendingCodingRun,
  takePendingCodingTeam,
} from "@/lib/ui-events";
import { NEW_APP_NAME_MAX } from "./NewAppWizardCard";
import TerminalApp from "./TerminalApp";
import VNCApp from "./VNCApp";
import CodingProjectWorkspace, { type WorkspaceTab } from "./CodingProjectWorkspace";
import CodingTeamPage, { isTeamActive, TEAM_STATUS_TONE, type TeamView } from "./CodingTeamPage";
import { mergeSlimRuns, mergeSlimTeams, runsSettledSinceHeld, teamsSettledSinceHeld } from "@/lib/coding-agent-slim";
import CodingProjectMcpServersCard from "./CodingProjectMcpServersCard";
import CodingProjectFinishStepsCard from "./CodingProjectFinishStepsCard";
import CodingProjectProofPackCard from "./CodingProjectProofPackCard";
import CodingRunFinishSteps from "./CodingRunFinishSteps";
import CodingRunProofPack, { type ProofPackView } from "./CodingRunProofPack";
import CodingProjectFoldersCard from "./CodingProjectFoldersCard";
import CodingAgentLiveAgents, { RunAgentsDiagram } from "./CodingAgentLiveAgents";
import CodingDecisionInbox, { DECISIONS_ROUTE, readDecisionList } from "./CodingDecisionInbox";
import type { DecisionEntry } from "@/lib/coding-decision-state";
import { turnsKnown } from "./CodingAgentDiagram";
import { livePreviewCommand } from "@/lib/coding-run-preview";
import { copyToClipboard } from "@/lib/clipboard";
import { taskTitle } from "@/lib/task-title";
import { monotonicNow } from "@/lib/visible-interval";
import type { AgentStatus, CodingProviderId, Effort, GitHubState } from "./CodingAgentSettingsPanel";
import { CLAUDE_REPAIR_REASON_KEY } from "./CodingAgentSettingsPanel";
import { CODING_PROVIDER_NAME_KEY } from "@/lib/coding-provider";
import type { ModelRole } from "@/lib/coding-role-models";

/**
 * The Coding Agent app — opened from the desktop icon of the same name.
 *
 * What a headless Claude Code run (src/lib/coding-agent.ts) needs and whether
 * it is there, a one-tap smoke test of that harness, and the recent runs with
 * their summaries and evidence.
 *
 * Above the runs, the owner's projects: every folder with a git history of
 * its own in their project folder, with what it is called, its last commit,
 * whether it is on the desktop and whether a run is working in it. The New
 * app wizard beside them does not start a run: it composes ONE message and
 * hands it to the mascot chat, because the assistant is the party that
 * scaffolds, delegates and verifies, and the owner continues there.
 *
 * The owner's switch, the project folder, the effort and the GitHub account
 * live in Settings → Coding Agent (CodingAgentSettingsPanel) now; the header
 * links there. The app still reads the same status route, because "is it on
 * and can it run" is the first thing this window has to answer, and the same
 * git route, because a run's Backup button only exists for a connected account.
 *
 * This icon used to open a terminal already running `claude-ds`. It opens this
 * instead, so the app and the thing it configures are finally the same thing.
 */

interface Run {
  id: string;
  task: string;
  directory: string;
  projectId: string | null;
  source: "agent" | "owner";
  status: CodingRunStatus;
  /** A QUEUED run's place: since when, and its 1-based position in line. Absent from an older server. */
  queued?: { at: number; position?: number } | null;
  /** Its pull request's FAILED CI, read — what the Fix CI card offers from. Absent from an older server. */
  ci?: RunCiView | null;
  startedAt: number;
  completedAt: number | null;
  summary: string | null;
  error: string | null;
  /** Set when the run died because the DEVICE's harness could not get a model
   *  to answer, rather than because of anything about the task. Absent on a
   *  record written before it was kept. */
  failureKind?: "harness_not_ready" | null;
  numTurns: number;
  /** The step ceiling the run was started with (`--max-turns`). Absent on a record from before the field. */
  maxTurns?: number;
  /** The session did real work and can be carried on in — a run that hit a ceiling. Absent on a record from before the field. */
  resumable?: boolean;
  /** The run's plan, as it last wrote it with TodoWrite. */
  todos?: { content?: string; status?: string; activeForm?: string }[];
  filesTouched: string[];
  permissionDenials: number;
  /** What was refused, in the owner's words. */
  deniedActions?: string[];
  /** The same refusals, structured: the text, the rule that would allow it
   *  and — when there is none — why. Absent on a record written before the
   *  field existed, which is why `deniedActions` is still read. */
  denials?: RunDenial[];
  /** The files this run was GIVEN and the folder they are in. Absent on a
   *  record written before the hand-over existed — and then nothing is drawn,
   *  because "no inputs" and "this build cannot say" are different answers. */
  inputs?: RunInputs | null;
  progress: string[];
  /** When each progress line happened, one for one with `progress`; absent on a record from before the field. */
  progressAt?: number[];
  effort?: Effort;
  /** Which account paid for this run, frozen when it started. Absent on a
   *  record written before the selector existed — such a run was on ClawBox
   *  AI, because there was nothing else to be on, but nothing is CLAIMED here:
   *  an absent field simply draws no line. */
  provider?: CodingProviderId;
  /** On a team run, the role its provider and model were chosen for
   *  (coding-role-models.ts: planner, worker, reviewer). Null on a solo
   *  run; absent on a record written before the field. */
  modelRole?: ModelRole | null;
  /** The model it was STARTED with — not `model`, which is what answered. */
  requestedModel?: string | null;
  /** Sub-agents working right now; 0 once the run has settled. */
  subagentsActive?: number;
  subagentsTotal?: number;
  subagentsByType?: Record<string, number>;
  modelsUsed?: string[];
  lastActivityAt?: number;
  /** The model the run started with, as the runner recorded it. */
  model?: string | null;
  activeSubagents?: { type: string; description: string; startedAt: number }[];
  /** The helpers that came back: what each did, when, and whether it was refused. */
  subagents?: { type: string; description: string; startedAt: number; endedAt: number; refused: boolean }[];
  /** The commit this run's work was recorded as — what a backup would push. */
  commit?: string | null;
  thinkingTokens?: number;
  tokensUsed?: number;
  sessionId?: string | null;
  /** Where Claude Code keeps this run's transcript, for the live preview. */
  transcriptPath?: string | null;
  /** The run this one is the automatic review pass of, when it is one. */
  reviewOf?: string | null;
  /** The run whose acceptance checks this one is the CHECKER of, when it is one. Absent on an older server. */
  acceptanceOf?: string | null;
  /** The checks that define done for this run and what its checker found
   *  (src/lib/coding-acceptance.ts). Absent on an older server, null on a run
   *  the feature was off for — and then nothing is drawn. */
  acceptance?: RunAcceptance | null;
  /** The run whose pull request this one is a REVIEW ROUND of, when it is one. */
  reviewLoopOf?: string | null;
  /** Which round of that loop it is, 1-based. Absent on a run recorded before
   *  the field, where the chip falls back to naming the loop alone. */
  reviewRound?: number | null;
  /** The review loop over this run's pull request — the rounds of CI failures,
   *  review comments and conflicts the box handed back to the harness after the
   *  pull request was opened. Absent on a run recorded before the loop. */
  review?: ReviewLoop | null;
  /** The fix-round cap's count for this run's change, and where it stopped it
   *  (TASK-3448). Absent on a run nothing sent back, and from an older server. */
  fixRounds?: FixRounds | null;
  /** Set on a run a coding team spawned: which team, in which role, for which task. */
  team?: { id: string; role: "planner" | "worker" | "reviewer" | "lead"; taskId: string | null } | null;
  /** The pull request this run's work went into, while the auto-PR switch is
   *  on. Optional: a run recorded before the feature has none. */
  pr?: PrState | null;
  /** The run's evidence folder — screenshots, test output and its report.md.
   *  `markdown` is the kind that opens rendered in the app; every other
   *  non-image opens as the plain text the route serves it as. */
  artifacts?: { name: string; bytes: number; kind: "image" | "audio" | "markdown" | "text" | "other" }[];
  /** Something this run started is still running now that it has settled —
   *  the server an app serves itself on, most often. Never true of a run
   *  that was stopped or failed: those have their group ended for them. */
  leftover?: boolean;
  /**
   * The run's own copy of the project — a git worktree on a branch of its own
   * — or absent/null when it worked in the project folder itself, which is
   * every run this box made before worktrees existed.
   */
  worktree?: RunWorktreeView | null;
  /** A multi-folder run's copies, one per repository (TASK-2757); absent on every other run. */
  multiFolder?: { project: string };
  /** WHY a paused run is paused. Absent on a record written before it was
   *  kept, which reads the same as an ordinary pause: nothing to explain. */
  pauseReason?: CodingPauseReason | null;
  /** What the run had to leave behind before the box would call it finished.
   *  Absent on a record written before deliverables existed, and on a run
   *  nobody set one for — which is most of them. */
  deliverable?: Deliverable | null;
  /** The last verdict on it: there, or what is missing. */
  deliverableCheck?: DeliverableVerdict | null;
  /** Every go at it, the run's own first turn included. */
  attempts?: RunAttempt[];
  /** The project's finish steps as the box last ran them (src/lib/coding-finish-steps.ts). Absent on an older server and where none ran. */
  finishSteps?: FinishStepsRecord | null;
  /** The box's proof pack (src/lib/coding-proof-pack.ts) on a full read of a
   *  settled run: the pack, or why there is none. Absent from the slim poll
   *  and on an older server; CodingRunProofPack reads it then. */
  proofPack?: ProofPackView | null;
  /** What the owner (or the assistant) has told this run while it works, and
   *  whether the harness has had each of them yet. Absent on a server that
   *  predates the queue, which is why the card reads it defensively. */
  messages?: RunMessage[];
}

/**
 * The status payload as this app reads it: the shared wire type plus the
 * task ceiling, which only the New wizard needs — it is the bound the run
 * route will hold the assistant's task to, so the description is held to it
 * here, before the handoff.
 */
type AppStatus = AgentStatus & { maxTaskChars?: number };

/** One project, as GET /setup-api/coding-agent/projects describes it. */
interface Project {
  folder: string;
  directory: string;
  /** The owner's project folder, or a code project under data/code-projects. */
  kind: "folder" | "codeProject";
  name: string;
  lastCommit: { subject: string; date: number } | null;
  onDesktop: boolean;
  /** The project's own icon, once the box has drawn one; null while it has not. */
  iconUrl?: string | null;
  latestRun: Pick<Run, "id" | "status" | "task" | "startedAt" | "completedAt"> | null;
  /** The project's clawbox.json, when it is a ClawBox app (src/lib/clawbox-manifest.ts). */
  app?: { name: string; description: string | null; kind: string | null; port: number | null } | null;
}

// The wizard's name bound lives with the wizard now (NewAppWizardCard); it is
// re-exported here so the test that pins it to the project library's
// MAX_PROJECT_NAME_LENGTH keeps one import to reach it by.
export { NEW_APP_NAME_MAX };

/**
 * The desktop's id for a deployed web app. page.tsx builds every installed
 * app's id as `installed-<appId>`, and a web app's appId is its folder under
 * data/webapps — the project folder. Exported so the test can pin the
 * spelling against the one the desktop matches on.
 */
/**
 * Put a project whose clawbox.json names a port on the desktop — the box
 * checks that the project's own server is listening first
 * (src/lib/app-proxy.ts) — and answer the refusal's sentence when it is not.
 */
async function addProjectToDesktop(directory: string): Promise<string | null> {
  try {
    const res = await fetch("/setup-api/coding-agent/projects/desktop", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ directory }),
    });
    const data = await res.json().catch(() => ({})) as { error?: string };
    return res.ok ? null : (data.error || "Could not add the app to the desktop.");
  } catch {
    return "Could not add the app to the desktop.";
  }
}

export function installedAppId(folder: string): string {
  return `installed-${folder}`;
}

/** One page of runs. The list is open by default now, so it has to be paged
 *  rather than unbounded — a long history should not push the settings off
 *  the top of the window. */
/** How many pictures a run's evidence card shows before it asks to be unfolded. */
const ARTIFACT_PREVIEW = 4;
/** How many changed files a settled run's What changed lists before "All N". */
const CHANGED_FILES_PREVIEW = 6;
const RUNS_PAGE = 10;
const POLL_MS = 5_000;
/**
 * How long a timed status read (a tick of `load`) may stay out before it is
 * given up. While one is out no tick starts another, so one the box never
 * answered stopped every timed status read for good — the one after a failed
 * `claude` repair's backoff included. As in CodingAgentSettingsPanel.tsx.
 */
const TIMED_READ_DEADLINE_MS = 30_000;
/**
 * How often the LIVE poll re-asks whether a GitHub account is connected.
 * That read is `gh auth status` on the box — a process and a round trip to
 * api.github.com — and the live poll ran it every 5 s for as long as a run
 * worked or a pull request waited on its checks: 720 calls to GitHub an hour,
 * for an answer that changes when the owner signs in or out (which re-reads at
 * once — `onCodingAgentChanged`, focus, the backup's own re-probe) or when
 * github.com stops answering. Every read that is not the clock's still asks.
 * Timed on `monotonicNow()`: the box's wall clock steps at NTP sync, and a
 * step back stopped the live poll re-reading GitHub for the step's length.
 */
const GITHUB_LIVE_POLL_MS = 60_000;
/** How often the page's clock (`now`) moves while a run is live: the progress bar and the helpers' timers. */
export const NOW_LIVE_TICK_MS = 1_000;
/** …and while nothing is: only the "N minutes ago" labels read it then, and a minute is their grain. */
export const NOW_IDLE_TICK_MS = 60_000;
/** The five reads `load()` makes. */
type Reader = "status" | "runs" | "github" | "projects" | "teams" | "decisions";
/** How long a two-tap confirmation stays armed before the offer is taken back. */
const CONFIRM_MS = 5_000;

/** Elapsed time, readable at every scale a run can reach — seconds to days. */
function duration(run: Run): string {
  const total = Math.max(0, Math.round(((run.completedAt ?? boxNowMs()) - run.startedAt) / 1000));
  if (total < 60) return `${total}s`;
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${total % 60}s`;
}

/**
 * Which model or models did the work — what actually ANSWERED, falling back to
 * what the run was started with when the record predates `modelsUsed`. Null
 * rather than a dash: a caller that has nothing to say says nothing.
 */
function runModels(run: Run): string | null {
  if (run.modelsUsed?.length) return run.modelsUsed.join(" + ");
  return run.model ?? run.requestedModel ?? null;
}

/** Compact token counts: 1.3M reads better than 1,317,787 in a list row. */
function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

function firstLine(text: string, max = 100): string {
  return taskTitle(text, max);
}

/**
 * How many projects home lists before "Show all (N)" — the owner's ask of
 * 2026-10-30 ("when we have many projects we need to scroll a lot — don't
 * show all of them initially"). Collapsed again on every open of the app:
 * no memory, no input.
 */
const PROJECTS_PAGE = 6;
/** A 44 × 44 header control — the back arrow and the Settings gear. */
const HEADER_ICON_BUTTON = "shrink-0 inline-flex h-11 w-11 items-center justify-center rounded-xl text-[var(--text-secondary)] hover:bg-white/[0.06] hover:text-[var(--text-primary)] cursor-pointer"
  + " focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--coral-ring)]";
/** Older runs a window keeps open copies of — the pages it has visited and the "Show older" pages it asked for, not the history. */
const MAX_OLDER_RUNS_HELD = 100;
/** Older runs one "Show older" fetches for a project's Runs tab (the route caps a page at 50). */
const OLDER_PAGE = 20;

/** A run pointed at a code project by id belongs to that project and no
 *  other — its folder is under the checkout, so matching it by directory as
 *  well would also list it under the folder project that holds the checkout.
 *  A run with no id belongs to the project whose folder it worked in. */
function runBelongsTo(r: Run, pr: Project): boolean {
  if (r.projectId) return pr.kind === "codeProject" && r.projectId === pr.folder;
  // A run with a copy of its own works two folders deeper, so the folder it
  // BELONGS to is the copy's project — matching `directory` alone would file
  // every such run under nothing.
  return (r.worktree?.project ?? r.multiFolder?.project ?? r.directory) === pr.directory;
}

/** The project a team works in: a code project by its id, a folder by its path — a copy of its own files under the project it copies. */
function teamBelongsTo(team: TeamView, pr: Project): boolean {
  return pr.kind === "codeProject" ? team.projectId === pr.folder : (team.copyOf ?? team.directory) === pr.directory;
}

/**
 * The project this run worked in, when it is no longer on the box — the name
 * alone, or null when nothing is missing.
 *
 * Run records keep their history when a project folder is removed, so a run
 * whose project is gone still has a page and still has to be readable. Without
 * this it rendered as a run belonging to nothing, which is what a team worker in
 * a worktree also looks like, and the two need different things said.
 *
 * Derived rather than stamped on the record, deliberately: the answer has to
 * survive a reload and a second browser, and the one durable fact is the shape
 * of the run's own folder against the listing the box just served. The rule is
 * `projectScopeFor`'s, spelled client-side — a code project is named by its id,
 * a folder project by the FIRST segment under the owner's project folder — so a
 * run working three levels down in a project that is still there is not mistaken
 * for one whose project is gone.
 */
function missingProjectOf(r: Run, projects: Project[], projectsDir: string | null): string | null {
  if (projects.some((pr) => runBelongsTo(r, pr))) return null;
  // The Test-harness button's scratch project is KEPT OUT of the listing on
  // purpose (listProjects skips HARNESS_TEST_PROJECT_ID), so its smoke run
  // matches no row by design — and this said "harness-test — removed" about a
  // folder the box had just made and never touched. "Belongs to no listed
  // project" and "its project was removed" are different facts, and this is the
  // one place the listing cannot tell them apart for us.
  if (r.projectId === HARNESS_TEST_PROJECT) return null;
  if (r.projectId) {
    return projects.some((pr) => pr.kind === "codeProject" && pr.folder === r.projectId) ? null : r.projectId;
  }
  if (!projectsDir) return null;
  const worked = r.worktree?.project ?? r.multiFolder?.project ?? r.directory;
  if (typeof worked !== "string" || !worked) return null;
  const base = projectsDir.endsWith("/") ? projectsDir : `${projectsDir}/`;
  if (!worked.startsWith(base)) return null;
  // A dot-folder is state, not a project — the same cut the listing makes.
  const first = worked.slice(base.length).split("/")[0];
  if (!first || first.startsWith(".")) return null;
  return projects.some((pr) => pr.kind === "folder" && pr.folder === first) ? null : first;
}

interface GitInfo {
  branch: string | null;
  commits: number;
  remote: string | null;
  lastCommit: { subject: string; date: number } | null;
}

/**
 * The open project's git block: branch, commits, origin. Fetched when the
 * page opens; origin is the "is this on GitHub yet" answer the store plan
 * needs, so the page shows it plainly. Keyed by folder so a stale fetch
 * never shows one project's remote on another's page — and no
 * reset-in-effect.
 *
 * Read again when the project's last commit changes — the projects poll
 * already surfaces a run's commit, so the block follows it for free — and
 * when `version` is bumped, which a successful backup does so the remote
 * line stops saying "not on GitHub yet" about a folder that just got there.
 * Never on every poll: each read is three git spawns, and on a Jetson each
 * spawn is felt.
 */
function useProjectGit(project: Project | null, version: number): GitInfo | null {
  const [git, setGit] = useState<{ dir: string; info: GitInfo } | null>(null);
  const dir = project?.directory ?? null;
  const query = !project
    ? null
    : project.kind === "codeProject"
      ? `projectId=${encodeURIComponent(project.folder)}`
      : `directory=${encodeURIComponent(project.directory)}`;
  const committedAt = project?.lastCommit?.date ?? null;
  useEffect(() => {
    if (!dir || !query) return;
    let gone = false;
    fetch(`/setup-api/coding-agent/git?${query}`, { cache: "no-store" })
      .then(async (res) => (res.ok ? res.json() : null))
      .then((data) => { if (!gone && data?.git) setGit({ dir, info: data.git }); })
      .catch(() => { /* the page simply shows no git block */ });
    return () => { gone = true; };
  }, [dir, query, committedAt, version]);
  return git && git.dir === dir ? git.info : null;
}

/**
 * A project's picture, in a box of the caller's choosing.
 *
 * The size has to come from here, not from InstalledAppIcon: that component
 * was written for the desktop's colour tiles, where the picture is meant to
 * bleed to the tile's edge, so its <img> is `w-full h-full` and its `size`
 * prop only ever sizes the fallback glyph. Handed to a flex row with no box
 * around it, the icon took the whole width of the project row and pushed the
 * name and the chips onto the next line.
 */
function ProjectIcon({ project, size }: { project: Project; size: "w-6 h-6" | "w-7 h-7" | "w-10 h-10" }) {
  if (!project.iconUrl) return null;
  return (
    <span className={`${size} shrink-0 rounded-md overflow-hidden flex items-center justify-center`}>
      <InstalledAppIcon appId={project.folder} iconUrl={project.iconUrl} name={project.name} size={size} />
    </span>
  );
}

/**
 * One of the four figures a run is WATCHED by: steps, files, duration, tokens.
 *
 * Bigger than the rest of the rail on purpose — these are the numbers that
 * move while a run works, and in a grid where every value was the same 14 px
 * they had to be hunted for among a commit hash and a model identifier.
 *
 * Nothing here truncates. The tiles were ~118 px wide in the rail they used to
 * sit in, and a Bulgarian label ("Променени файлове", 128 px) and a Japanese
 * hint ("思考中 · 166821 トークン") both overflowed it — ellipsised in every
 * locale, with the hint carrying no `title` and a phone offering no hover at
 * all, so the figure was simply unreadable. A tile that grows a line is the
 * cheaper answer than a figure nobody can read; the grid stretches its row to
 * match. Since 2026-10-30 the four tiles are a row of the run page's one
 * column (2×2 on a phone, four across from `@md`) — still the ONE home of
 * these numbers.
 */
function StatTile({ label, value, hint, testId }: { label: string; value: ReactNode; hint?: string; testId?: string }) {
  return (
    <div className={`${CARD_SURFACE} px-3 py-2 min-w-0`} data-testid={testId}>
      <div className="text-[10px] uppercase tracking-wider text-[var(--text-muted)] break-words">{label}</div>
      <div className="mt-0.5 text-lg leading-tight font-semibold text-[var(--text-primary)] break-words" title={hint ?? (typeof value === "string" ? value : undefined)}>{value}</div>
      {hint && <div className="mt-0.5 text-[10px] text-[var(--text-muted)] break-words" title={hint}>{hint}</div>}
    </div>
  );
}

/**
 * A figure that is looked UP rather than watched — the models that answered,
 * the commit, what was refused: a `<dl>` row of the run page's closed Details
 * fold (2026-10-30; the rail these rows sat in is gone).
 *
 * A row across the full width rather than a tile: the longest value on the
 * whole page is a model identifier, and in a ~118 px tile it had nowhere to
 * go. Here it has the column's width and wraps at its own hyphens, which is
 * where a name like `deepseek-v4-flash[1m]` wants to break.
 */
function StatLine({ label, value, hint, note, mono = false, testId }: { label: string; value: string; hint?: string; note?: string; mono?: boolean; testId?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-1.5 min-w-0" data-testid={testId}>
      <dt className="shrink-0 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">{label}</dt>
      <dd className={`min-w-0 text-right text-[11px] text-[var(--text-secondary)] break-words ${mono ? "font-mono" : ""}`}>
        {value}
        {hint && <span className="block text-[10px] text-[var(--text-muted)] break-words">{hint}</span>}
        {/* Words, not an identifier: never in the value's monospace. */}
        {note && <span className="block font-sans text-[10px] text-[var(--text-muted)] break-words" data-testid={testId ? `${testId}-note` : undefined}>{note}</span>}
      </dd>
    </div>
  );
}

/** Every run button's shape; the action's own colour is added per row. */
const RUN_BUTTON = "text-xs px-2.5 py-1 rounded-lg border disabled:opacity-50";

/**
 * What a held run offers first, by status: pause it, resume it, start it.
 * A settled run offers nothing here. The route is also the button's test id
 * (`coding-agent-<route>-<runId>`) and the key of the message shown when it
 * is refused.
 */
const RUN_ACTION: Partial<Record<CodingRunStatus, { route: "pause" | "resume" | "start" | "continue"; label: string; failed: string; className: string }>> = {
  running: { route: "pause", label: "codingAgent.pause", failed: "codingAgent.pauseFailed", className: "border-white/10 text-[var(--text-primary)] hover:bg-white/5" },
  paused: { route: "resume", label: "codingAgent.resume", failed: "codingAgent.resumeFailed", className: "border-sky-300/40 text-sky-300 hover:bg-sky-300/10" },
  // A run that gave up offers the same gesture, and for the same reason: its
  // session is intact and Resume carries on in it. Without this the one thing
  // that helps was offered nowhere, and the only way on was a fresh run that
  // would start the task over.
  gave_up: { route: "resume", label: "codingAgent.resume", failed: "codingAgent.resumeFailed", className: "border-amber-300/40 text-amber-300 hover:bg-amber-300/10" },
  draft: { route: "start", label: "codingAgent.startDraft", failed: "codingAgent.startFailed", className: "border-violet-300/40 text-violet-300 hover:bg-violet-300/10" },
  // A run that hit a ceiling (the step limit, the cost ceiling) settles
  // failed AND resumable: the session did real work and simply ran out of
  // room. Continue is a continuation of it — `POST run { resumeRunId }`, the
  // path Fix CI takes — which re-reads the settings and so gets a fresh
  // ceiling; it is offered only while `resumable` says the session can take
  // it (runControls), since a failure that is not a ceiling starts over.
  failed: { route: "continue", label: "codingAgent.continueRun", failed: "codingAgent.continueFailed", className: "border-amber-300/40 text-amber-300 hover:bg-amber-300/10" },
};

/** What a Continue asks the harness for, in its own language — the session holds the task. */
const CONTINUE_TASK = "Continue the task you were working on in this session: finish what remains, then report what you did.";


/**
 * `meta` rides on the window's record (page.tsx `openApp(appId, forceNew,
 * meta)`): what the app should open on when the desktop was asked for a
 * place in it — `runId`, `teamId` or `projectId`, from `ui_open_app coding`
 * with a target (mcp/tools/desktop.ts). Read once, on mount; the run and the
 * team also arrive through the hand-off slots below, which an open window
 * hears too.
 */
export default function CodingAgentApp({ meta }: { meta?: Record<string, string> } = {}) {
  const { t, locale } = useT();
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  // The starts on their way and the ones refused: the runs list's `starting`.
  const [starts, setStarts] = useState<CodingStartView[]>([]);
  /** The recent coding teams, newest first — what home's Now cards and the Team page draw. */
  const [teams, setTeams] = useState<TeamView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The refused action's sentence is drawn at the TOP of the page (see where
  // it is rendered) and brought on screen when it appears: a control pressed
  // far down a long list is no closer to the top than it was to the bottom.
  const errorRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);
  /** The run whose own page is open — a page now, not a row that unfolds. */
  const [openRunId, setOpenRunId] = useState<string | null>(null);
  /**
   * The team whose own page is open (CodingTeamPage, the redesign's step 5).
   * Kept while one of its member runs is open from it, so Back from that run
   * leads to the team rather than to the project; cleared by every other way
   * of opening a run.
   */
  const [openTeamId, setOpenTeamId] = useState<string | null>(null);
  // The run whose page is in Live view — the browser it drives over its
  // terminal, filling the window. Keyed by the run rather than a flag, so
  // opening another run lands on its normal page and a run that settles
  // simply falls out of the view (the toggle exists only while it is live).
  // The browser preview above a live run's terminal, shown or folded.
  // The live card's tab — Timeline, Terminal or Browser, one at a time —
  // remembered per run, so another run's page opens on its timeline.
  // `terminalSeen`: the terminal pane is mounted on the Terminal tab's first
  // selection and kept from then on (it types its command once, and a
  // remount would tail from the top) — not on every live run page, where
  // most owners never open it and it cost a PTY and a tail each.
  const [liveTabFor, setLiveTabFor] = useState<{ id: string; tab: "timeline" | "terminal" | "browser"; terminalSeen: boolean } | null>(null);
  /** How many MCP servers each project's runs start with, as its Setup tab's card last read them — the count on the tab. */
  /** The markdown artifact open in the preview dialog, if any. */
  // The run whose whole evidence list is unfolded. A run that screenshots
  // every step files dozens of pictures, and drawn in full they pushed the
  // summary and the files off the page; the card shows a few and the rest
  // on request. Keyed by run so the next run's page starts folded.
  const [artifactsOpenFor, setArtifactsOpenFor] = useState<string | null>(null);
  // The run whose whole list of changed files is unfolded in What changed.
  const [filesOpenFor, setFilesOpenFor] = useState<string | null>(null);
  // The run whose whole task is open in its dialog (null: none).
  const [taskOpenFor, setTaskOpenFor] = useState<string | null>(null);
  // Runs are behind a button: the answer to "is this on and does it work" is
  // the whole point of opening this window, and a list of past runs pushed it
  // below the fold.
  // Open by default: the history is the reason the window gets opened once
  // the switch is already on.
  const [runsShown, setRunsShown] = useState(RUNS_PAGE);
  const [github, setGithub] = useState<GitHubState | null>(null);
  // Decided once: the route does not change under a mounted window. The
  // Settings link renders differently on the standalone page (below), and
  // the New app wizard is not offered there at all: it ends in the mascot
  // chat, which that page does not mount, so a message dispatched from it
  // would reach nothing while the card said "handed to the assistant".
  const [standalone] = useState(onStandaloneAppPage);
  const [projects, setProjects] = useState<Project[]>([]);
  /** The project folder the list was read from; null until one is set. */
  const [projectsDir, setProjectsDir] = useState<string | null>(null);
  /** Which folder name was just copied, for the two-second "Copied". */
  const [copiedFolder, setCopiedFolder] = useState<string | null>(null);
  /**
   * The project whose Delete dialog is open, if any.
   *
   * The whole row rather than its folder name: the dialog titles itself with
   * the NAME the list shows (a code project's is its project.json name, not its
   * folder) while every request it makes is keyed by the folder and the kind.
   */
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  /** Where the last removed project went — the line the list keeps afterwards. */
  const [removedProject, setRemovedProject] = useState<{ folder: string; trashPath: string } | null>(null);
  // Pull requests opened from a project's page this session, by folder.
  const [projectPrs, setProjectPrs] = useState<Record<string, { number: number; url: string }>>({});
  // The New app wizard: an inline card, closed by Cancel, by Create, and
  // never by a poll. `handed` is the line left behind once the message is
  // in the chat — the card is gone by then, and the chat is where to look.
  // Clearing is two taps, not a browser confirm(): the second tap is the
  // confirmation. The offer is taken back on its own after CONFIRM_MS, and
  // whenever the settings page is left or entered — an armed red button
  // found minutes later is a mis-tap waiting to happen. A timer rather than
  // blur alone: iOS Safari does not focus a button on tap, so on the phone
  // this app is made for a blur would never come.
  const [confirmClear, setConfirmClear] = useState(false);
  const confirmClearTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disarmClear = () => {
    if (confirmClearTimer.current) clearTimeout(confirmClearTimer.current);
    confirmClearTimer.current = null;
    setConfirmClear(false);
  };
  const armClear = () => {
    if (confirmClearTimer.current) clearTimeout(confirmClearTimer.current);
    confirmClearTimer.current = setTimeout(() => {
      confirmClearTimer.current = null;
      setConfirmClear(false);
    }, CONFIRM_MS);
    setConfirmClear(true);
  };
  useEffect(() => () => { if (confirmClearTimer.current) clearTimeout(confirmClearTimer.current); }, []);
  // Which face the window shows — see `view` below. The settings page sits
  // over whichever project was open, so Back returns there.
  const [page, setPage] = useState<"home" | "settings" | "decisions">("home");
  /** The decision inbox (src/lib/coding-decisions.ts): open entries first, as the route lists them. */
  const [decisions, setDecisions] = useState<DecisionEntry[]>([]);
  /** How the last read of the inbox went: "none waiting" is said only after one that worked. */
  const [decisionsRead, setDecisionsRead] = useState<"pending" | "ok" | "failed">("pending");
  // Whether the signed-in user may answer, as the decisions route says (see readDecisions).
  const [canAnswerDecisions, setCanAnswerDecisions] = useState(true);
  /** The entry the desktop's card handed off, marked on the inbox face. */
  const [focusDecisionId, setFocusDecisionId] = useState<string | null>(null);
  /**
   * Older runs this window holds — the pages a project's "Show older" asked
   * for, or one looked up by id for a run past the recent thirty. Kept beside
   * `runs` rather than in it: the poll replaces `runs` wholesale, and these
   * are not on that list. A project's Runs tab lists its own among them.
   */
  const [olderRuns, setOlderRuns] = useState<Run[]>([]);
  /** How far a project's "Show older" has paged: the box's total for the folder and how many were fetched. */
  const [olderPage, setOlderPage] = useState<{ project: string; total: number; loaded: number } | null>(null);
  const [olderBusy, setOlderBusy] = useState(false);
  const [openProjectDir, setOpenProjectDir] = useState<string | null>(null);
  /** The tab a project page opens on when it was asked for by a run's **See the diff** (`ref`: that commit) — read once, as the workspace mounts. */
  const [workspaceTab, setWorkspaceTab] = useState<{ directory: string; tab: WorkspaceTab; ref?: string } | null>(null);
  useEffect(() => {
    // One-shot: the workspace has read it by now, and the next visit to the
    // project opens on its own default again.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (workspaceTab && openProjectDir === workspaceTab.directory) setWorkspaceTab(null);
  }, [workspaceTab, openProjectDir]);
  /** The project whose Tools checklist (MCP servers) is unfolded — read only then. */
  const [toolsOpenFor, setToolsOpenFor] = useState<string | null>(null);
  /** Bumped when this window changed the open project's git state itself
   *  (a backup), so the git block re-reads without a new commit. */
  const [gitVersion, setGitVersion] = useState(0);

  // `load` must not re-run because a translation function was re-created: a
  // refetch on every render would restart the live poll and overwrite the
  // run list mid-read. Read `t` through a ref instead, synchronised after
  // commit so a discarded render never leaks into it.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  /** Reads still on their way, by reader — what a tick of the live poll checks before starting another. */
  const readsOut = useRef<Record<Reader, number>>({ status: 0, runs: 0, github: 0, projects: 0, teams: 0, decisions: 0 });
  // What the window holds, for a tick to compare its slim answer against: a
  // run or a team that settled since the last read has final text the slim
  // record does not carry, and the tick asks for a whole read at once.
  const runsRef = useRef<Run[]>([]);
  const teamsRef = useRef<TeamView[]>([]);
  useEffect(() => { runsRef.current = runs; }, [runs]);
  useEffect(() => { teamsRef.current = teams; }, [teams]);
  const settleReadDue = useRef(false);
  /** Bumped by a tick that saw something settle; the effect below answers it with a whole read. */
  const [settleReadAsked, setSettleReadAsked] = useState(0);
  /** When the GitHub read was last started, by any caller, on `monotonicNow()`'s clock. */
  const githubAskedAt = useRef(Number.NEGATIVE_INFINITY);

  /**
   * `tick` is the live poll's clock (every POLL_MS while a run works). A tick
   * starts no reader whose previous read is still on its way — on a busy box,
   * or with github.com not answering (`gh` waits up to a minute), the reads
   * used to pile up a dozen deep — and asks GitHub only every
   * GITHUB_LIVE_POLL_MS. Every other caller (mount, focus, Settings saving, an
   * action's own re-read, the read after a run settles) reads all four, as
   * it always did.
   */
  /** The decision inbox, open and closed — its own reader, for load() and for the ring's word that an entry moved. */
  // Reads applied in the order they were ISSUED: an older read landing after a
  // newer one's list never puts its older list back.
  const decisionReads = useRef({ issued: 0, applied: 0 });
  // And a read that left before a refused answer does not give the buttons back.
  const answerRefusals = useRef(0);
  const readDecisions = useCallback(() => {
    const seq = ++decisionReads.current.issued;
    const refusals = answerRefusals.current;
    const stale = () => seq < decisionReads.current.applied;
    return fetch(`${DECISIONS_ROUTE}?status=all`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) { if (!stale()) setDecisionsRead("failed"); return; }
      const data = await r.json().catch(() => null) as { decisions?: unknown; canAnswer?: unknown } | null;
      if (!Array.isArray(data?.decisions)) { if (!stale()) setDecisionsRead("failed"); return; }
      if (stale()) return;
      decisionReads.current.applied = seq;
      if (refusals === answerRefusals.current) setCanAnswerDecisions(data.canAnswer !== false);
      const next = readDecisionList(data.decisions);
      setDecisions((prev) => (samePlainData(prev, next) ? prev : next));
      setDecisionsRead("ok");
    }, () => { if (!stale()) setDecisionsRead("failed"); });
  }, []);

  const load = useCallback(async ({ tick = false }: { tick?: boolean } = {}) => {
    const out = readsOut.current;
    const read = (name: Reader, go: () => Promise<void>): Promise<void> => {
      if (tick && out[name] > 0) return Promise.resolve();
      out[name] += 1;
      return go().finally(() => { out[name] -= 1; });
    };
    // Four reads, each APPLIED AS IT LANDS rather than all four together:
    // the projects read costs the device a `git log` per project and, on a
    // busy box (a run going, a build), takes seconds — and while the four
    // were awaited as one, the run page kept saying RUNNING for that long
    // after Pause or Stop had answered (the sweep of 2026-09-07). The runs
    // and the status are what an action's feedback needs, so they must not
    // wait for the slowest reader.
    const status = read("status", () => {
      const sentAt = Date.now();
      // A tick's read has a deadline (TIMED_READ_DEADLINE_MS); given up, it
      // changes nothing on screen, and `read` lets the next tick ask again.
      const abort = tick ? new AbortController() : null;
      const deadline = abort ? setTimeout(() => abort.abort(), TIMED_READ_DEADLINE_MS) : undefined;
      return fetch("/setup-api/coding-agent/status", { cache: "no-store", ...(abort ? { signal: abort.signal } : {}) }).then(async (s) => {
        // The window's "N ago"s and run clocks are the box's (src/lib/box-clock.ts),
        // and on its own page this is the read that says what that clock reads.
        noteBoxClock(s, sentAt);
        if (!s.ok) throw new Error("status");
        const next = await s.json() as AppStatus;
        if (abort?.signal.aborted) return;
        setStatus(next);
      }).catch((err: unknown) => { if (!abort?.signal.aborted) throw err; })
        .finally(() => clearTimeout(deadline));
    });
    // A tick reads the settled runs SLIM — their progress lines and result
    // text emptied on the box (`?slim=1`, src/lib/coding-agent-slim.ts) —
    // and merges what comes back over the full records this window holds
    // from its mount read; a settled run's text never changes, and sending
    // it every 5 s was most of a 337 KB tick. The other callers read whole,
    // which is also what fills a run that settled between two ticks.
    const runs = read("runs", () => fetch(`/setup-api/coding-agent/runs?limit=30&artifacts=1${tick ? "&slim=1" : ""}`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) return;
      const data = await r.json() as { runs?: Run[]; starting?: unknown };
      const next = Array.isArray(data.runs) ? data.runs : [];
      if (tick && runsSettledSinceHeld(runsRef.current, next).length > 0) settleReadDue.current = true;
      setRuns((prev) => (tick ? mergeSlimRuns(prev, next) : next));
      // The starts on their way and the ones refused (src/lib/coding-start-phase.ts):
      // Now's "Starting…" rows, until each start's record is in `runs`.
      const listed = new Set(next.map((run) => run.id));
      const nextStarts = readCodingStarts(data.starting).filter((start) => !listed.has(start.id));
      setStarts((prev) => (samePlainData(prev, nextStarts) ? prev : nextStarts));
    }));
    const githubDue = !tick || monotonicNow() - githubAskedAt.current >= GITHUB_LIVE_POLL_MS;
    const github = !githubDue ? Promise.resolve() : read("github", () => {
      githubAskedAt.current = monotonicNow();
      return fetch("/setup-api/coding-agent/git", { cache: "no-store" }).then(async (g) => {
        if (g.ok) setGithub(await g.json() as GitHubState);
      });
    });
    // Read on the same cadence as the runs: a row's live dot, the icon a run
    // draws in its first seconds and a folder a run has just started in all
    // come from it. The `git log` per project it used to cost every time is
    // answered from the box's memory while the project's HEAD has not moved
    // (`lastCommit` in coding-git.ts).
    const projects = read("projects", () => fetch("/setup-api/coding-agent/projects", { cache: "no-store" }).then(async (p) => {
      if (!p.ok) return;
      const data = await p.json() as { directory?: string | null; projects?: Project[] };
      setProjects(Array.isArray(data.projects) ? data.projects : []);
      setProjectsDir(typeof data.directory === "string" ? data.directory : null);
    }));
    // The teams, on the runs' own beat: home's Now cards and the Team page
    // are drawn from them, and a chart must move with the runs it shows. One
    // list read; the Team page asks by id only for a board this list lacks.
    // Slim on a tick like the runs: a settled board's log and its tasks'
    // text were two thirds of a 694 KB read, for teams done days before.
    const teamsRead = read("teams", () => fetch(`/setup-api/coding-agent/team${tick ? "?slim=1" : ""}`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) return;
      const data = await r.json().catch(() => null) as { teams?: TeamView[] } | null;
      const next = data?.teams;
      if (!Array.isArray(next)) return;
      if (tick && teamsSettledSinceHeld(teamsRef.current, next).length > 0) settleReadDue.current = true;
      setTeams((prev) => (tick ? mergeSlimTeams(prev, next) : next));
    }));
    // What waits on the owner: the header's count and the inbox face. On the
    // runs' beat while one works (a review loop ends in an entry); an idle
    // window hears of a new one off the ring (onCodingDecisionChanged below).
    const decisionsRead = read("decisions", readDecisions);
    try {
      // The status read is the one whose failure is the page's failure; the
      // others fail quietly, as they always did.
      const [statusOutcome] = await Promise.allSettled([status, runs, github, projects, teamsRead, decisionsRead]);
      if (statusOutcome.status === "rejected") throw statusOutcome.reason;
    } catch {
      setError(tRef.current("codingAgent.loadFailed"));
    } finally {
      setLoading(false);
    }
    // A tick that saw a run or a team settle reads everything whole at once
    // (not a tick, so nothing slim): the record's final text, the folder's
    // new commit, the follow-up run. The poll's own settle read (below) only
    // comes when the LAST live thing settles. Asked through state rather
    // than a call: this function cannot name itself inside its own body.
    if (tick && settleReadDue.current) {
      settleReadDue.current = false;
      setSettleReadAsked((n) => n + 1);
    }
  }, [readDecisions]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { if (settleReadAsked > 0) void load(); }, [settleReadAsked, load]);

  /**
   * The Open button of a project row and page: the desktop window when the
   * app is registered there; otherwise — a clawbox.json naming a port — the
   * box is asked to put it on the desktop first, and the row's next read
   * shows Open.
   */
  const openOrAddProject = async (project: Pick<Project, "folder" | "directory" | "onDesktop" | "app">) => {
    if (project.onDesktop) {
      // On `/app/coding` there is no desktop listening for OPEN_APP_EVENT, so
      // the dispatch was inert and the button did nothing whatsoever — no
      // window, no navigation, no word about it. The app's own page is where
      // it lives there (the pattern LocalAiPanel already uses for Memory
      // Shard).
      if (standalone) window.location.assign(standaloneAppHref(installedAppId(project.folder)));
      else dispatchOpenApp(installedAppId(project.folder));
      return;
    }
    if (!project.app?.port) return;
    const failed = await addProjectToDesktop(project.directory);
    window.dispatchEvent(new CustomEvent("clawbox:toast", { detail: failed ? { message: failed, type: "error" } : { message: t("codingAgent.addedToDesktop", { name: project.app.name }), type: "success" } }));
    if (!failed) void load();
  };

  // The settings live in another window now. Re-read the box when Settings
  // says it saved something — the chip, the checklist and a run's Backup
  // button all follow the switch and the GitHub account — and when this tab
  // comes back into view, which is how a phone returns from /app/settings.
  // And when a run or a team begins anywhere — the chat, the MCP, another
  // device: the desktop hears it off the notice ring the run and team routes
  // write the moment a start arrives. An open window with nothing live has
  // no poll of its own, and used to show a run the chat had started only
  // when it was next shown or reopened.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    const off = onCodingAgentChanged(() => { void load(); });
    const offRun = onCodingRunStarted(() => { void load({ tick: true }); });
    const offTeam = onCodingTeamChanged(() => { void load({ tick: true }); });
    const offDecision = onCodingDecisionChanged(() => { void readDecisions().catch(() => {}); });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      off();
      offRun();
      offTeam();
      offDecision();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load, readDecisions]);

  /** Just the GitHub half of `load()`, for the moment a backup is refused:
   *  a 503 usually means the probe would answer differently now, and
   *  re-running the whole load would overwrite the run list for no reason. */
  const loadGithub = useCallback(async () => {
    githubAskedAt.current = monotonicNow();
    try {
      const g = await fetch("/setup-api/coding-agent/git", { cache: "no-store" });
      if (g.ok) setGithub(await g.json() as GitHubState);
    } catch {
      // A failed re-probe is not new information. Leave the buttons alone.
    }
  }, []);

  // A running run changes every few seconds; nothing else here does. One
  // more read after the last live run settles: the runner writes the settled
  // record BEFORE it commits the work and starts the automatic review pass,
  // so the poll that saw the finish saw a folder with no new commit and no
  // follow-up run — and would otherwise have been the last.
  // Live OR waiting on GitHub Actions. The CI wait begins exactly when the run
  // stops being live, so a gate on isLive alone would stop polling at the
  // moment the checks chip starts changing — it would freeze at whatever the
  // last poll happened to see, clock included.
  // A team at work counts too: between one of its runs settling and the next
  // starting it has no live run, and its chart must not freeze in the gap.
  // A start on its way counts as well: its record lands within seconds.
  const anyStarting = starts.some((x) => x.failedAt === null)
    || runs.some((r) => runRecordStartStep(r) !== null)
    || teams.some((x) => { const step = teamStartStep(x); return step === "planner_starting" || step === "worker_starting"; });
  // A run in its finish steps too: its record turns `completed` within minutes.
  const anyRunning = anyStarting || runs.some((r) => isLive(r.status) || r.status === "finishing" || isPrPending(r.pr)) || teams.some((x) => isTeamActive(x.status));
  // Only a LIVE run moves a progress bar or occupies the harness; a PR waiting
  // on Actions does neither, so the clock and the harness gate read this one —
  // a CI wait can last many minutes, and a re-render a second for nothing is
  // the kind of idle CPU work this box cannot spare.
  const anyLive = runs.some((r) => isLive(r.status));
  const sawRunning = useRef(false);
  useEffect(() => {
    if (anyRunning) {
      sawRunning.current = true;
      const id = setInterval(() => {
        // A page nobody can see reads nothing on the clock: coming back into
        // view is a full read of its own (the visibility effect above).
        if (document.visibilityState === "hidden") return;
        void load({ tick: true });
      }, anyStarting ? START_POLL_MS : POLL_MS);
      return () => clearInterval(id);
    }
    if (!sawRunning.current) return;
    sawRunning.current = false;
    const id = setTimeout(() => { void load(); }, POLL_MS);
    return () => clearTimeout(id);
  }, [anyRunning, anyStarting, load]);
  // A trial ClawBox whose ClawBox AI is still coming with its claim
  // (TASK-3379): the token lands within a minute and nothing else re-reads
  // an idle window, so the "setting up" line would stay for as long as the
  // window is open. Read on the live poll's beat until the flag is gone; a
  // hidden page waits for its visible edge. No flag (every physical box), no timer.
  const clawaiPending = status?.readiness?.clawaiPending === true;
  // The same beat while the box installs a missing `claude` again by itself
  // (TASK-3412): about a minute, and the line goes once it is back.
  const claudeInstalling = status?.readiness?.claudeRepair?.state === "installing";
  useEffect(() => {
    if (!clawaiPending && !claudeInstalling) return;
    const id = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void load({ tick: true });
    }, POLL_MS);
    return () => clearInterval(id);
  }, [clawaiPending, claudeInstalling, load]);
  // After a failed attempt the box tries again on the first status read past
  // `retryAt`, and nothing else reads an idle window: one read then, a beat
  // late, on the box's clock (`retryAt` is the box's time). Each answer
  // re-arms it, so what is left of a skew is waited out a beat at a time; a
  // hidden page reads nothing and waits for its visible edge. A read that
  // fails changes nothing and so re-arms nothing, that edge's read included:
  // the beat goes on, hidden or not, until an answer replaces `claudeRepair`
  // and this effect's cleanup clears that timer.
  const claudeRepair = status?.readiness?.claudeRepair;
  useEffect(() => {
    if (claudeRepair?.state !== "failed") return;
    let id: ReturnType<typeof setTimeout>;
    const read = () => {
      id = setTimeout(read, POLL_MS);
      if (document.visibilityState === "hidden") return;
      void load({ tick: true });
    };
    id = setTimeout(read, Math.max(claudeRepair.retryAt - boxNowMs(), 0) + POLL_MS);
    return () => clearTimeout(id);
  }, [claudeRepair, load]);
  // The clock the progress estimate reads. Held in state, ticking once a
  // second while a run is live (as the activity pill does), so the bar
  // moves between polls and render stays pure — a Date.now() in render
  // would freeze the bar for five seconds at a time.
  //
  // It keeps ticking while NOTHING is live too, once a minute, because it is
  // also what re-renders the "N minutes ago" labels (a project's last commit,
  // a run's "started"/"updated"): `timeAgo` reads the time when the page is
  // drawn, so a page nothing redraws says "just now" an hour later. The
  // desktop's own renders — its clock every minute, the pairing poll — used
  // to redraw this window as a side effect; its windows are memoised now, so
  // this app has to keep its own time. A minute is the labels' own grain.
  //
  // Stopped while the page is hidden (a phone with the desktop in a
  // background tab draws nothing), and set at once on the way back so the
  // first frame the owner sees is current rather than up to a minute old.
  // The same on the box's own screen, which can be hidden too — the kiosk's
  // desktop tab while the owner is on another of its tabs, a minimised monitor
  // session window: a clock nobody can see needs no ticks, and the visible
  // edge sets it at once. The live poll's reads above wait there likewise,
  // and for the same reason need no exemption: the visible edge re-reads all
  // four, and nothing they bring acts on the screen while it is away.
  //
  // The box's clock (src/lib/box-clock.ts), as every time it is held against
  // is: off the browser's, a laptop a minute behind the box started each run
  // a minute late and called a commit just made "in the future".
  const [now, setNow] = useState(() => boxNowMs());
  useEffect(() => {
    // A start on its way ticks by the second too: Now's "Starting…" row shows its clock.
    const every = anyLive || anyStarting ? NOW_LIVE_TICK_MS : NOW_IDLE_TICK_MS;
    let id: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (id === null) id = setInterval(() => setNow(boxNowMs()), every);
    };
    const stop = () => {
      if (id !== null) clearInterval(id);
      id = null;
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") {
        stop();
        return;
      }
      setNow(boxNowMs());
      start();
    };
    if (document.visibilityState !== "hidden") start();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [anyLive, anyStarting]);

  const readError = async (res: Response, fallback: string) => {
    try {
      const data = await res.json() as { error?: string };
      return typeof data.error === "string" && data.error ? data.error : fallback;
    } catch {
      return fallback;
    }
  };

  /**
   * Open the run in the Terminal app.
   *
   * A run that is still working gets a live, readable tail of its transcript —
   * the file grows while it works. A finished one gets `claude-ds --resume`,
   * which drops the owner into that exact session to carry on by hand.
   *
   * Nothing at all for a run that can do neither: the button is not offered
   * unless there is a session to resume or a live transcript to tail (a run
   * paused or failed before Claude Code announced a session has nothing to
   * resume, and the runner refuses to resume it too), so a bare `cd` into
   * the folder is not a thing this can open any more.
   */
  const openInTerminal = (run: Run) => {
    // The one builder of that command (src/lib/coding-run-preview.ts), so the
    // quoting is the same here and on the run page's embedded terminal.
    const command = livePreviewCommand({
      transcriptPath: run.transcriptPath ?? null,
      sessionId: run.sessionId ?? null,
      // A run whose own copy of the project has been removed has no folder to
      // `cd` into, and `claude-ds --resume` finds nothing for a session keyed
      // to it. Answered as "no folder", which makes the builder fall back to
      // replaying the transcript — what happened, in a folder that exists.
      // Resume is the control that brings the copy back.
      directory: run.worktree?.removed ? null : run.directory,
      live: run.status === "running",
      provider: run.provider ?? null,
    });
    if (!command) return;
    window.dispatchEvent(new CustomEvent("clawbox:open-terminal", { detail: { command } }));
  };

  /**
   * "Is the harness healthy?" is a question for the chat since 2026-10-30:
   * the button hands the assistant the one message that makes the scratch
   * folder and starts the canned smoke run (`buildHarnessTestPrompt`), and
   * the run then appears as a card in the chat like every other. Until then
   * the app posted to `browse` and `run` itself and opened a terminal on the
   * transcript — the one place besides the wizard that started a run from
   * the app, which the redesign ruled out (the chat composes, the app shows).
   */
  const testHarnessInChat = () => dispatchChatMessage(buildHarnessTestPrompt());

  /**
   * Forget a recorded harness fault and re-read the box.
   *
   * The fault is what makes the device refuse runs after the harness proved
   * it could not get a model to answer — see coding-harness-fault.ts. It
   * expires on its own and a completed run drops it, but neither helps the
   * owner who has JUST fixed what the message named (signed in again, changed
   * plan): without this they would be told to wait out a clock for a problem
   * that is already gone. A refusal that cannot be retried is a dead end, and
   * the route has accepted this since it existed — nothing on screen asked.
   */
  const retryHarness = async () => {
    setBusy("harness-fault");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearHarnessFault: true }),
      });
      if (!res.ok) throw new Error(t("codingAgent.harnessRetryFailed"));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.harnessRetryFailed"));
    } finally {
      setBusy(null);
    }
  };

  /**
   * The owner's Retry after the box failed to install a missing `claude`
   * again (TASK-3412): a new attempt now rather than after the backoff.
   */
  const retryClaudeInstall = async () => {
    setBusy("claude-install");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/claude-install", { method: "POST" });
      if (!res.ok) throw new Error(t("codingAgent.claudeInstallRetryFailed"));
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.claudeInstallRetryFailed"));
    } finally {
      setBusy(null);
    }
  };

  /**
   * A run handed to this window from outside — the desktop's finish card, the
   * chat's run card — opens on its own page. Two handoffs, like Settings'
   * section: the window property survives a cold open (this effect mounts
   * after the card fired), the event reaches a window already up.
   */
  useEffect(() => {
    const pending = takePendingCodingRun();
    // A handoff parked on `window` before this window existed; the effect is
    // the one place it can be read, and reading it is one render.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (pending) { setOpenRunId(pending); setOpenTeamId(null); setPage("home"); }
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ runId?: unknown }>).detail;
      const id = detail?.runId;
      if (typeof id === "string" && id) {
        // The dispatcher also parks the id on `window` for a cold open; this
        // window is up, so take it back rather than leave it for a later mount.
        takePendingCodingRun();
        // A team still waiting for the lists would replace the run once they are in.
        setPendingTeamId(null);
        setOpenRunId(id);
        setOpenTeamId(null);
        setPage("home");
      }
    };
    window.addEventListener(OPEN_CODING_RUN_EVENT, handler);
    return () => window.removeEventListener(OPEN_CODING_RUN_EVENT, handler);
  }, []);

  /**
   * The TEAM hand-off — the chat's team card, the desktop's team finish card,
   * `ui_open_app coding` with a team — on the run's two paths: the `window`
   * slot for a cold open, the event for a window already up. Kept as a
   * pending id until the first read is in, then opened on the team's own
   * page (CodingTeamPage), its project behind it when the list names one;
   * a team the list no longer carries is read by id on the page itself.
   */
  const [pendingTeamId, setPendingTeamId] = useState<string | null>(null);
  // The window's `meta` (see the props): read once, here, and never again.
  const metaRef = useRef(meta);
  useEffect(() => {
    const first = metaRef.current;
    const pending = takePendingCodingTeam() ?? (first?.teamId || null);
    if (pending) setPendingTeamId(pending);
    if (first?.runId && !takePendingCodingRun()) { setOpenRunId(first.runId); setPage("home"); }
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ teamId?: unknown }>).detail;
      const id = detail?.teamId;
      if (typeof id === "string" && id) {
        takePendingCodingTeam();
        setPendingTeamId(id);
      }
    };
    window.addEventListener(OPEN_CODING_TEAM_EVENT, handler);
    return () => window.removeEventListener(OPEN_CODING_TEAM_EVENT, handler);
  }, []);
  useEffect(() => {
    if (!pendingTeamId || loading) return;
    const team = teams.find((x) => x.id === pendingTeamId) ?? null;
    const project = team ? projects.find((pr) => teamBelongsTo(team, pr)) ?? null : null;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the hand-off lands once the lists are in
    setPendingTeamId(null);
    setOpenTeamId(pendingTeamId);
    setOpenRunId(null);
    setOpenProjectDir(project?.directory ?? null);
    setPage("home");
  }, [pendingTeamId, loading, teams, projects]);
  /** `ui_open_app coding` with a project: its page, once the list names it — a code project by id, a folder by its name or path. */
  const [pendingProjectId, setPendingProjectId] = useState<string | null>(() => meta?.projectId || null);
  useEffect(() => {
    if (!pendingProjectId || loading) return;
    const project = projects.find((pr) => (pr.kind === "codeProject" && pr.folder === pendingProjectId) || pr.directory === pendingProjectId || pr.directory.split("/").pop() === pendingProjectId);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- as above
    setPendingProjectId(null);
    if (!project) return;
    setOpenRunId(null);
    // A team left open would be drawn over the project asked for.
    setOpenTeamId(null);
    setPage("home");
    setOpenProjectDir(project.directory);
  }, [pendingProjectId, loading, projects]);

  /**
   * The DECISION hand-off — the desktop's decision card's Open — on the run's
   * two paths: the `window` slot for a cold open, the event for a window
   * already up. It lands on the inbox face with the entry marked.
   */
  useEffect(() => {
    const pending = takePendingCodingDecision();
    // A team or a project still waiting to open (its list not read yet) would
    // take the window off the inbox once it opens: the decision is the latest ask.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- a handoff parked before this window existed
    if (pending) { setPendingTeamId(null); setPendingProjectId(null); setFocusDecisionId(pending); setPage("decisions"); }
    const handler = (e: Event) => {
      const id = (e as CustomEvent<{ decisionId?: unknown }>).detail?.decisionId;
      if (typeof id === "string" && id) {
        takePendingCodingDecision();
        setPendingTeamId(null);
        setPendingProjectId(null);
        setFocusDecisionId(id);
        setPage("decisions");
      }
    };
    window.addEventListener(OPEN_CODING_DECISION_EVENT, handler);
    return () => window.removeEventListener(OPEN_CODING_DECISION_EVENT, handler);
  }, []);

  /** Push a run's folder to GitHub, private, creating the repo if needed. */
  /** The project page's Create PR: the branch the project is on, against the remote's default. */
  const createPr = async (target: { projectId: string | null; directory: string }, key: string) => {
    setBusy(`pr-${key}`);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...(target.projectId ? { projectId: target.projectId } : { directory: target.directory }), action: "pr" }),
      });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.prFailed")));
      const out = await res.json() as { number: number; url: string; existing?: boolean };
      setProjectPrs((m) => ({ ...m, [target.directory]: { number: out.number, url: out.url } }));
      window.dispatchEvent(new CustomEvent("clawbox:toast", {
        detail: { message: t(out.existing ? "codingAgent.prExists" : "codingAgent.prOpened", { n: out.number }) },
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.prFailed"));
    } finally {
      setBusy(null);
    }
  };

  const backup = async (target: { projectId: string | null; directory: string }, key: string) => {
    setBusy(`backup-${key}`);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/git", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(target.projectId ? { projectId: target.projectId } : { directory: target.directory }),
      });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.backupFailed")));
      const out = await res.json() as { repo?: string; created?: boolean };
      setError(null);
      window.dispatchEvent(new CustomEvent("clawbox:toast", {
        detail: { message: t("codingAgent.backupDone", { repo: out.repo ?? "GitHub" }) },
      }));
      // The project page's git block has a remote now; a push changes no
      // commit, so nothing else would make it look again.
      setGitVersion((v) => v + 1);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.backupFailed"));
      // A refused backup is the other moment the card's GitHub row can be
      // stale — a 503 usually means the probe would answer differently now.
      void loadGithub();
    } finally {
      setBusy(null);
    }
  };

  const clearRuns = async () => {
    setBusy("clear");
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/runs", { method: "DELETE" });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.clearFailed")));
      setOpenRunId(null);
      // Said aloud, not just re-read here: the Run history card on this very
      // page counts the runs this Clear just deleted, and it re-reads on this
      // event — without it the card kept the old figures.
      notifyCodingAgentChanged();
      // The older runs went with the Clear; a "Show older" asks again.
      setOlderRuns([]);
      setOlderPage(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.clearFailed"));
    } finally {
      setBusy(null);
    }
  };

  /**
   * One of the run lifecycle routes, then reload the list. A POST carries
   * the run id in its body — pause, resume, start and stop all take that
   * shape; the draft's DELETE names the run in the query instead, as the
   * route reads it.
   */
  const runAction = async (
    id: string,
    action: "pause" | "resume" | "start" | "stop" | "draft" | "kill" | "worktree",
    failText: string,
    opts: { method?: "POST" | "DELETE" } = {},
  ) => {
    setBusy(id);
    setError(null);
    try {
      const res = opts.method === "DELETE"
        ? await fetch(`/setup-api/coding-agent/${action}?runId=${encodeURIComponent(id)}`, { method: "DELETE" })
        : await fetch(`/setup-api/coding-agent/${action}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId: id }),
        });
      if (!res.ok) throw new Error(await readError(res, failText));
      // A run is on its way; the chat's run card only probes when told.
      if (action === "start" || action === "resume") notifyCodingRunStarted();
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : failText);
    } finally {
      setBusy(null);
    }
  };

  const copyFolder = async (folder: string) => {
    if (!(await copyToClipboard(folder))) return;
    setCopiedFolder(folder);
    setTimeout(() => setCopiedFolder((f) => (f === folder ? null : f)), 2_000);
  };

  /**
   * Hand "Create app" to the mascot chat.
   *
   * The same form used to live here as well, so two windows asked for a new
   * app and only one of them could show what the assistant said back — the
   * card composes ONE message and hands it to the conversation, and the reply
   * lands there. This opens the chat with the card in it instead.
   */
  const openNew = () => openNewAppCard();

  // Home lists PROJECTS_PAGE projects until "Show all"; a fresh mount is
  // collapsed again, which is what "collapsed on every open" means.
  const [projectsAll, setProjectsAll] = useState(false);

  const openProject = useMemo(
    () => (openProjectDir ? projects.find((pr) => pr.directory === openProjectDir) ?? null : null),
    [projects, openProjectDir],
  );
  const git = useProjectGit(openProject, gitVersion);
  /**
   * The open project's run notes (`<project>/.clawbox/run-notes.md`), read
   * once per visit to the page and drawn read-only; "" when there are none,
   * so no fold is drawn. Keyed on the project's scope, not the object: the
   * poll replaces the projects list every tick.
   */
  const [notesFor, setNotesFor] = useState<{ directory: string; notes: string } | null>(null);
  const openProjectDirectory = openProject?.directory ?? null;
  const openProjectNotesQuery = openProject ? (openProject.kind === "codeProject" ? `projectId=${encodeURIComponent(openProject.folder)}` : `directory=${encodeURIComponent(openProject.directory)}`) : null;
  useEffect(() => {
    if (!openProjectDirectory || !openProjectNotesQuery) return;
    let alive = true;
    void (async () => {
      try {
        const res = await fetch(`/setup-api/coding-agent/run-notes?${openProjectNotesQuery}`, { cache: "no-store" });
        const data = await res.json().catch(() => null) as { notes?: string } | null;
        if (!alive || !res.ok) return;
        setNotesFor({ directory: openProjectDirectory, notes: typeof data?.notes === "string" ? data.notes : "" });
      } catch {
        /* no fold: the notes are a convenience, and the page stands without them */
      }
    })();
    return () => { alive = false; };
  }, [openProjectDirectory, openProjectNotesQuery]);
  /** The run whose page is open, once the list has it. A run that was cleared
   *  meanwhile simply has no page — the window falls back to where it was. */
  const openRun = useMemo(
    () => (openRunId ? runs.find((r) => r.id === openRunId) ?? olderRuns.find((r) => r.id === openRunId) ?? null : null),
    [runs, olderRuns, openRunId],
  );
  /** The open team's board as the list holds it — null for one the list lacks, which the page reads by id. */
  const openTeamRecord = useMemo(
    () => (openTeamId ? teams.find((x) => x.id === openTeamId) ?? null : null),
    [teams, openTeamId],
  );
  // A run page asked for (a chat card, the desktop) for a run the recent list
  // does not hold: an OLDER run "keep everything" kept. Asked of the box once
  // per id — the runs route finds an older run by id — rather than falling
  // back to the home page as if it had been cleared.
  const lookedUp = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (loading || !openRunId || runs.some((r) => r.id === openRunId) || olderRuns.some((r) => r.id === openRunId)) return;
    if (lookedUp.current.has(openRunId)) return;
    lookedUp.current.add(openRunId);
    const id = openRunId;
    void (async () => {
      try {
        const res = await fetch(`/setup-api/coding-agent/runs?id=${encodeURIComponent(id)}&artifacts=1`, { cache: "no-store" });
        if (res.ok) {
          const { run } = await res.json() as { run?: Run };
          // Held and live runs are the recent list's; the next poll has them.
          if (run && isSettled(run.status)) setOlderRuns((prev) => [run, ...prev.filter((r) => r.id !== run.id)].slice(0, MAX_OLDER_RUNS_HELD));
        }
      } catch {
        // Nothing to add: the page falls back to where it was, as it always did.
      }
    })();
  }, [loading, openRunId, runs, olderRuns]);
  /** The open project's own runs. Home lists no runs of its own any more:
   *  every run works in a folder inside the project folder, and the projects
   *  route lists that folder, so a run always has a project page to live on
   *  (the sidebar's recent runs reach every run). */
  // Live view: only for the run whose page is open, and only while it runs.

  const visibleRuns = useMemo(() => {
    if (!openProject) return [];
    const live = runs.filter((r) => runBelongsTo(r, openProject));
    // The project's older runs this window holds come after the polled list,
    // newest first: the live list is always newer than what left it.
    const seen = new Set(live.map((r) => r.id));
    const older = olderRuns.filter((r) => !seen.has(r.id) && runBelongsTo(r, openProject)).sort((a, b) => b.startedAt - a.startedAt);
    return [...live, ...older];
  }, [runs, olderRuns, openProject]);
  /** "Show older" on a project's Runs tab: the next page of the older runs "keep everything" kept for this folder. */
  const showOlder = async () => {
    if (!openProject) return;
    const project = openProject.directory;
    const loaded = olderPage?.project === project ? olderPage.loaded : 0;
    setOlderBusy(true);
    setError(null);
    try {
      // With the evidence listing: a row opens the ordinary run page, which draws it.
      const res = await fetch(`/setup-api/coding-agent/runs?history=1&project=${encodeURIComponent(project)}&offset=${loaded}&limit=${OLDER_PAGE}&artifacts=1`, { cache: "no-store" });
      if (!res.ok) throw new Error(await readError(res, t("codingAgent.history.loadFailed")));
      const { runs: fetched, total } = await res.json() as { runs: Run[]; total: number };
      setOlderRuns((prev) => [...fetched, ...prev.filter((r) => !fetched.some((f) => f.id === r.id))].slice(0, MAX_OLDER_RUNS_HELD));
      setOlderPage({ project, total, loaded: loaded + fetched.length });
      // Drawn at once, not behind another More.
      setRunsShown((n) => n + fetched.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.history.loadFailed"));
    } finally {
      setOlderBusy(false);
    }
  };
  /**
   * Home's project rows: a project with a run or a team at work first, then
   * the box's own order (newest commit, then name). A stable sort, so two
   * projects with nothing at work keep the order the route gave them.
   */
  const orderedProjects = useMemo(() => {
    const atWork = (pr: Project) =>
      pr.latestRun?.status === "running"
      || runs.some((r) => runBelongsTo(r, pr) && isLive(r.status))
      || teams.some((x) => isTeamActive(x.status) && teamBelongsTo(x, pr));
    return [...projects].sort((a, b) => Number(atWork(b)) - Number(atWork(a)));
  }, [projects, runs, teams]);
  /**
   * Which face the window shows. Three, exclusive: the settings page sits
   * over whichever project was open, and the project face carries its
   * project so the markup below never re-finds it.
   */
  const view = page === "settings"
    ? { face: "settings" as const }
    // The decision inbox sits over whichever page was open, as Settings does.
    : page === "decisions"
    ? { face: "decisions" as const }
    // Before anything else on this window: a box whose owner has not been
    // through setup has no folder for a run to work in and no consent for one
    // to start, so the home page would be a list of things that cannot happen.
    // Settings still wins over it — that is the way back out.
    : status && !status.setupComplete
      ? { face: "wizard" as const }
      : openRun
        ? { face: "run" as const, run: openRun }
        : openTeamId
          ? { face: "team" as const, teamId: openTeamId, team: openTeamRecord }
          : openProject
            ? { face: "project" as const, project: openProject }
            : { face: "home" as const };

  // Back = up one level. ONE ladder for the header's arrow, the phone
  // window's chevron and the Android gesture: settings → home, team → its
  // project, run → its project (or home for a run that belongs to none — a
  // team worker in a worktree; leaving `openProjectDir` alone landed it on
  // whichever project the owner had opened BEFORE) — or, for a member run
  // opened from its team's page, back to the team — project → home. See
  // lib/mobile-back. The gesture claims it in the phone layout only, like
  // Files: on a desktop Back belongs to the top window.
  const phoneLayout = usePhoneLayout();
  const runBackProjectDir = openRun ? (projects.find((pr) => runBelongsTo(openRun, pr))?.directory ?? null) : null;
  const runBackToTeam = openRun !== null && openTeamId !== null && openRun.team?.id === openTeamId;
  const teamBackProjectDir = openTeamRecord ? (projects.find((pr) => teamBelongsTo(openTeamRecord, pr))?.directory ?? null) : openProjectDir;
  const hasUp = view.face === "settings" || view.face === "decisions" || view.face === "run" || view.face === "team" || view.face === "project";
  const goUp = () => {
    if (view.face === "settings") { disarmClear(); setPage("home"); }
    else if (view.face === "decisions") setPage("home");
    else if (view.face === "run") {
      setOpenRunId(null);
      if (!runBackToTeam) { setOpenTeamId(null); setOpenProjectDir(runBackProjectDir); }
    }
    else if (view.face === "team") { setOpenTeamId(null); setOpenProjectDir(teamBackProjectDir); }
    else if (view.face === "project") setOpenProjectDir(null);
  };
  useMobileBack(phoneLayout && page === "settings", () => { disarmClear(); setPage("home"); });
  useMobileBack(phoneLayout && page === "decisions", () => setPage("home"));
  useMobileBack(phoneLayout && page === "home" && (openRun !== null || openTeamId !== null || openProject !== null), () => { setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(null); });
  useMobileBack(phoneLayout && page === "home" && openRun === null && openTeamId !== null && teamBackProjectDir !== null, () => { setOpenTeamId(null); setOpenProjectDir(teamBackProjectDir); });
  useMobileBack(phoneLayout && page === "home" && openRun !== null && runBackProjectDir !== null, () => { setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(runBackProjectDir); });
  useMobileBack(phoneLayout && page === "home" && runBackToTeam, () => setOpenRunId(null));
  // Registered last so it sits on top: with the delete dialog open, Back
  // closes the dialog rather than leaving the project underneath it.
  useMobileBack(phoneLayout && deleteTarget !== null, () => setDeleteTarget(null));

  // A window, not a card: keep the app's own background on screen while the
  // first fetch lands, rather than flashing whatever is behind it.
  if (loading) return <div className={`h-full ${APP_GROUND}`} data-testid="coding-agent-panel" />;

  const readiness = status?.readiness;
  // The "setting up ClawBox AI" card only where ClawBox AI's token is all that
  // stands in the DEFAULT provider's way: an Anthropic default with no key of
  // its own keeps its ordinary line, as the token will not connect Anthropic.
  const clawaiOwn = readiness?.providers?.find((p) => p.id === "clawbox-ai")?.problems;
  const clawaiSettingUp = readiness?.clawaiPending === true
    && (!clawaiOwn || readiness.problems.every((m) => clawaiOwn.includes(m)));
  // Only what is missing is ever listed, so a check carries only the words
  // for that.
  // A missing `claude` the box failed to install again by itself says why,
  // in place of a bare "missing" (TASK-3412).
  const claudeRepairFailed = readiness?.claudeRepair?.state === "failed" ? readiness.claudeRepair : null;
  const checks: { label: string; ok: boolean; badText: string }[] = readiness
    ? [
      {
        label: t("codingAgent.claudeCode"),
        ok: readiness.claudeInstalled,
        badText: claudeRepairFailed
          ? t("codingAgent.claudeInstallFailed", { reason: t(CLAUDE_REPAIR_REASON_KEY[claudeRepairFailed.reason] ?? CLAUDE_REPAIR_REASON_KEY.installer) })
          : t("codingAgent.missing"),
      },
      { label: t("codingAgent.wrapper"), ok: readiness.wrapperInstalled, badText: t("codingAgent.missing") },
      { label: t("codingAgent.clawai"), ok: readiness.clawaiConnected, badText: t("codingAgent.notConnected") },
      // A row of its own rather than a line in `problems` alone, because this
      // is the one entry the owner can be looking at while everything above
      // it is ticked: Claude Code is installed, the wrapper is there, the
      // token is saved — and runs still die on arrival. `!== false` so a
      // server that predates the field never draws a failure it never sent.
      { label: t("codingAgent.harness"), ok: readiness.harnessHealthy !== false, badText: t("codingAgent.harnessNotReady") },
    ]
    : [];

  // The key is built from the status EXCEPT where the wire format's snake_case
  // would produce one the catalogue cannot hold (translations.test.ts forbids an
  // underscore in a key), which is the same exception `reviewState.needsOwner`
  // makes. A table of one, rather than a camelCase-ifying helper nothing else
  // needs.
  const STATUS_LABEL_KEY: Partial<Record<Run["status"], string>> = { gave_up: "codingAgent.statusGaveUp" };
  const statusLabel = (s: Run["status"]) =>
    t(STATUS_LABEL_KEY[s] ?? `codingAgent.status${s.charAt(0).toUpperCase()}${s.slice(1)}`);

  /** "Team worker · t3" — a run's place on the board it was spawned by. */
  const teamRole = (team: NonNullable<Run["team"]>) => team.role === "planner"
    ? t("codingAgent.team.rolePlanner")
    : team.role === "reviewer"
      ? t("codingAgent.team.roleReviewer", { task: team.taskId ?? "" })
      : team.role === "lead"
        ? t("codingAgent.team.roleLead", { task: team.taskId ?? "" })
        : t("codingAgent.team.roleWorker", { task: team.taskId ?? "" });

  /** Open a run's page — from its row, a review chip, or the desktop. Not from a team's page: that keeps the team for Back. */
  const showRun = (id: string) => {
    setOpenRunId(id);
    setOpenTeamId(null);
    setPage("home");
  };
  /** The project a team works in: a code project by its id, a folder by its path. */
  const projectOfTeam = (team: TeamView) => projects.find((pr) => teamBelongsTo(team, pr)) ?? null;
  /** Open a team's own page (CodingTeamPage) — from home's Now card, an Activity row, a member run's chip — its project behind it for Back. */
  const openTeam = (team: TeamView) => {
    setOpenTeamId(team.id);
    setOpenRunId(null);
    setOpenProjectDir(projectOfTeam(team)?.directory ?? null);
    setPage("home");
  };
  /** The same by id — a team the list no longer carries is read by id on the page, and Back leads to the project already open. */
  const openTeamById = (id: string) => {
    const team = teams.find((x) => x.id === id);
    if (team) { openTeam(team); return; }
    setOpenTeamId(id);
    setOpenRunId(null);
    setPage("home");
  };

  /** A chip naming another run: a button when that run is on the box, plain
   *  text when it was cleared. */
  const runChip = (id: string, label: string, testId: string) => {
    const className = "text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-violet-300 border-violet-400/40";
    return runs.some((r) => r.id === id)
      ? <button type="button" onClick={() => showRun(id)} data-testid={testId} className={`${className} hover:bg-violet-400/10`}>{label}</button>
      : <span data-testid={testId} className={className}>{label}</span>;
  };

  /**
   * The title of a run the box started as another run's FOLLOW-UP — its
   * automatic review pass, or the checker of its acceptance checks — whose
   * task text is the box's own brief rather than anything the owner wrote.
   * Null for every other run, which is titled by its task.
   */
  const followUpTitle = (run: Pick<Run, "reviewOf" | "acceptanceOf">): string | null =>
    run.reviewOf
      ? t("codingAgent.reviewPassTitle", { id: run.reviewOf })
      : run.acceptanceOf
        ? t("codingAgent.acceptanceCheckTitle", { id: run.acceptanceOf })
        : null;

  /** Which run reviewed which: one pass over the list, read per row. */
  const reviewerOf = new Map<string, Run>();
  for (const r of runs) if (r.reviewOf) reviewerOf.set(r.reviewOf, r);
  /** A run's relations as chips: the run it reviewed, the loop it belongs to,
   *  the run that reviewed it. The same three on a row and on the run's page. */
  const relationChips = (run: Run) => {
    const reviewedBy = reviewerOf.get(run.id);
    return (
      <>
        {run.reviewOf && runChip(run.reviewOf, t("codingAgent.reviewOf", { id: run.reviewOf }), "coding-agent-review-of")}
        {run.acceptanceOf && runChip(run.acceptanceOf, t("codingAgent.acceptanceCheckOf", { id: run.acceptanceOf }), "coding-agent-acceptance-of")}
        {run.reviewLoopOf && runChip(run.reviewLoopOf, run.reviewRound
          ? t("codingAgent.reviewLoopRoundOf", { round: run.reviewRound, id: run.reviewLoopOf })
          : t("codingAgent.reviewLoopOf", { id: run.reviewLoopOf }), "coding-agent-review-loop-of")}
        {reviewedBy && runChip(reviewedBy.id, t("codingAgent.reviewedBy", { id: reviewedBy.id }), "coding-agent-reviewed-by")}
      </>
    );
  };

  /** The pull request as one chip: its phase, and while checks run, how many
   *  have answered. A link once GitHub has given us one. */
  const prChip = (run: Run) => {
    const pr = run.pr;
    if (!pr || pr.phase === "failed") return null;
    // A pull request the loop cleared but was not allowed to merge is GREEN,
    // not amber: "needs you" over a suite that passed and a queue of comments
    // that is empty says the opposite of what happened.
    const cleared = run.review?.state === "clean";
    const className = `text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 no-underline inline-flex items-center gap-1 ${
      pr.phase === "merged" || cleared
        ? "text-emerald-400 border-emerald-400/40"
        : pr.phase === "blocked"
          ? "text-amber-400 border-amber-400/40"
          : "text-sky-300 border-sky-400/40"
    }`;
    const pending = pr.phase === "waiting" || pr.phase === "review";
    const body = (
      <>
        {pending && (
          <span aria-hidden="true" className="inline-block w-1.5 h-1.5 rounded-full bg-sky-300 motion-safe:animate-pulse" />
        )}
        {pr.phase === "review" && run.review
          ? t("codingAgent.prReviewRound", { round: run.review.round, max: run.review.maxRounds })
          : pr.phase === "waiting"
            ? t("codingAgent.prWaiting", { done: pr.checks.passed + pr.checks.failed, total: pr.checks.total })
            : pr.phase === "merged"
              ? t("codingAgent.prMerged")
              : cleared
                ? t("codingAgent.prClean")
                : pr.phase === "blocked"
                  ? t("codingAgent.prBlocked")
                  : t("codingAgent.prOpening")}
      </>
    );
    // No URL means nothing to follow, and an `<a>` without `href` is not a
    // link at all: it took no focus, and `pointer-events-none` on top of that
    // meant even its `title` — the only place the reason lived — could never
    // appear. The chip is a plain span there, hoverable, with the reason
    // itself drawn beside it on the run's page (prDetail below).
    return pr.url ? (
      <a
        href={pr.url}
        target="_blank"
        rel="noreferrer"
        onClick={(e) => e.stopPropagation()}
        data-testid={`coding-agent-pr-${run.id}`}
        title={pr.detail ?? undefined}
        className={`${className} hover:bg-white/5`}
      >
        {body}
      </a>
    ) : (
      <span data-testid={`coding-agent-pr-${run.id}`} title={pr.detail ?? undefined} className={className}>
        {body}
      </span>
    );
  };

  /**
   * The review loop as a card on the run's page: which round it is on, what
   * the checks say, how many review comments are still unanswered, and where
   * it ended.
   *
   * Drawn for a settled loop as well as a live one — "3 rounds did not clear
   * it" is the fact the owner has to act on, and it is gone from the chip the
   * moment the phase settles.
   */
  const reviewCard = (run: Run) => {
    const review = run.review;
    if (!review) return null;
    const checks = foldReviewChecks(review.checks);
    const working = review.state === "polling" || review.state === "working";
    // The key is camelCase while the STATE is the API's own snake_case
    // `needs_owner`: the catalogue's key convention forbids an underscore
    // (translations.test.ts pins it), and the wire format is not this card's
    // to rename.
    const stateLabel = t(`codingAgent.reviewState.${review.state === "needs_owner" ? "needsOwner" : review.state}`);
    return (
      <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-review" data-state={review.state}>
        <p className={SECTION_LABEL}>
          {t("codingAgent.reviewTitle")}
          <span className="normal-case tracking-normal font-normal text-[var(--text-secondary)]"> · {stateLabel}</span>
        </p>
        <p className="mt-1.5 text-xs text-[var(--text-secondary)] flex items-center gap-1.5 flex-wrap">
          {working && <span aria-hidden="true" className="inline-block w-1.5 h-1.5 rounded-full bg-sky-300 motion-safe:animate-pulse" />}
          <span data-testid="coding-agent-review-round">{t("codingAgent.reviewRound", { round: review.round, max: review.maxRounds })}</span>
          <span data-testid="coding-agent-review-checks">
            · {checks.total === 0
              ? t("codingAgent.reviewNoChecks")
              : t("codingAgent.reviewChecks", { passed: checks.passed, failed: checks.failed, pending: checks.pending })}
          </span>
          <span data-testid="coding-agent-review-threads">· {t("codingAgent.reviewThreads", { n: review.unresolvedThreads })}</span>
          {review.reviewDecision === "CHANGES_REQUESTED" && (
            <span className="text-amber-300" data-testid="coding-agent-review-changes">· {t("codingAgent.reviewChangesRequested")}</span>
          )}
        </p>
        {review.detail && (
          <p className={`mt-1.5 text-[11px] break-words ${review.state === "merged" || review.state === "clean" ? "text-emerald-300/90" : "text-amber-300/90"}`} data-testid="coding-agent-review-detail">
            {review.detail}
          </p>
        )}
        {review.fixDetail && (
          // HOW the last round's fixes were got done, and why — the run's own
          // session resumed, or a fresh one on the same branch. Drawn under the
          // chip that names the run, because the two are one fact: which run
          // took the round, and what it started with.
          <p className="mt-1.5 text-[11px] break-words text-[var(--text-secondary)]" data-testid="coding-agent-review-fix-detail">
            {review.fixDetail}
          </p>
        )}
        {review.fixRunId && runChip(review.fixRunId, t("codingAgent.reviewFixRun", { id: review.fixRunId }), "coding-agent-review-fix-run")}
      </div>
    );
  };

  /**
   * Where the fix-round cap stopped the run's change (TASK-3448): how many of
   * its rounds it used, why it stopped — worded in the owner's language from
   * what produced the findings — and the three choices. The English sentence
   * on the record is for the assistant; this card says the same facts.
   */
  const fixCapCard = (run: Run) => {
    const stop = run.fixRounds?.stop;
    if (!stop) return null;
    return (
      <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-fix-cap" data-source={stop.source}>
        <p className={SECTION_LABEL}>
          {t("codingAgent.fixCap.title")}
          <span className="normal-case tracking-normal font-normal text-[var(--text-secondary)]"> · {t("codingAgent.reviewState.needsOwner")}</span>
        </p>
        <p className="mt-1.5 text-xs text-[var(--text-secondary)]" data-testid="coding-agent-fix-cap-count">
          {t("codingAgent.fixCap.count", { count: stop.rounds, max: stop.max })}
        </p>
        <p className="mt-1.5 text-[11px] break-words text-amber-300/90" data-testid="coding-agent-fix-cap-reason">
          {t(FIX_CAP_REASON_KEYS[stop.source], { task: stop.taskId ?? "" })}
        </p>
        <p className="mt-1.5 text-[11px] break-words text-[var(--text-secondary)]" data-testid="coding-agent-fix-cap-choices">
          {t("codingAgent.fixCap.choices")}
        </p>
      </div>
    );
  };

  /**
   * What the run had to DELIVER, and whether it got there.
   *
   * Drawn for every run that was held to a bar, settled or live — the bar is a
   * fact about the run from the moment it starts, and on a run that gave up it
   * is the only thing on the page that says what is actually wrong. The Resume
   * button is not here: it is the run's own control (RUN_ACTION), in the row of
   * controls where every other action on a run lives.
   */
  const deliverableCard = (run: Run) => {
    const deliverable = run.deliverable;
    if (!deliverable) return null;
    const check = run.deliverableCheck;
    const what = deliverable.kind === "pr"
      ? t("codingAgent.deliverablePr")
      : deliverable.kind === "paths"
        ? t("codingAgent.deliverablePaths", { files: deliverable.paths.join(", ") })
        : t("codingAgent.deliverableCommand", { command: deliverable.command });
    // Met: one line. A three-line card saying "it is there" on every finished
    // run was one of the cards the owner asked to lose; what it had to leave
    // behind and the verdict still read, inline.
    if (check?.ok) {
      return (
        <p className="mt-3 px-1 text-[11px] text-[var(--text-muted)] break-words flex items-start gap-1.5" data-testid="coding-agent-deliverable" data-state="met">
          <span className="material-symbols-rounded text-emerald-400 shrink-0" style={{ fontSize: 14 }} aria-hidden="true">check_circle</span>
          <span>
            <span data-testid="coding-agent-deliverable-verdict">{t("codingAgent.deliverableMet")}</span>
            {" "}
            <span data-testid="coding-agent-deliverable-what">{what}</span>
          </span>
        </p>
      );
    }
    return (
      <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-deliverable" data-state={check ? (check.ok ? "met" : "missing") : "pending"}>
        <p className={SECTION_LABEL}>{t("codingAgent.deliverableTitle")}</p>
        <p className="mt-1.5 text-xs text-[var(--text-secondary)] break-words" data-testid="coding-agent-deliverable-what">{what}</p>
        <p
          className={`mt-1.5 text-[11px] break-words ${check && !check.ok ? "text-amber-300/90" : "text-[var(--text-secondary)]"}`}
          data-testid="coding-agent-deliverable-verdict"
        >
          {!check
            ? t("codingAgent.deliverablePending")
            : check.ok
              ? t("codingAgent.deliverableMet")
              : t("codingAgent.deliverableMissing", { reason: check.missing ?? "" })}
        </p>
      </div>
    );
  };

  /**
   * The checks that define done for the run and what its checker found
   * (CodingRunAcceptance) — beside the deliverable, in both orders. Nothing
   * for a run without a list record. A save re-reads the list.
   */
  const acceptanceCard = (run: Run) => {
    if (!run.acceptance) return null;
    const checkerId = run.acceptance.checkerRunId;
    // Either list: a run and its checker that came in through Show older are in `olderRuns`.
    const checker = checkerId ? runs.find((r) => r.id === checkerId) ?? olderRuns.find((r) => r.id === checkerId) ?? null : null;
    return (
      <CodingRunAcceptance
        // One editor per run: an unsaved edit of one run's list never reaches another's.
        key={run.id}
        run={run}
        checker={checker}
        runChip={runChip}
        onSaved={() => { void load(); }}
      />
    );
  };

  /** Why a pull request is waiting on the owner, in the record's own words —
   *  on the run's page, where there is room for a sentence. The chip says the
   *  owner is needed; without this nothing on the box said what for. */
  const prDetail = (run: Run) =>
    run.pr && run.pr.phase !== "failed" && !run.pr.url && run.pr.detail ? (
      <p className="mt-1.5 text-[11px] text-amber-300/90 break-words" data-testid={`coding-agent-pr-detail-${run.id}`}>
        {run.pr.detail}
      </p>
    ) : null;

  /** The row's and the page's run controls: the held run's first action and
   *  the way out of it, the terminal, the backup. */
  /** The Live view switch: only while the run runs, since the view is the
   *  browser it drives and the terminal it writes. */
  /** A row's glyph buttons — terminal, back up, details — one size, one row. */
  const ROW_ICON_BUTTON = "h-7 w-7 inline-flex items-center justify-center rounded-lg border border-white/10 text-[var(--text-secondary)] hover:bg-white/5 hover:text-white disabled:opacity-50";

  // The run page's own buttons, as handlers of the component: the page is
  // drawn inside a render-time function, where the compiler reads a direct
  // `runAction` call as touching its refs during render.
  /** End what a settled run left running — the leftover card's one button. */
  const killLeftovers = (id: string) => runAction(id, "kill", t("codingAgent.killLeftoverFailed"));
  /** Remove the run's own copy of the project — the worktree card's button. */
  const removeRunCopy = (id: string) => runAction(id, "worktree", t("codingAgent.worktreeRemoveFailed"));
  /** Resume after "Allow next time" — the denials card's button. */
  const resumeRunNow = (id: string) => runAction(id, "resume", t("codingAgent.resumeFailed"));
  /** The same, for the run whose page is open — the page's blocks are built as values before they are returned, and the compiler reads a closure over `run` there as render-time. */
  const resumeOpenRun = () => { if (openRunId) void resumeRunNow(openRunId); };
  /** A continuation started from a card on the run's page (Fix CI): the chat's card probes, the list re-reads, the new run's page opens. */
  const onContinuationStarted = (id: string) => {
    notifyCodingRunStarted();
    void load();
    showRun(id);
  };
  /**
   * Carry a ceiling-hit run on: a NEW run continuing its session (the same
   * POST the Fix CI card makes, without `fixCi`), then its page.
   */
  const continueRun = async (id: string) => {
    const failText = t("codingAgent.continueFailed");
    setBusy(id);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: CONTINUE_TASK, resumeRunId: id }),
      });
      if (!res.ok) throw new Error(await readError(res, failText));
      const data = await res.json().catch(() => null) as { run?: { id?: string } } | null;
      notifyCodingRunStarted();
      await load();
      if (data?.run?.id) showRun(data.run.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : failText);
    } finally {
      setBusy(null);
    }
  };

  const runControls = (run: Run, where: "row" | "page") => {
    // Continue is for a failure the session can take — a ceiling; any other
    // failed run offers nothing here, as before.
    const action = run.status === "failed" && run.resumable !== true ? undefined : RUN_ACTION[run.status];
    // Resume in a terminal is for a run that has STOPPED; a live run's
    // transcript is on its page already, with its own Open in Terminal.
    const canOpenTerminal = Boolean(run.sessionId) && run.status !== "running";
    const terminalLabel = t("codingAgent.openResume");
    const small = where === "row" && action;
    const secondary = small ? `${RUN_BUTTON} border-white/10 text-[var(--text-primary)] hover:bg-white/5` : BTN_SECONDARY;
    return (
      <>
        {/* A queued run starts by itself in its turn; the one thing to do to
            it is take it out of the queue — the owner's alone, which is who
            this app is for. */}
        {run.status === "queued" && (
          <button
            type="button"
            onClick={() => runAction(run.id, "stop", t("codingAgent.cancelQueuedFailed"))}
            disabled={busy === run.id}
            data-testid={`coding-agent-cancel-queued-${run.id}`}
            aria-label={`${t("codingAgent.cancelQueued")} · ${run.id}`}
            className={where === "row" ? `${RUN_BUTTON} border-white/10 text-[var(--text-muted)] hover:bg-white/5` : BTN_SECONDARY}
          >
            {t("codingAgent.cancelQueued")}
          </button>
        )}
        {action && (
          <button
            type="button"
            onClick={() => (action.route === "continue" ? void continueRun(run.id) : runAction(run.id, action.route, t(action.failed)))}
            disabled={busy === run.id}
            data-testid={`coding-agent-${action.route}-${run.id}`}
            className={small ? `${RUN_BUTTON} ${action.className}` : `${BTN_BASE} border ${action.className}`}
          >
            {t(action.label)}
          </button>
        )}
        {/* Stop belongs to a run that can still TRANSITION: a live one it ends, a
            paused one it closes the book on, a draft offers Discard instead. A
            run that gave up is already settled — `stopRun` returns it unchanged
            — so a Stop button there is a control that does nothing, next to the
            Resume that is the actual way on. */}
        {action && isHeld(run.status) && (run.status === "draft" ? (
          <button
            type="button"
            onClick={() => runAction(run.id, "draft", t("codingAgent.discardFailed"), { method: "DELETE" })}
            disabled={busy === run.id}
            data-testid={`coding-agent-discard-${run.id}`}
            className={small ? `${RUN_BUTTON} border-white/10 text-[var(--text-muted)] hover:bg-white/5` : BTN_SECONDARY}
          >
            {t("codingAgent.discardDraft")}
          </button>
        ) : (
          <button
            type="button"
            onClick={() => runAction(run.id, "stop", t("codingAgent.stopFailed"))}
            disabled={busy === run.id}
            data-testid={`coding-agent-stop-${run.id}`}
            className={secondary}
          >
            {t("codingAgent.stop")}
          </button>
        ))}
        {canOpenTerminal && (where === "row" ? (
          // On a row, a glyph: the words took a third of the row's width
          // and every row said the same thing.
          <button
            type="button"
            onClick={() => openInTerminal(run)}
            data-testid={`coding-agent-terminal-${run.id}`}
            title={terminalLabel}
            aria-label={terminalLabel}
            className={ROW_ICON_BUTTON}
          >
            <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">terminal</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => openInTerminal(run)}
            data-testid={`coding-agent-terminal-${run.id}`}
            title={terminalLabel}
            className={secondary}
          >
            {terminalLabel}
          </button>
        ))}
        {github?.connected && run.commit && (where === "row" ? (
          <button
            type="button"
            onClick={() => void backup({ projectId: run.projectId, directory: run.directory }, run.id)}
            disabled={busy === `backup-${run.id}`}
            data-testid={`coding-agent-backup-${run.id}`}
            title={busy === `backup-${run.id}` ? t("codingAgent.backupBusy") : t("codingAgent.backup")}
            aria-label={busy === `backup-${run.id}` ? t("codingAgent.backupBusy") : t("codingAgent.backup")}
            className={ROW_ICON_BUTTON}
          >
            <span className={`material-symbols-rounded ${busy === `backup-${run.id}` ? "animate-spin" : ""}`} style={{ fontSize: 16 }} aria-hidden="true">{busy === `backup-${run.id}` ? "progress_activity" : "cloud_upload"}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => void backup({ projectId: run.projectId, directory: run.directory }, run.id)}
            disabled={busy === `backup-${run.id}`}
            data-testid={`coding-agent-backup-${run.id}`}
            className={BTN_SECONDARY}
          >
            {busy === `backup-${run.id}` ? t("codingAgent.backupBusy") : t("codingAgent.backup")}
          </button>
        ))}
      </>
    );
  };


  /**
   * What happened in the open project — its teams and its runs as ONE list,
   * the Activity tab the project page opens on: the ones at work first, then
   * newest first, RUNS_PAGE rows at a time behind Show more, and the older
   * runs "keep everything" kept after them, on request. A team's row opens
   * the team's own page (CodingTeamPage); a run's row opens
   * the run's page from anywhere on it and carries ONE control — Stop while
   * it is live (pause, resume, the terminal, backup and the relation chips
   * are the run page's since 2026-10-30; the row said each of them twice).
   */
  const projectTeams = openProject ? teams.filter((x) => teamBelongsTo(x, openProject)) : [];
  type ActivityRow = { key: string; live: boolean; at: number; node: ReactNode };
  const stopTeam = async (id: string) => {
    setBusy(`team-${id}`);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/team/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const data = await res.json().catch(() => null) as { team?: TeamView; error?: string } | null;
      if (!res.ok || !data?.team) throw new Error(data?.error ?? t("codingAgent.team.stopFailed"));
      void load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("codingAgent.team.stopFailed"));
    } finally {
      setBusy(null);
    }
  };
  /** The row's one control: Stop for a run that is working or paused, Cancel for one waiting its turn. Nothing on a settled run. */
  const rowStop = (run: Run) => {
    if (run.status === "queued") {
      return (
        <button
          type="button"
          onClick={() => runAction(run.id, "stop", t("codingAgent.cancelQueuedFailed"))}
          disabled={busy === run.id}
          data-testid={`coding-agent-cancel-queued-${run.id}`}
          aria-label={`${t("codingAgent.cancelQueued")} · ${run.id}`}
          className={`${RUN_BUTTON} border-white/10 text-[var(--text-muted)] hover:bg-white/5`}
        >
          {t("codingAgent.cancelQueued")}
        </button>
      );
    }
    if (run.status !== "running" && run.status !== "paused") return null;
    return (
      <button
        type="button"
        onClick={() => runAction(run.id, "stop", t("codingAgent.stopFailed"))}
        disabled={busy === run.id}
        data-testid={`coding-agent-stop-${run.id}`}
        className={`${RUN_BUTTON} border-red-400/40 text-red-300 hover:bg-red-500/10`}
      >
        {t("codingAgent.stop")}
      </button>
    );
  };
  const teamRows: ActivityRow[] = projectTeams.map((team) => {
    const active = isTeamActive(team.status);
    const live = active || team.status === "queued";
    const tasks = team.tasks.filter((x) => x.status !== "retired");
    const done = tasks.filter((x) => x.status === "complete" && (!x.review || x.review.verdict === "accepted")).length;
    return {
      key: `team-${team.id}`,
      live,
      at: team.updatedAt ?? team.createdAt,
      node: (
        <li
          key={`team-${team.id}`}
          data-team-id={team.id}
          data-testid={`coding-team-row-${team.id}`}
          className={`${CARD_SURFACE} px-3 py-2 cursor-pointer hover:bg-black/30 transition-colors`}
          onClick={(e) => {
            if ((e.target as HTMLElement).closest("button, a")) return;
            openTeam(team);
          }}
        >
          <div className="flex items-start gap-3">
            <span className="material-symbols-rounded text-violet-300 shrink-0 mt-0.5" style={{ fontSize: 18 }} aria-hidden="true">groups</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span
                  className={`text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 inline-flex items-center gap-1.5 ${TEAM_STATUS_TONE[team.status]} ${active ? "coding-agent-pulse" : ""}`}
                  data-testid={`coding-team-row-status-${team.id}`}
                >
                  {active && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />}
                  {t(`codingAgent.team.status.${team.status}`)}
                </span>
                {tasks.length > 0 && (
                  <span className="text-[11px] text-[var(--text-muted)]" data-testid={`coding-team-row-tasks-${team.id}`}>
                    {t("codingAgent.teamTasksDone", { done, total: tasks.length })}
                  </span>
                )}
                {team.pr && (
                  <a
                    href={team.pr.url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => e.stopPropagation()}
                    data-testid={`coding-team-row-pr-${team.id}`}
                    className="text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-violet-300 border-violet-400/40 hover:bg-violet-400/10"
                  >
                    {t("codingAgent.viewPr", { n: team.pr.number })}
                  </a>
                )}
              </div>
              <p className="text-xs text-[var(--text-primary)] mt-1 line-clamp-2 break-words">{firstLine(team.goal, 160)}</p>
              {active && tasks.length > 0 && (
                <div className="mt-1.5 h-1 rounded-full bg-white/[0.06] overflow-hidden" aria-hidden="true">
                  <div className="h-full rounded-full bg-violet-400/70 transition-[width]" style={{ width: `${Math.round((done / tasks.length) * 100)}%` }} />
                </div>
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {live ? (
                <button
                  type="button"
                  onClick={() => void stopTeam(team.id)}
                  disabled={busy === `team-${team.id}`}
                  data-testid={`coding-team-row-stop-${team.id}`}
                  className={`${RUN_BUTTON} border-red-400/40 text-red-300 hover:bg-red-500/10`}
                >
                  {t("codingAgent.stop")}
                </button>
              ) : (
                <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 18 }} aria-hidden="true">chevron_right</span>
              )}
            </div>
          </div>
        </li>
      ),
    };
  });
  const runRows: ActivityRow[] = visibleRuns.map((run) => {
    const tone = RUN_TONE[run.status];
    // A draft has not run: its startedAt is when it was drafted (the runner
    // overwrites it at start), so a duration would be time-since-drafting.
    const started = run.status !== "draft" && run.status !== "queued";
    const lastStep = run.status === "running" && run.progress.length > 0 ? run.progress[run.progress.length - 1] : null;
    return {
      key: run.id,
      live: isLive(run.status) || run.status === "queued",
      at: run.startedAt,
      node: (
        <li
          key={run.id}
          data-run-id={run.id}
          data-testid={`coding-agent-run-row-${run.id}`}
          className={`${CARD_SURFACE} px-3 py-2 cursor-pointer hover:bg-black/30 transition-colors`}
          onClick={(e) => {
            // The row is the way to the run; a control on it (Stop, a chip
            // to a pull request) is its own.
            if ((e.target as HTMLElement).closest("button, a")) return;
            showRun(run.id);
          }}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className={`text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 inline-flex items-center gap-1.5 ${tone.chip} ${run.status === "running" ? "coding-agent-pulse" : ""}`} data-testid={`coding-agent-status-${run.id}`}>
                  {run.status === "running" && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />}
                  {statusLabel(run.status)}
                </span>
                {run.status === "queued" && run.queued?.position && (
                  <span className="text-[11px] text-indigo-200/90" data-testid={`coding-agent-queue-position-${run.id}`}>
                    {t("codingAgent.queuePosition", { n: run.queued.position })}
                  </span>
                )}
                {/* A run at high effort can be silent for minutes on its
                    first turn. Show that it is thinking, so quiet never
                    reads as stuck. */}
                {run.status === "running" && (run.thinkingTokens ?? 0) > 0 && (
                  <span
                    data-testid="coding-agent-thinking"
                    className="text-[10px] font-semibold border rounded-full px-2 py-0.5 text-violet-300 border-violet-400/40"
                  >
                    {t("codingAgent.thinking", { n: run.thinkingTokens ?? 0 })}
                  </span>
                )}
                {prChip(run)}
              </div>
              <p className="text-xs text-[var(--text-primary)] mt-1 line-clamp-2 break-words">
                {followUpTitle(run) ?? firstLine(run.task, 120)}
              </p>
              {/* One line under the task: what the run is doing NOW while it
                  works, its figures once it has stopped. */}
              <p className="text-[11px] text-[var(--text-muted)] mt-0.5 truncate" data-testid={`coding-agent-run-meta-${run.id}`}>
                {lastStep
                  ? t("codingAgent.rowNow", { step: describeStep(t, lastStep).label })
                  : started
                    ? t("codingAgent.runMeta", { turns: run.numTurns, files: run.filesTouched.length, duration: duration(run) })
                    : run.source === "owner" ? t("codingAgent.startedByOwner") : t("codingAgent.startedByAgent")}
                {run.permissionDenials > 0 && (
                  <span className="text-amber-400"> · {t("codingAgent.denials", { n: run.permissionDenials })}</span>
                )}
              </p>
              {isLive(run.status) && (
                <RunProgressBar
                  estimate={estimateRunProgress(run, now)}
                  color={tone.color}
                  timeLeft={t("codingAgent.timeLeft")}
                  testId={`coding-agent-progress-${run.id}`}
                  className="mt-1"
                />
              )}
            </div>
            <div className="flex items-center gap-1 shrink-0">
              {rowStop(run)}
              {/* The run's own page. The row itself opens it too; this is the
                  row's chevron, named in full for a screen reader. */}
              <button
                type="button"
                onClick={() => showRun(run.id)}
                data-testid={`coding-agent-details-${run.id}`}
                title={t("codingAgent.showDetails")}
                aria-label={t("codingAgent.showDetails")}
                className={ROW_ICON_BUTTON}
              >
                <span className="material-symbols-rounded" style={{ fontSize: 18 }} aria-hidden="true">chevron_right</span>
              </button>
            </div>
          </div>
        </li>
      ),
    };
  });
  // A stable sort: the ones at work first, then newest first, and two rows
  // the comparison cannot tell apart keep the order the lists gave them.
  const activityRows = [...teamRows, ...runRows].sort((a, b) => Number(b.live) - Number(a.live) || b.at - a.at);
  const activityList = (
    <>
      {activityRows.length === 0 ? (
        <p className="text-xs text-[var(--text-muted)] mt-2 px-1">{t("codingAgent.noRuns")}</p>
      ) : (
        <ul className="mt-2 flex flex-col gap-2" data-testid="coding-agent-runs">
          {activityRows.slice(0, runsShown).map((row) => row.node)}
        </ul>
      )}
      {activityRows.length > runsShown && (
        <button
          type="button"
          onClick={() => setRunsShown((n) => n + RUNS_PAGE)}
          data-testid="coding-agent-runs-more"
          className={`${BTN_SECONDARY} w-full mt-2`}
        >
          {t("codingAgent.more")} ({activityRows.length - runsShown})
        </button>
      )}
      {/* The runs past the newest thirty that "keep everything" kept for this
          folder (`runs?history=1&project=`), a page at a time, once every row
          the poll holds is on the page. Asked for, not read on open: the
          history is a file per run, and most visits never want it. */}
      {openProject && activityRows.length <= runsShown && (
        olderPage?.project === openProject.directory && olderPage.loaded >= olderPage.total ? (
          olderPage.total === 0 && (
            <p className="text-[11px] text-[var(--text-muted)] mt-2 px-1 leading-relaxed" data-testid="coding-agent-older-empty">
              {t("codingAgent.history.olderEmpty", { count: status?.historyLiveKept ?? 30 })}
            </p>
          )
        ) : (
          <button
            type="button"
            onClick={() => void showOlder()}
            disabled={olderBusy}
            data-testid="coding-agent-show-older"
            className={`${BTN_SECONDARY} w-full mt-2`}
          >
            {t("codingAgent.history.showOlder")}
            {olderPage?.project === openProject.directory && ` (${olderPage.total - olderPage.loaded})`}
          </button>
        )
      )}
    </>
  );

  // The header row's title: the project's name as a button on a project's
  // and a run's page (the way back up, and where the run lives), the run's
  // own first line for a run that belongs to no project, the face's name
  // otherwise.
  const headerProject = view.face === "run"
    ? projects.find((pr) => runBelongsTo(view.run, pr)) ?? null
    : view.face === "team"
      ? (view.team ? projectOfTeam(view.team) : null)
      : view.face === "project" ? view.project : null;
  const openDecisionCount = decisions.filter((d) => d.status === "open").length;
  const headerTitle = view.face === "settings"
    ? t("codingAgent.openSettings")
    : view.face === "decisions"
    ? t("codingAgent.decisions.title")
    : view.face === "run"
      ? (followUpTitle(view.run) ?? firstLine(view.run.task, 160))
      : view.face === "team"
        ? (view.team ? firstLine(view.team.goal, 160) : t("codingAgent.team.pageTitle"))
        : t("codingAgent.title");
  const backTestId = view.face === "settings" ? "coding-agent-settings-back" : view.face === "decisions" ? "coding-agent-decisions-back" : view.face === "run" ? "coding-agent-run-back" : view.face === "team" ? "coding-agent-team-back" : "coding-agent-project-back";
  const backLabel = (view.face === "run" || view.face === "team") && headerProject ? t("codingAgent.backTo", { name: headerProject.name }) : t("codingAgent.back");
  // Home and the wizard carry the state chip; a project's or a run's page
  // names the project instead, and the Settings page holds the switch itself.
  const stateChip = (view.face === "home" || view.face === "wizard") && status && (
    <span
      data-testid="coding-agent-state"
      className={`inline-flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider border rounded-full pl-1.5 pr-2 py-0.5 shrink-0 ${
        status.enabled ? "text-emerald-400 border-emerald-400/30 bg-emerald-400/[0.07]" : "text-[var(--text-muted)] border-white/15"
      }`}
    >
      <span
        aria-hidden="true"
        className={`w-1.5 h-1.5 rounded-full ${status.enabled ? "bg-emerald-400" : "bg-[var(--text-muted)]"}`}
      />
      {status.enabled ? t("codingAgent.stateOn") : t("codingAgent.stateOff")}
    </span>
  );
  // How wide the column may grow. One column at every width (2026-10-30: the
  // 860-px sidebar and the breadcrumb row are gone — one chrome is what makes
  // the phone and the wide window the same page); a project's page is wider
  // for its file tree beside the viewer, and a run's page keeps its rail's
  // width until the rail goes with the run page's own redesign.
  const column = view.face === "project" ? "max-w-5xl" : view.face === "settings" ? "max-w-2xl" : "max-w-3xl";

  return (
    // @container so the panel sizes to its WINDOW, not the viewport — this is
    // a desktop window the owner can resize independently of the screen.
    <div className={`h-full flex flex-col overflow-y-auto ${APP_GROUND} text-white @container`} data-testid="coding-agent-panel" data-help-bounds>
      {/* flex-1 so a face can ask for the remaining height — the wizard's
          intro centres itself in it. min-h-0 keeps the scroll on the parent. */}
      <div className={`mx-auto w-full ${column} ${PAGE_PAD} flex-1 flex flex-col min-h-0`}>

        {/* ONE header row, 56 px, on every face at every width: the way up
            (absent on home and on the wizard, which have no level above
            them), the glyph, where you are, and Settings. It replaced the
            narrow window's title row, the wide window's sidebar and the
            breadcrumb trail on 2026-10-30 — three chromes for one app. Not
            sticky: the phone window's own header sits above it, and a
            second fixed bar would have cost the phone a sixth of its
            height. */}
        <div className="flex items-center gap-2 h-14 shrink-0" data-testid="coding-agent-header">
          {hasUp && (
            <button
              type="button"
              onClick={goUp}
              aria-label={backLabel}
              title={backLabel}
              data-testid={backTestId}
              className={`${HEADER_ICON_BUTTON} -ml-2`}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 22 }} aria-hidden="true">arrow_back</span>
            </button>
          )}
          <span className="material-symbols-rounded text-[var(--coral-bright)] shrink-0" style={{ fontSize: 20 }} aria-hidden="true">smart_toy</span>
          <div className="min-w-0 flex-1 flex items-center gap-2">
            {(view.face === "run" || view.face === "team") && headerProject ? (
              <button
                type="button"
                onClick={() => { setOpenRunId(null); setOpenTeamId(null); setOpenProjectDir(headerProject.directory); }}
                data-testid="coding-agent-crumb-project"
                className="min-w-0 truncate text-left text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)] hover:text-white cursor-pointer"
              >
                {headerProject.name}
              </button>
            ) : (
              <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                {headerProject ? headerProject.name : headerTitle}
              </h1>
            )}
            {stateChip}
          </div>
          {/* The settings live IN this app: one gear, on the desktop and on
              /app/coding alike, so a phone that landed here from "Open in new
              tab" reaches the switch without a desktop listening. The way
              BACK is the header's arrow, so this button never has to flip
              between two meanings. */}
          {/* The decision inbox, beside the gear: what waits on the owner,
              counted. Absent on its own face and on Settings, whose way out
              is the arrow. */}
          {view.face !== "settings" && view.face !== "decisions" && (
            <button
              type="button"
              onClick={() => { setFocusDecisionId(null); setPage("decisions"); }}
              aria-label={t("codingAgent.decisions.openInbox", { count: openDecisionCount })}
              title={t("codingAgent.decisions.openInbox", { count: openDecisionCount })}
              data-testid="coding-agent-open-decisions"
              className={`${HEADER_ICON_BUTTON} relative`}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 22 }} aria-hidden="true">inbox</span>
              {openDecisionCount > 0 && (
                <span
                  data-testid="coding-agent-decisions-count"
                  className="absolute top-1.5 right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-[var(--coral-bright)] text-[10px] font-semibold leading-[18px] text-white text-center"
                >
                  {openDecisionCount}
                </span>
              )}
            </button>
          )}
          {view.face !== "settings" && (
            <button
              type="button"
              onClick={() => { disarmClear(); setPage("settings"); }}
              aria-label={t("codingAgent.openSettings")}
              title={t("codingAgent.openSettings")}
              data-testid="coding-agent-open-settings"
              className={`${HEADER_ICON_BUTTON} -mr-2`}
            >
              <span className="material-symbols-rounded" style={{ fontSize: 22 }} aria-hidden="true">settings</span>
            </button>
          )}
        </div>

        {/* A refused action's sentence, ABOVE the page rather than under it.
            Drawn at the bottom of the panel, a refused Resume on a run's page
            sat below the timeline, the summary and the evidence — off the
            screen the owner had just clicked on, so nothing appeared to
            happen (the review pass paused in a folder that had since been
            deleted, 2026-09-06). Here it is the first thing on whichever
            face is up, and errorRef brings it on screen besides. */}
        {error && (
          <div ref={errorRef} className="mt-3" data-testid="coding-agent-action-error">
            <StatusMessage type="error" message={error} />
          </div>
        )}

        {view.face === "settings" && (<>
          {/* pb-6 for the same reason coding-agent-run-page carries it: the
              owner tools are the last thing on this face, and the wrapper's
              own py-4 left Reset / Test in the chat / Clear history sitting on
              the bottom edge of the scroll area. Same scale as the run page,
              not a new one. */}
          <div className="mt-1 pb-6" data-testid="coding-agent-embedded-settings">
            <CodingAgentSettingsPanel />
            {/* Three owner tools, one row, symmetric: equal columns, so the
                buttons are the same width whatever their labels say, each with
                its explanation on the question mark beside it. The headings
                above them were saying the button's own words twice. */}
            <div className={`${CARD} mt-4 grid gap-4 grid-cols-1 @md:grid-cols-3`} data-testid="coding-agent-owner-tools">
              <div className="flex flex-wrap items-center gap-2" data-testid="coding-agent-reset-card">
                <CodingAgentResetCard
                  // Start over lands on the front door, not on a settings page
                  // for a configuration that was just erased.
                  onReset={() => { disarmClear(); setPage("home"); }}
                />
              </div>

              <div className="flex items-center gap-2" data-testid="coding-agent-harness-card">
                {/* A hand-off, not a run start, so a run already in flight
                    no longer greys it (the chat queues); only an agent that
                    is switched off has nothing to hand the chat. */}
                <button
                  type="button"
                  onClick={testHarnessInChat}
                  disabled={!status?.enabled}
                  data-testid="coding-agent-harness-test"
                  className={`${BTN_SECONDARY} flex-1`}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">chat</span>
                  {t("codingAgent.harnessTest")}
                </button>
                <HelpTip
                  text={t("codingAgent.harnessTestHint")}
                  label={t("codingAgent.harnessTestTitle")}
                  testId="coding-agent-harness-help"
                />
              </div>

              <div className="flex items-center gap-2" data-testid="coding-agent-clear-card">
                {/* Disabled rather than hidden when there is nothing to clear:
                    the row stays symmetric, and a confirmed tap still cannot
                    answer with nothing. */}
                <button
                  type="button"
                  onClick={() => { if (confirmClear) { disarmClear(); void clearRuns(); } else armClear(); }}
                  onBlur={disarmClear}
                  disabled={busy === "clear" || !runs.some((r) => isSettled(r.status))}
                  data-testid="coding-agent-clear"
                  className={`${confirmClear ? BTN_DANGER : BTN_SECONDARY} flex-1`}
                >
                  {confirmClear ? t("codingAgent.clearConfirm") : t("codingAgent.clearRuns")}
                </button>
                <HelpTip
                  text={t("codingAgent.clearRunsHint")}
                  label={t("codingAgent.clearRuns")}
                  testId="coding-agent-clear-help"
                />
              </div>
            </div>
          </div>
        </>)}

        {view.face === "decisions" && (
          <CodingDecisionInbox
            decisions={decisions}
            readState={decisionsRead}
            canAnswer={canAnswerDecisions}
            onRefused={() => { answerRefusals.current += 1; setCanAnswerDecisions(false); }}
            onRetry={() => { void readDecisions(); }}
            focusId={focusDecisionId}
            onAnswered={(entry) => setDecisions((prev) => prev.map((d) => (d.id === entry.id ? entry : d)))}
            onOpenRun={showRun}
            onOpenTeam={openTeamById}
            onOpenProject={(id) => setPendingProjectId(id)}
          />
        )}

        {view.face === "wizard" && status && (
          <CodingAgentSetupWizard
            status={status}
            // The wizard writes through the same routes this window reads, so
            // finishing is just "read yourself again": the flag comes back
            // true and the face flips to home. "Try it in the chat" hands
            // the first run to the chat, where it appears as a card — the
            // wizard no longer lands the owner on a run page of its own.
            onDone={() => { void load(); }}
          />
        )}

        {view.face === "home" && (<>
        {/* The agents FIRST (the owner's brief, 2026-10-12: "when you open it
            we first must see the agents, like a chart"): a compact chart per
            team at work, a plain row per solo run, the newest that was when
            nothing works — and, with nothing ever run, one sentence and the
            way to the chat. */}
        <CodingAgentLiveAgents
          runs={runs}
          teams={teams}
          starts={starts}
          now={now}
          onOpenRun={showRun}
          onOpenTeam={openTeam}
          onAsk={standalone ? undefined : openNew}
          onChanged={() => { void load(); }}
          refreshKey={runs}
        />
        {/* Nothing at all when the harness is fine. A row that always says
            "Ready" is a row that never tells the owner anything. When
            something IS missing: ONE row naming the first failing check
            (2026-10-30 — the four-row checklist went), the box's own sentence
            on how to fix it, Retry for the one fault clearable from here and
            the way to Settings. */}
        {/* A trial ClawBox whose ClawBox AI is still coming with its claim
            (TASK-3379): one calm line — no checklist, no way to a sign-in. */}
        {readiness && !readiness.ready && clawaiSettingUp && (
          <div className={`mt-3 ${CARD_SURFACE} px-3 py-2 flex items-center gap-3`} data-testid="coding-agent-readiness-pending">
            <span className="material-symbols-rounded text-[var(--text-muted)] shrink-0 animate-spin" style={{ fontSize: 18 }} aria-hidden="true">progress_activity</span>
            <p className="min-w-0 text-xs text-[var(--text-primary)]" role="status">{t("ai.settingUp", { provider: t("codingAgent.clawai") })}</p>
          </div>
        )}
        {/* `claude` went missing and the box is installing it again by
            itself (TASK-3412): the same calm line for that minute. Whatever
            else is missing is named once it is done. */}
        {readiness && !readiness.ready && !clawaiSettingUp && claudeInstalling && (
          <div className={`mt-3 ${CARD_SURFACE} px-3 py-2 flex items-center gap-3`} data-testid="coding-agent-claude-installing">
            <span className="material-symbols-rounded text-[var(--text-muted)] shrink-0 animate-spin" style={{ fontSize: 18 }} aria-hidden="true">progress_activity</span>
            <p className="min-w-0 text-xs text-[var(--text-primary)]" role="status">{t("codingAgent.claudeInstalling")}</p>
          </div>
        )}
        {readiness && !readiness.ready && !clawaiSettingUp && !claudeInstalling && (() => {
          const failing = checks.find((c) => !c.ok);
          const what = failing ? `${failing.label} · ${failing.badText}` : (readiness.problems[0] ?? "");
          return (
            <div className={`mt-3 ${CARD_SURFACE} px-3 py-2 flex flex-wrap items-center gap-x-3 gap-y-2`} data-testid="coding-agent-readiness">
              <span className="material-symbols-rounded text-red-400 shrink-0" style={{ fontSize: 18 }} aria-hidden="true">cancel</span>
              <div className="min-w-0 flex-1">
                <p className="text-xs text-[var(--text-primary)]" data-testid="coding-agent-readiness-line">{t("codingAgent.notReady", { what })}</p>
                {readiness.problems.length > 0 && (
                  <p className="text-[11px] text-amber-400 mt-0.5 leading-relaxed" role="alert">
                    {readiness.problems.join(" ")}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {/* Only for the one problem the owner can clear from here. The
                    other checks name something to install or a plan to connect,
                    and a button that re-read the same disk would just say no
                    again. */}
                {readiness.harnessHealthy === false && (
                  <button
                    type="button"
                    onClick={() => void retryHarness()}
                    disabled={busy === "harness-fault"}
                    data-testid="coding-agent-harness-retry"
                    className={BTN_SECONDARY}
                  >
                    {busy === "harness-fault" ? t("codingAgent.harnessRetrying") : t("codingAgent.harnessRetry")}
                  </button>
                )}
                {/* And the box's own install of a missing `claude`, which
                    failed and waits to try again: Retry tries now. */}
                {claudeRepairFailed && (
                  <button
                    type="button"
                    onClick={() => void retryClaudeInstall()}
                    disabled={busy === "claude-install"}
                    data-testid="coding-agent-claude-retry"
                    className={BTN_SECONDARY}
                  >
                    {busy === "claude-install" ? t("codingAgent.claudeInstallRetrying") : t("codingAgent.claudeInstallRetry")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => { disarmClear(); setPage("settings"); }}
                  data-testid="coding-agent-readiness-settings"
                  className={BTN_QUIET}
                >
                  {t("codingAgent.openSettings")}
                </button>
              </div>
            </div>
          );
        })()}

        {/* The projects, and the way to start one. */}
        <div className="mt-4" data-testid="coding-agent-projects-section">
          <div className="flex items-center justify-between gap-2 px-0.5">
            <h2 className={SECTION_LABEL}>
              {t("codingAgent.projectsTitle")}
              {projects.length > 0 && (
                <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--text-secondary)]">
                  {projects.length}
                </span>
              )}
            </h2>
            <div className="flex items-center gap-2 shrink-0">
              {/* Create app: the hand-off to the chat's "A new app for your
                  desktop" card. Beside the projects it creates into, since the
                  header row carries the way up and Settings only. Not on
                  /app/coding, where no desktop listens. */}
              {!standalone && (
                <button
                  type="button"
                  onClick={openNew}
                  data-testid="coding-agent-new"
                  className={BTN_PRIMARY}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">add</span>
                  {t("codingAgent.createNewProject")}
                </button>
              )}
            </div>
          </div>

          {standalone && (
            <p className="mt-2 px-1 text-[11px] text-[var(--text-muted)]" data-testid="coding-agent-new-needs-desktop">
              {t("codingAgent.newNeedsDesktop")}
            </p>
          )}



          {/* WHERE THE LAST REMOVED PROJECT WENT. Kept on the list after the
              dialog closes, because that path is the undo: the folder is a `mv`
              away from being back, and a line that vanished with the dialog
              would have said so only to whoever was still reading. */}
          {removedProject && (
            <div
              className={`${INSET_SURFACE} mt-2 flex items-start justify-between gap-3 px-3 py-2`}
              data-testid="coding-agent-project-removed"
            >
              <p className="text-[11px] text-[var(--text-muted)] break-all">
                {t("codingAgent.delete.movedTo", { folder: removedProject.folder })}{" "}
                <span className="font-mono text-[var(--text-secondary)]">{removedProject.trashPath}</span>
              </p>
              <button
                type="button"
                onClick={() => setRemovedProject(null)}
                className={BTN_QUIET}
                data-testid="coding-agent-project-removed-dismiss"
              >
                {t("codingAgent.delete.close")}
              </button>
            </div>
          )}

          {projects.length === 0 ? (
            // The window is mostly empty at this point in a box's life, and a
            // single grey sentence against all that space read like a bug. A
            // bounded, dashed panel gives the emptiness an edge and puts the
            // one thing to do next inside it.
            <div
              className="mt-2 rounded-2xl border border-dashed border-white/[0.12] bg-white/[0.015] px-5 py-8 text-center"
              data-testid="coding-agent-projects-empty-panel"
            >
              <span className="material-symbols-rounded text-[var(--text-muted)]/70" style={{ fontSize: 28 }} aria-hidden="true">folder_open</span>
              {/* The testid stays on the SENTENCE, not the panel around it: it
                  is the copy that is pinned, and a panel's textContent would
                  also carry the icon ligature and the button label. */}
              <p
                data-testid="coding-agent-projects-empty"
                className="mt-2 text-xs leading-relaxed text-[var(--text-muted)] max-w-sm mx-auto"
              >
                {projectsDir ? t("codingAgent.noProjects", { folder: projectsDir }) : t("codingAgent.projectFolderUnset")}
              </p>
              {!standalone && (
                <button type="button" onClick={openNew} className={`${BTN_PRIMARY} mt-4`}>
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">add</span>
                  {t("codingAgent.createNewProject")}
                </button>
              )}
            </div>
          ) : (
            <>
            <ul className="space-y-1.5 mt-2" data-testid="coding-agent-projects">
              {(projectsAll ? orderedProjects : orderedProjects.slice(0, PROJECTS_PAGE)).map((project) => {
                const running = project.latestRun?.status === "running";
                return (
                  <li
                    // The absolute folder: a code project and a folder of the
                    // owner's can share a name.
                    key={project.directory}
                    data-testid={`coding-agent-project-${project.folder}`}
                    // The row opens the project. Not a <button> itself (a row
                    // held buttons of its own once, and a <li> of role button
                    // is what the tests and a screen reader know): role and
                    // tabIndex make it a keyboard stop, and Enter or Space
                    // opens it the way a click does.
                    role="button"
                    tabIndex={0}
                    onClick={() => setOpenProjectDir(project.directory)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setOpenProjectDir(project.directory);
                      }
                    }}
                    className={`${CARD_SURFACE} px-3 py-2 min-h-[56px] @md:min-h-[48px] flex items-center justify-between gap-3 cursor-pointer hover:bg-white/[0.06] transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-sky-400/60`}
                  >
                    <div className="min-w-0 flex-1 flex items-center gap-2 flex-wrap">
                      {/* The picture the box drew for this project while a run
                          worked in it (src/lib/project-icon.ts). Absent until
                          one has been drawn, which is most of a fresh box. */}
                      <ProjectIcon project={project} size="w-6 h-6" />
                      <span className="text-xs font-medium text-[var(--text-primary)] break-words">{project.name}</span>
                      {/* ONE pill, the one that matters most: a run at work,
                          else that the desktop has it, else that it is a code
                          project (under the checkout, not in the owner's
                          folder). The ClawBox-app badge, the last commit's
                          subject, the Store and Delete buttons and (2026-10-30)
                          the inline Open left the row for the project's page —
                          a row's job is to open it. */}
                      {running ? (
                        <span className="text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-amber-400 border-amber-400/40">
                          {t("codingAgent.runInProgress")}
                        </span>
                      ) : project.onDesktop ? (
                        <span className="text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-sky-300 border-sky-400/40">
                          {t("codingAgent.onDesktop")}
                        </span>
                      ) : project.kind === "codeProject" ? (
                        <span className="text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-[var(--text-muted)] border-white/20">
                          {t("codingAgent.codeProject")}
                        </span>
                      ) : null}
                    </div>
                    <span className="text-[11px] text-[var(--text-muted)] shrink-0 self-center">
                      {project.lastCommit ? timeAgo(project.lastCommit.date, t) : t("codingAgent.noCommits")}
                    </span>
                    <span className="material-symbols-rounded text-[var(--text-muted)] opacity-60 shrink-0 self-center" style={{ fontSize: 18 }} aria-hidden="true">chevron_right</span>
                  </li>
                );
              })}
            </ul>
            {/* The rest of the projects, on request. The button says how many
                there are in all, and the list folds back to the first page on
                the next open of the app. */}
            {projects.length > PROJECTS_PAGE && (
              <button
                type="button"
                onClick={() => setProjectsAll((v) => !v)}
                aria-expanded={projectsAll}
                data-testid="coding-agent-projects-more"
                className={`${BTN_SECONDARY} w-full mt-2`}
              >
                {projectsAll ? t("codingAgent.showFewerProjects") : t("codingAgent.showAllProjects", { count: projects.length })}
              </button>
            )}
            </>
          )}
        </div>
        </>)}

        {/* One team, on its own page: status, goal, phase, Stop, the real
            chart, the tasks, the PR, the result, Details. The project is the
            header row's title and the way back. */}
        {view.face === "team" && (
          <CodingTeamPage
            key={view.teamId}
            teamId={view.teamId}
            team={view.team}
            runs={runs}
            // A member's page from here keeps the team for Back (see openTeamId).
            onOpenRun={(id) => { setOpenRunId(id); setPage("home"); }}
            onChanged={() => { void load(); }}
            refreshKey={runs}
          />
        )}

        {/* One run, on its own page. */}
        {view.face === "run" && (() => {
          const run = view.run;
          const tone = RUN_TONE[run.status];
          const started = run.status !== "draft" && run.status !== "queued";
          const project = projects.find((pr) => runBelongsTo(run, pr)) ?? null;
          // Its project folder has been removed. The record is kept — see
          // missingProjectOf — so the page has to say so rather than draw a run
          // that appears to belong nowhere.
          const missingProject = missingProjectOf(run, projects, projectsDir);
          const artifacts = run.artifacts ?? [];
          const artifactsFolded = artifacts.length > ARTIFACT_PREVIEW && artifactsOpenFor !== run.id;
          // Folded: the first few of WHATEVER kind — a run with two pictures
          // and three files shows five entries' worth of the first four, not
          // two pictures and a hidden rest.
          const shownArtifacts = artifactsFolded ? artifacts.slice(0, ARTIFACT_PREVIEW) : artifacts;
          const images = shownArtifacts.filter((a) => a.kind === "image");
          // Clips get a player rather than a link: a run can now record its own
          // narration, and a download is not how you check what it says.
          const clips = shownArtifacts.filter((a) => a.kind === "audio");
          const files = shownArtifacts.filter((a) => a.kind !== "image" && a.kind !== "audio");
          // What a figure with no answer reads as. An em dash is what a
          // spreadsheet prints; this is a page someone watches a run on, and
          // "no commit yet" is a state, not a missing cell.
          const nothingYet = t("codingAgent.statNone");
          // The run's report — its closing message filed as Markdown, or a
          // fuller one it wrote — is what the Summary card draws.
          const reportFile = files.find((a) => a.kind === "markdown" && a.name === "report.md") ?? files.find((a) => a.kind === "markdown");
          const todos = run.todos ?? [];
          const todosDone = todos.filter((x) => x.status === "completed").length;
          // Every step the record carries, not a second cut of it. The runner
          // already keeps only its last PROGRESS_KEEP (60) lines, and a
          // further slice to 40 here dropped the first 29 minutes of a run —
          // "Started with…" among them — while the timeline's badge went on
          // counting what was left and said "40". The list scrolls inside its
          // own capped height, so showing all of them costs nothing.
          const activity = run.progress;
          const activityAt = run.progressAt?.length === run.progress.length ? run.progressAt : [];
          const followUp = followUpTitle(run);
          const title = followUp ?? firstLine(run.task, 160);
          const fullTask = !followUp && run.task.trim() !== firstLine(run.task, 160) ? run.task : null;
          // The summary is the run's closing message, and that is markdown.
          // Drawn through the chat's renderer, which builds elements from
          // the text and never injects HTML — what lets agent-written words
          // on to the owner's screen at all. Placed FIRST on a settled run
          // and after the live card while it works.
          const summaryCard = (
            <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`}>
              <p className={SECTION_LABEL}>{t("codingAgent.summaryTitle")}</p>
              <CodingRunSummary
                key={run.id}
                runId={run.id}
                report={reportFile?.name ?? null}
                summary={run.summary}
                live={isLive(run.status)}
              />
            </div>
          );
          // The LIVE layout — a run at work or waiting its turn — against the
          // SETTLED one, which a paused run and a draft share: nothing moves
          // on them, and what they want is the same as a finished run's (why
          // it stopped, then the way on).
          const working = isLive(run.status) || run.status === "queued";
          // A run that did not finish on its own: the reason goes under the
          // status, loud. A finished run's refusals fold into Details.
          const stoppedBadly = !working && run.status !== "completed" && run.status !== "finishing" && run.status !== "draft";
          const nowStep = activity.length > 0 ? describeStep(t, activity[activity.length - 1]) : null;
          const command = isLive(run.status) && run.transcriptPath
            ? livePreviewCommand({ transcriptPath: run.transcriptPath, sessionId: run.sessionId ?? null, directory: run.worktree?.removed ? null : run.directory, live: true })
            : null;
          // The dialog: the rest of a long task, and the files the run was
          // given. A one-line task that was handed nothing draws neither.
          const taskDialog = fullTask ?? (hasRunInputs(run.inputs) && !followUp ? run.task : null);
          const pullRequestOpen = Boolean(run.pr && run.pr.phase !== "failed");
          const worktreeLine = Boolean(run.worktree && isSettled(run.status) && worktreeCardApplies(run.worktree, pullRequestOpen));
          const webApp = Boolean(project && (project.onDesktop || project.app?.port));
          const changedAnything = run.filesTouched.length > 0 || Boolean(run.commit) || Boolean(run.pr?.url) || worktreeLine || webApp;
          /** What was refused, spelled out — and, where this box can answer it, an "Allow next time" beside it. Nothing when nothing was. */
          const denials = (
            <CodingRunDenials
              runId={run.id}
              inputs={run.inputs}
              denials={run.denials}
              deniedActions={run.deniedActions}
              resumable={run.status === "paused"}
              onAllowed={notifyCodingAgentChanged}
              onResume={resumeOpenRun}
            />
          );
          /** Why it stopped / Needs you: the error, why a pause is a pause, the refusals. */
          const attention = (
            <>
              {run.error && (
                <div className="mt-3 rounded-xl bg-red-500/[0.06] border border-red-500/30 px-4 py-3" data-testid="coding-agent-run-error">
                  <p className="text-[11px] font-medium text-red-300">{t("codingAgent.errorTitle")}</p>
                  {/* The device's verdict FIRST, in the owner's own language,
                      and only where the record says so — never guessed at from
                      the English below. What the harness actually printed is
                      an error code wrapped in JSON; it stays, because it names
                      the model that was refused and that is what anyone
                      looking into this needs, but it is no longer the first
                      and only thing the owner is handed. */}
                  {run.failureKind === "harness_not_ready" && (
                    <p className="mt-1 text-xs text-amber-300 leading-relaxed" data-testid="coding-agent-run-harness-not-ready">
                      {t("codingAgent.harnessNotReadyDetail")}
                    </p>
                  )}
                  <pre className="mt-1 text-xs text-[var(--text-secondary)] whitespace-pre-wrap break-words font-sans leading-relaxed">{run.error}</pre>
                </div>
              )}
              {/* WHY it is paused, when the answer is not "somebody asked". A
                  run refused because one of this box's allowances is spent
                  settles exactly like an owner's pause, and read the generic
                  "Paused — resume to continue" the owner's only move was to
                  press Resume and buy the same refusal. The Resume control is
                  in the controls below: the allowance does come back, and this
                  says when. */}
              {run.status === "paused" && run.pauseReason?.kind === "allowance" && (
                <div className="mt-3 rounded-xl bg-amber-500/[0.05] border border-amber-500/30 px-4 py-2.5 flex items-start gap-2" data-testid="coding-agent-pause-reason">
                  <span className="material-symbols-rounded text-amber-400 shrink-0" style={{ fontSize: 16 }} aria-hidden="true">hourglass_top</span>
                  {/* The sentence is shared with the chat's run card
                      (src/lib/coding-pause-reason-copy.ts), so the two
                      surfaces cannot word the same pause two ways. */}
                  <p className="text-[11px] text-[var(--text-secondary)] break-words">
                    {pauseReasonText(run.pauseReason, t, locale)}
                  </p>
                </div>
              )}
              {denials}
            </>
          );
          /** The four figures a run is watched BY, as 2×2 tiles (four across from `@md`) — the ONE home of these numbers. */
          const figures = (
            <div className="mt-3 grid grid-cols-2 @md:grid-cols-4 gap-2" data-testid="coding-agent-run-figures">
              {/* The CLI reports its turns with its final result: a live
                  run's 0 is no count yet, not a count (turnsKnown). */}
              <StatTile label={t("codingAgent.statSteps")} value={started && turnsKnown(run) ? (run.maxTurns ? `${run.numTurns} / ${run.maxTurns}` : String(run.numTurns)) : nothingYet} testId="coding-agent-stat-steps" />
              <StatTile label={t("codingAgent.statFiles")} value={run.filesTouched.length > 0 ? String(run.filesTouched.length) : nothingYet} testId="coding-agent-stat-files" />
              <StatTile label={t("codingAgent.statDuration")} value={started ? duration(run) : nothingYet} />
              <StatTile
                label={t("codingAgent.statTokens")}
                value={(run.tokensUsed ?? 0) > 0 ? <AnimatedNumber value={run.tokensUsed ?? 0} format={tokens} testId="coding-agent-stat-tokens" /> : nothingYet}
                hint={(run.thinkingTokens ?? 0) > 0 ? t("codingAgent.thinking", { n: run.thinkingTokens ?? 0 }) : undefined}
              />
            </div>
          );
          /** Everything you can do to the run, 44-px buttons wrapping in a row. */
          const controls = (
            <div className="mt-3 flex flex-wrap items-center gap-2" data-testid="coding-agent-run-actions">
              {/* Continue in the chat: the face's one primary on a settled
                  run — the Create card opens on this project with its last run
                  in view, and the assistant starts the next one. Not on the
                  standalone page, which mounts no chat. */}
              {!working && !standalone && project && (
                <button
                  type="button"
                  onClick={() => openNewAppCard({ project: project.directory })}
                  data-testid="coding-agent-run-continue-chat"
                  className={BTN_PRIMARY_WIDE}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">chat</span>
                  {t("codingAgent.continueInChat")}
                </button>
              )}
              {runControls(run, "page")}
              {command && (
                <button
                  type="button"
                  onClick={() => openInTerminal(run)}
                  data-testid="coding-agent-run-terminal-open"
                  className={BTN_SECONDARY}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">terminal</span>
                  {t("codingAgent.livePreviewOpenApp")}
                </button>
              )}
              {/* Steering, while there is still something to steer — through
                  the chat (2026-10-30): the composer opens with "Tell coding
                  run <id>: " for the owner to finish, and the assistant
                  delivers it with coding_run_message. The text box that sat
                  here (CodingRunMessageBox) is gone with every other input in
                  the app. A paused run, a draft and one that GAVE UP all still
                  hold a session, and their queue goes in when they go back. */}
              {!standalone && holdsResumableSession(run.status) && (
                <button
                  type="button"
                  onClick={() => dispatchOpenChat({ draft: t("codingAgent.messageDraft", { id: run.id }) })}
                  data-testid="coding-agent-run-message"
                  className={BTN_SECONDARY}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">forum</span>
                  {t("codingAgent.messageInChat")}
                </button>
              )}
            </div>
          );
          /** The run's evidence: screenshots it took while verifying its work, its report.md, and whatever test output it saved — a grid, folded after a few. */
          const evidence = artifacts.length > 0 && (
            <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-artifacts" data-folded={artifactsFolded || undefined}>
              <div className="flex items-center justify-between gap-2">
                <p className={SECTION_LABEL}>
                  {t("codingAgent.artifactsTitle")}
                  <span className="ml-1.5 normal-case tracking-normal font-normal text-[var(--text-muted)]">({artifacts.length})</span>
                </p>
                {artifacts.length > ARTIFACT_PREVIEW && (
                  <button
                    type="button"
                    onClick={() => setArtifactsOpenFor(artifactsFolded ? run.id : null)}
                    aria-expanded={!artifactsFolded}
                    data-testid="coding-agent-artifacts-toggle"
                    className="text-[11px] text-[var(--text-secondary)] hover:text-white underline decoration-white/20"
                  >
                    {artifactsFolded ? t("codingAgent.artifactsShowAll", { n: artifacts.length }) : t("codingAgent.artifactsShowFewer")}
                  </button>
                )}
              </div>
              {images.length > 0 && (
                <div className="mt-2 grid grid-cols-2 @3xl:grid-cols-4 gap-2" data-testid="coding-agent-artifact-images">
                  {images.map((a) => (
                    <a
                      key={a.name}
                      href={artifactUrl(run.id, a.name)}
                      target="_blank"
                      rel="noreferrer"
                      title={[a.name, formatBytes(a.bytes)].filter(Boolean).join(" · ")}
                      className="block rounded-lg border border-white/10 overflow-hidden hover:border-white/25 bg-black/30"
                    >
                      {/* eslint-disable-next-line @next/next/no-img-element -- device-served bytes, no next/image loader on the box */}
                      <img src={artifactUrl(run.id, a.name)} alt={a.name} loading="lazy" className="w-full h-36 object-cover object-top" />
                      {/* The picture's alt is the link's name; the caption repeats it for the eye only. */}
                      <span aria-hidden="true" className="block truncate px-2 py-1 text-[10px] text-[var(--text-muted)]">{a.name}</span>
                    </a>
                  ))}
                </div>
              )}
              {clips.length > 0 && (
                <div className="mt-2 space-y-1.5" data-testid="coding-agent-artifact-audio">
                  {clips.map((a) => (
                    <div key={a.name} className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] text-[var(--text-secondary)] break-all">{a.name}</span>
                      {formatBytes(a.bytes) && <span className="text-[11px] text-[var(--text-muted)]">· {formatBytes(a.bytes)}</span>}
                      {/* No track: the clip is speech the run generated, and
                          the text it was made from is in the run's report. The
                          file name IS the label — several players can sit in
                          this list, and "audio" three times over tells a
                          screen-reader user nothing about which is which. */}
                      <audio controls preload="none" aria-label={a.name} src={artifactUrl(run.id, a.name)} className="h-8 max-w-full" />
                    </div>
                  ))}
                </div>
              )}
              {files.length > 0 && (
                <ul className="mt-2 space-y-0.5">
                  {files.map((a) => (
                    <li key={a.name} className="text-[11px]">
                      <a
                        href={artifactUrl(run.id, a.name)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-[var(--text-secondary)] hover:text-white underline decoration-white/20 break-all"
                      >
                        {a.name}
                      </a>
                      {formatBytes(a.bytes) && <span className="text-[var(--text-muted)]"> · {formatBytes(a.bytes)}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          );
          return (
            <div className="mt-1 pb-6" data-testid="coding-agent-run-page" data-run-id={run.id} data-live={working ? "true" : "false"}>
              {/* ONE COLUMN (2026-10-30): status → task → Now → figures →
                  controls → Needs you → live card → plan → helpers (only
                  with helpers) → evidence → Details; settled: status → why
                  it stopped → Result → What changed → Continue in the chat →
                  figures → evidence → timeline → plan → helpers → Details.
                  No rail, no grid, no chart card for a run without helpers:
                  the owner's "the space in the run diagram is almost all
                  empty". */}

              {/* 1. STATUS: what this run is and how it stands. */}
              <div className={`${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-run-head">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className={`text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 inline-flex items-center gap-1.5 ${tone.chip} ${run.status === "running" ? "coding-agent-pulse" : ""}`} data-testid="coding-agent-run-status">
                    {run.status === "running" && <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />}
                    {statusLabel(run.status)}
                  </span>
                  {run.status === "queued" && run.queued?.position && (
                    <span className="text-[11px] text-indigo-200/90" data-testid="coding-agent-run-queue-position">
                      {t("codingAgent.queuePosition", { n: run.queued.position })}
                    </span>
                  )}
                  {prChip(run)}
                  {/* A member of a team: its place on the board, and the way
                      to the team's own page (the chart lives there since the
                      redesign's step 5, not on the member's page). */}
                  {run.team && (
                    <button
                      type="button"
                      onClick={() => openTeamById(run.team!.id)}
                      title={run.team.id}
                      data-testid="coding-agent-run-team"
                      data-team-id={run.team.id}
                      className="text-[10px] font-semibold uppercase tracking-wider border rounded-full pl-1.5 pr-1 py-0.5 inline-flex items-center gap-1 text-[var(--coral-bright)] border-[var(--coral-bright)]/40 hover:bg-[var(--coral-bright)]/10 cursor-pointer"
                    >
                      <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">groups</span>
                      {teamRole(run.team)}
                      <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">chevron_right</span>
                    </button>
                  )}
                  {relationChips(run)}
                  {/* The project is the header row's title (coding-agent-crumb-
                      project); the clickable pill that repeated it here is
                      gone. Its folder was removed: the run itself is history
                      and stays — this is the chip that says why there is
                      nothing to click through to. */}
                  {!project && missingProject && (
                    <span
                      className="text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 text-[var(--text-muted)] border-white/20 inline-flex items-center gap-1"
                      data-testid="coding-agent-run-project-gone"
                    >
                      <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">folder_off</span>
                      {t("codingAgent.delete.projectGone", { folder: missingProject })}
                    </span>
                  )}
                </div>
                {prDetail(run)}
                {/* The title: the task's first line, three lines at most, and
                    itself a tap target for the whole task when there is more. */}
                <h2 className="mt-2 text-[15px] leading-snug font-semibold text-[var(--text-primary)] break-words" data-testid="coding-agent-run-title">
                  {taskDialog ? (
                    <button
                      type="button"
                      onClick={() => setTaskOpenFor(run.id)}
                      title={t("codingAgent.fullTask")}
                      className="line-clamp-3 text-left hover:text-white cursor-pointer"
                    >
                      {title}
                    </button>
                  ) : (
                    <span className="line-clamp-3">{title}</span>
                  )}
                </h2>
                {/* The rest of the task opens in a dialog of its own, rendered
                    as Markdown — a `<details>` that unfolded raw text into the
                    header card was the owner's complaint (2026-10-12). A real
                    button, 44 px on a phone and the card's whole width there,
                    directly under the title: the 11-px line it used to be was
                    the owner's complaint of 2026-10-30 ("needs better
                    visibility"). The dialog also lists the files the run was
                    GIVEN, so a run handed a file opens it even when its task
                    is one line. */}
                {taskDialog && (
                  <button
                    type="button"
                    onClick={() => setTaskOpenFor(run.id)}
                    data-testid="coding-agent-run-task-open"
                    className={`${BTN_SECONDARY} mt-2 w-full @md:w-auto font-semibold text-[var(--text-primary)]`}
                  >
                    <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 16 }} aria-hidden="true">open_in_full</span>
                    {t("codingAgent.fullTask")}
                  </button>
                )}
                {taskDialog && taskOpenFor === run.id && (
                  <CodingTaskDialog title={title} task={taskDialog} runId={run.id} inputs={run.inputs} onClose={() => setTaskOpenFor(null)} />
                )}
                <p className="text-[11px] text-[var(--text-muted)] mt-1.5 flex items-center gap-1 flex-wrap">
                  <span>{run.source === "owner" ? t("codingAgent.startedByOwner") : t("codingAgent.startedByAgent")}</span>
                  <span>· {t("codingAgent.startedAgo", { when: timeAgo(run.startedAt, t) })}</span>
                  {started && !working && <span>· {duration(run)}</span>}
                  {started && run.effort && <span>· {t(`codingAgent.effort.${run.effort}`)}</span>}
                  {/* Whose account. Said on every run that has the field, not
                      only the Anthropic ones: on a box where the owner moved
                      the default, "this one was on the box's plan" is exactly
                      as much news as the other way round. */}
                  {run.provider && (
                    <span data-testid="coding-agent-run-provider">
                      · {t("codingAgent.runProvider", { provider: t(CODING_PROVIDER_NAME_KEY[run.provider]) })}
                    </span>
                  )}
                </p>
              </div>

              {/* 2 (settled). WHY IT STOPPED — directly under the status and
                  loud, only for a run that did not finish on its own: the
                  error in the owner's language, why a pause is a pause, and
                  the refusals with Allow next time + Resume. */}
              {stoppedBadly && attention}

              {/* 2 (live). NOW: the one line the owner opened this for, with
                  the chat card's working dots and the progress bar — the
                  first thing above the fold on a phone. */}
              {working && (
                <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-run-now">
                  <div className="flex items-start gap-2 flex-wrap text-[13px] leading-snug">
                    <span className="shrink-0 font-semibold text-[var(--text-primary)]">{t("codingAgent.diagram.now")}:</span>
                    <span className="min-w-0 flex-1 basis-40 text-[var(--text-secondary)] break-words" data-testid="coding-agent-run-now-step">
                      {nowStep ? (
                        <>
                          {nowStep.label}
                          {nowStep.detail && <span className="text-[var(--text-muted)]"> · {nowStep.detail}</span>}
                        </>
                      ) : (
                        run.status === "queued" ? t("codingAgent.statusQueued") : t("codingAgent.diagram.nothingYet")
                      )}
                    </span>
                    {isLive(run.status) && (
                      <span className="ml-auto shrink-0 text-[11px] text-amber-300 inline-flex items-center gap-2" data-testid="coding-agent-run-working">
                        {t("codingAgent.chatWorking")}
                        <span className="coding-agent-working" role="img" aria-label={t("codingAgent.chatBusy")} title={t("codingAgent.chatBusy")}>
                          <span className="coding-agent-working-dot" />
                          <span className="coding-agent-working-dot" style={{ animationDelay: "0.15s" }} />
                          <span className="coding-agent-working-dot" style={{ animationDelay: "0.3s" }} />
                        </span>
                      </span>
                    )}
                  </div>
                  {isLive(run.status) && (
                    <RunProgressBar
                      estimate={estimateRunProgress(run, now)}
                      color={tone.color}
                      timeLeft={t("codingAgent.timeLeft")}
                      testId={`coding-agent-progress-${run.id}`}
                      className="mt-2"
                    />
                  )}
                </div>
              )}

              {/* 3 (live). FIGURES, then CONTROLS, then NEEDS YOU. */}
              {working && figures}
              {working && controls}
              {working && attention}

              {/* 3 (settled). RESULT first among the outcome cards (the
                  2026-10-12 ruling): the run's closing message filed as
                  Markdown, then the deliverable's verdict and the
                  acceptance checks, the review loop and the pull request's
                  CI with Fix CI. */}
              {!working && summaryCard}
              {!working && run.finishSteps && <CodingRunFinishSteps record={run.finishSteps} />}
              {/* The box's proof pack: every section, and why one is missing. */}
              {!working && isSettled(run.status) && <CodingRunProofPack key={`proof-${run.id}`} runId={run.id} pack={run.proofPack} />}
              {!working && deliverableCard(run)}
              {!working && acceptanceCard(run)}
              {!working && reviewCard(run)}
              {!working && fixCapCard(run)}
              {!working && run.ci && (
                <CodingRunCiCard
                  runId={run.id}
                  ci={run.ci}
                  settled={isSettled(run.status)}
                  onStarted={onContinuationStarted}
                  runChip={(id) => runChip(id, id, `coding-agent-ci-fix-chip-${id}`)}
                />
              )}

              {/* 4 (settled). WHAT CHANGED: the files, the commit and the way
                  to its diff, the pull request, where the work is, and the
                  app on the desktop. Nothing of it: no card. */}
              {!working && changedAnything && (
                <div className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-run-changed">
                  <p className={SECTION_LABEL}>
                    {t("codingAgent.whatChanged")}
                    {run.filesTouched.length > 0 && (
                      <span className="normal-case tracking-normal font-normal text-[var(--text-muted)]">({run.filesTouched.length})</span>
                    )}
                  </p>
                  {run.filesTouched.length > 0 && (
                    <ul className="mt-1.5 space-y-0.5 font-mono text-[11px] text-[var(--text-secondary)]" data-testid="coding-agent-run-changed-files">
                      {(filesOpenFor === run.id ? run.filesTouched : run.filesTouched.slice(0, CHANGED_FILES_PREVIEW)).map((f) => (
                        <li key={f} className="break-all">{f}</li>
                      ))}
                    </ul>
                  )}
                  {run.filesTouched.length > CHANGED_FILES_PREVIEW && (
                    <button
                      type="button"
                      onClick={() => setFilesOpenFor(filesOpenFor === run.id ? null : run.id)}
                      aria-expanded={filesOpenFor === run.id}
                      data-testid="coding-agent-run-changed-more"
                      className="mt-1 text-[11px] text-[var(--text-secondary)] hover:text-white underline decoration-white/20"
                    >
                      {filesOpenFor === run.id ? t("codingAgent.artifactsShowFewer") : t("codingAgent.allFiles", { n: run.filesTouched.length })}
                    </button>
                  )}
                  {/* WHERE THE RUN'S WORK IS, in one line: merged home, open
                      as a pull request, or on its branch and why it is not in
                      the project (the settle removes the copy either way and
                      keeps the branch). Remove copy only while a copy is still
                      on disk, which is now the exception. */}
                  {worktreeLine && (
                    <div className="mt-1.5">
                      <CodingRunWorktreeCard
                        runId={run.id}
                        worktree={run.worktree!}
                        pullRequestOpen={pullRequestOpen}
                        busy={busy === run.id}
                        onRemove={() => removeRunCopy(run.id)}
                      />
                    </div>
                  )}
                  {/* A multi-folder run has a commit per repository (its timeline names
                      each), none of them the project folder's own: no one commit here. */}
                  {((run.commit && !run.multiFolder) || run.pr?.url || webApp) && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      {run.commit && !run.multiFolder && (
                        <span className={`${BTN_SECONDARY} font-mono cursor-default hover:bg-white/[0.06] hover:text-[var(--text-secondary)]`} data-testid="coding-agent-run-commit" title={run.commit}>
                          {t("codingAgent.statCommit").toLowerCase()} {run.commit.slice(0, 7)}
                        </span>
                      )}
                      {run.commit && project && !run.multiFolder && (
                        <button
                          type="button"
                          onClick={() => {
                            setWorkspaceTab({ directory: project.directory, tab: "changes", ref: run.commit ?? undefined });
                            setOpenRunId(null);
                            setOpenProjectDir(project.directory);
                          }}
                          data-testid="coding-agent-run-see-diff"
                          className={BTN_SECONDARY}
                        >
                          <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">difference</span>
                          {t("codingAgent.seeDiff")}
                        </button>
                      )}
                      {run.pr?.url && (
                        <a
                          href={run.pr.url}
                          target="_blank"
                          rel="noreferrer"
                          data-testid="coding-agent-run-pr-open"
                          className={BTN_SECONDARY}
                        >
                          {run.pr.number ? `PR #${run.pr.number}` : t("codingAgent.prOpening")}
                          <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">open_in_new</span>
                        </a>
                      )}
                      {webApp && (
                        <button
                          type="button"
                          onClick={() => void openOrAddProject(project!)}
                          className={BTN_SECONDARY}
                          data-testid="coding-agent-project-open-app"
                        >
                          {project!.onDesktop ? t("codingAgent.open") : t("launcher.addToDesktop")}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* 5 (settled). CONTROLS: Continue in the chat, and whatever the
                  held run still takes (Resume, Continue after a ceiling, Start
                  or Discard a draft, the terminal, the backup); then figures. */}
              {!working && controls}
              {!working && figures}

              {/* A run that finished on its own keeps whatever it started: an
                  app that serves itself on a port is meant to stay up, so the
                  device says what survived instead of killing it unasked, and
                  the owner ends it when they are done. Only once the run is
                  OVER: a paused run also records what it left behind, and
                  killRunLeftovers refuses one on purpose — the run is still
                  the owner's to resume and those leftovers are the very thing
                  a resume carries on against. */}
              {run.leftover && isSettled(run.status) && (
                <div className="mt-3 rounded-xl bg-amber-500/[0.05] border border-amber-500/30 px-4 py-2.5 flex items-center gap-2 flex-wrap" data-testid="coding-agent-run-leftover">
                  <span className="material-symbols-rounded text-amber-400" style={{ fontSize: 16 }} aria-hidden="true">bolt</span>
                  <span className="text-[11px] text-[var(--text-secondary)]">{t("codingAgent.leftoverRunning")}</span>
                  <button
                    type="button"
                    onClick={() => killLeftovers(run.id)}
                    disabled={busy === run.id}
                    data-testid={`coding-agent-kill-${run.id}`}
                    className={`${BTN_SECONDARY} ml-auto`}
                  >
                    {t("codingAgent.killLeftover")}
                  </button>
                </div>
              )}

              {/* 6 (live). THE LIVE CARD: three tabs — the timeline (first,
                  and the default), the terminal tailing the transcript, and
                  the browser the run drives (a picture only, with a way to the
                  VNC app for the real thing). One at a time: the three stacked
                  were three screens tall. */}
              {isLive(run.status) && (() => {
                const tab = liveTabFor?.id === run.id ? liveTabFor.tab : "timeline";
                const terminalSeen = liveTabFor?.id === run.id && liveTabFor.terminalSeen;
                const pick = (next: "timeline" | "terminal" | "browser") => setLiveTabFor({ id: run.id, tab: next, terminalSeen: terminalSeen || next === "terminal" });
                const tabButton = (id: "timeline" | "terminal" | "browser", icon: string, label: string, disabled = false) => (
                  <button
                    type="button"
                    role="tab"
                    aria-selected={tab === id}
                    aria-controls={`coding-agent-live-pane-${id}`}
                    disabled={disabled}
                    onClick={() => pick(id)}
                    data-testid={`coding-agent-live-tab-${id}`}
                    className={tab === id ? SEGMENT_ON : SEGMENT_OFF}
                  >
                    <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">{icon}</span>
                    {label}
                  </button>
                );
                return (
                  <div className={`mt-3 ${CARD_SURFACE} overflow-hidden flex flex-col`} data-testid="coding-agent-live-card" data-tab={tab}>
                    <div className="flex items-center gap-2 px-3 py-2 border-b border-white/[0.06] bg-black/30 shrink-0">
                      {/* Three segments fit 390 px; the Open in Terminal that
                          sat beside them is a control of the page now. */}
                      <div className={SEGMENTED_TRACK} role="tablist" aria-label={t("codingAgent.timelineTitle")}>
                        {tabButton("timeline", "timeline", t("codingAgent.timelineTitle"))}
                        {tabButton("terminal", "terminal", t("codingAgent.livePreviewTitle"), !command)}
                        {tabButton("browser", "web", t("codingAgent.browserPreviewTitle"))}
                      </div>
                      {tab === "browser" && (
                        <button
                          type="button"
                          onClick={() => dispatchOpenApp("vnc")}
                          data-testid="coding-agent-open-vnc"
                          className={`${BTN_QUIET} shrink-0`}
                        >
                          {t("codingAgent.openVnc")}
                        </button>
                      )}
                    </div>
                    {/* The timeline scrolls inside its own height on a phone,
                        so the plan and the evidence stay a swipe away. */}
                    <div id="coding-agent-live-pane-timeline" role="tabpanel" hidden={tab !== "timeline"} className="px-4 py-3 max-h-[60dvh] overflow-y-auto">
                      <CodingRunTimeline
                        lines={activity}
                        times={activityAt}
                        startedAt={run.startedAt}
                        live
                        embedded
                        provider={run.provider}
                        modelRole={run.modelRole}
                      />
                    </div>
                    {command && terminalSeen && (
                      // Mounted once the tab has been picked and kept, hidden,
                      // from then on: the terminal types its command once, and a
                      // remount would tail from the top (the preview replays the
                      // last lines anyway, so a first pick mid-run misses nothing).
                      // 360 px tall on a phone, 460 from `@md`.
                      <div id="coding-agent-live-pane-terminal" role="tabpanel" hidden={tab !== "terminal"} className="h-[360px] @md:h-[460px]" style={{ background: "#0d0d1a" }} data-testid="coding-agent-run-terminal">
                        <TerminalApp key={run.id} initialCommand={command} />
                      </div>
                    )}
                    {tab === "browser" && (
                      <div id="coding-agent-live-pane-browser" role="tabpanel" className="h-[420px] bg-black" data-testid="coding-agent-browser-preview" data-open="true">
                        <VNCApp viewOnly pasteButton="hidden" />
                      </div>
                    )}
                  </div>
                );
              })()}
              {/* A live run that already carries a closing message — one
                  resumed over a settled session — shows it under the live
                  card; most live runs have none yet and draw nothing here. */}
              {working && (run.summary || reportFile) && summaryCard}

              {/* 7 (settled). THE TIMELINE — the tallest thing on a finished
                  run, sixty rows the owner scrolled past to reach one
                  paragraph — folded, after the figures and before the plan. */}
              {!working && (
                <>
                  {evidence}
                  <CodingRunTimeline lines={activity} times={activityAt} startedAt={run.startedAt} live={false} folded provider={run.provider} modelRole={run.modelRole} />
                </>
              )}

              {/* 8. THE PLAN, as the run last wrote it: open while the run
                  works (what is left), folded once it has settled (every row
                  ticked and struck through, which the summary already says). */}
              {todos.length > 0 && (
                <details className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-run-plan" open={working || undefined}>
                  <summary className={`${SECTION_LABEL} cursor-pointer list-none`}>
                    {t("codingAgent.planTitle")}
                    <span className="rounded-full bg-white/[0.06] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--text-secondary)]">{todosDone}/{todos.length}</span>
                  </summary>
                  <ul className="mt-2 space-y-1">
                    {todos.map((item, i) => (
                      <li key={i} className="flex items-start gap-2 text-xs">
                        <span
                          className={`material-symbols-rounded shrink-0 ${
                            item.status === "completed" ? "text-emerald-400" : item.status === "in_progress" ? "text-amber-400 animate-pulse" : "text-[var(--text-muted)]"
                          }`}
                          style={{ fontSize: 15 }}
                          aria-hidden="true"
                        >
                          {item.status === "completed" ? "check_circle" : item.status === "in_progress" ? "radio_button_checked" : "radio_button_unchecked"}
                        </span>
                        <span className={item.status === "completed" ? "text-[var(--text-muted)] line-through decoration-white/20" : "text-[var(--text-primary)]"}>
                          {item.status === "in_progress" && item.activeForm ? item.activeForm : (item.content ?? "")}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}

              {/* 9. HELPERS — only when the run sent any out: the chart,
                  content-sized, a node opening what that agent is doing now
                  (the one list of agents on the page). For the common solo
                  run this block does not exist, and a team member's page
                  draws no team chart either (since step 5 the team chip above
                  leads to the team's page, where the chart is). */}
              {started && (
                <RunAgentsDiagram
                  run={run}
                  onOpenRun={showRun}
                  onChanged={() => { void load(); }}
                  refreshKey={runs}
                />
              )}

              {/* 10 (live). The review loop, the deliverable, the acceptance
                  checks and the pull request's CI, where a run that is still
                  going has them; then the evidence it has filed so far. */}
              {working && run.finishSteps && <CodingRunFinishSteps record={run.finishSteps} />}
              {working && deliverableCard(run)}
              {working && acceptanceCard(run)}
              {working && reviewCard(run)}
              {working && fixCapCard(run)}
              {working && run.ci && (
                <CodingRunCiCard
                  runId={run.id}
                  ci={run.ci}
                  settled={false}
                  onStarted={onContinuationStarted}
                  runChip={(id) => runChip(id, id, `coding-agent-ci-fix-chip-${id}`)}
                />
              )}
              {working && evidence}

              {/* 11. DETAILS, closed: the figures that are looked up once
                  rather than watched — the models that answered, the commit,
                  what was refused, the run id — and, for a run that finished
                  on its own, the refusals it carried on past. */}
              <details className={`mt-3 ${CARD_SURFACE} px-4 py-3`} data-testid="coding-agent-run-more">
                <summary className={`${SECTION_LABEL} cursor-pointer list-none`}>
                  {t("codingAgent.diagram.details")}
                  <span className="normal-case tracking-normal font-normal text-[var(--text-muted)]">· {t("codingAgent.detailsHint")}</span>
                </summary>
                <dl className="mt-1 divide-y divide-white/[0.05]">
                  {/* What the run ASKED for, beside what actually answered: on
                      ClawBox AI the plan picks the model and these differ by
                      design, so the hint is the only place the owner's own
                      choice is visible after the fact — only when they DO
                      differ. And whose account they ran on: on a team run,
                      beside the role the model was chosen for. */}
                  <StatLine
                    label={t("codingAgent.statModels")}
                    value={runModels(run) ?? nothingYet}
                    hint={run.requestedModel && run.modelsUsed?.length && !run.modelsUsed.includes(run.requestedModel) ? run.requestedModel : undefined}
                    note={run.provider
                      ? run.modelRole
                        ? t("codingAgent.runModelViaRole", { provider: t(CODING_PROVIDER_NAME_KEY[run.provider]), role: t(`codingAgent.modelRole.${run.modelRole}`) })
                        : t("codingAgent.runModelVia", { provider: t(CODING_PROVIDER_NAME_KEY[run.provider]) })
                      : undefined}
                    mono
                    testId="coding-agent-stat-models"
                  />
                  <StatLine label={t("codingAgent.statCommit")} value={run.commit ?? nothingYet} mono testId="coding-agent-stat-commit" />
                  {/* Only when something WAS refused: "Not allowed — 0" is a
                      figure nobody has ever acted on. */}
                  {run.permissionDenials > 0 && (
                    <StatLine label={t("codingAgent.deniedTitle")} value={String(run.permissionDenials)} testId="coding-agent-stat-denied" />
                  )}
                  <div className="flex items-baseline justify-between gap-3 py-1.5 min-w-0">
                    <dt className="shrink-0 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">{t("codingAgent.runIdLabel")}</dt>
                    <dd className="min-w-0 text-right">
                      <button
                        type="button"
                        onClick={() => void copyFolder(run.id)}
                        title={t("codingAgent.copyId")}
                        aria-label={t("codingAgent.copyId")}
                        data-testid="coding-agent-run-id-copy"
                        className="inline-flex items-center gap-1 text-[11px] font-mono text-[var(--text-secondary)] hover:text-white break-all"
                      >
                        {run.id}
                        <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">
                          {copiedFolder === run.id ? "check" : "content_copy"}
                        </span>
                        {copiedFolder === run.id && <span className="font-sans">{t("codingAgent.copied")}</span>}
                      </button>
                    </dd>
                  </div>
                </dl>
                {/* A run that finished on its own past a refusal: what was
                    refused, and Allow next time — here, not under the status,
                    because nothing is waiting on it. */}
                {!stoppedBadly && !working && denials}
              </details>
            </div>
          );
        })()}

        {/* One project, expanded: who it is, where its work is, what happened
            in it. No inputs (2026-10-30): a run or a team is asked for in the
            chat, notes and tools are read here and changed there, and the
            Store is a sentence to the assistant (`app_publish`). */}
        {view.face === "project" && (() => {
          const p = view.project;
          const projectQuery = p.kind === "codeProject"
            ? `projectId=${encodeURIComponent(p.folder)}`
            : `directory=${encodeURIComponent(p.directory)}`;
          const projectLive = runs.some((r) => runBelongsTo(r, p) && isLive(r.status));
          const teamLive = projectTeams.find((x) => isTeamActive(x.status)) ?? null;
          // The pull request for the branch the project is on: one opened from
          // this page, or one a run opened for that same branch.
          const runPr = git?.branch ? runs.find((r) => runBelongsTo(r, p) && r.pr?.url && r.pr.number && r.pr.branch === git.branch)?.pr : undefined;
          const projectPr = projectPrs[p.directory] ?? (runPr?.url && runPr.number ? { number: runPr.number, url: runPr.url } : null);
          const lastDate = git?.lastCommit?.date ?? p.lastCommit?.date ?? null;
          const notes = notesFor?.directory === p.directory ? notesFor.notes : "";
          const pill = "text-[10px] font-semibold uppercase tracking-wider border rounded-full px-2 py-0.5 inline-flex items-center gap-1.5";
          return (<>
            <div className="mt-1 flex-1 min-h-0 flex flex-col" data-testid="coding-agent-project-page">
              {/* The title block: the picture, the name, ONE pill (a team at
                  work, else a run at work, else that the desktop has it, else
                  that it is a code project) and the ClawBox-app chip; then
                  Open, the page's one primary — the whole width on a phone. */}
              <div className="flex flex-col @md:flex-row @md:items-center gap-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <ProjectIcon project={p} size="w-10 h-10" />
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-[var(--text-primary)] break-words leading-tight">{p.name}</h2>
                    <div className="mt-1 flex items-center gap-1.5 flex-wrap" data-testid="coding-agent-project-pills">
                      {teamLive ? (
                        <span className={`${pill} ${TEAM_STATUS_TONE[teamLive.status]} coding-agent-pulse`} data-testid="coding-agent-project-pill">
                          <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />
                          {t(`codingAgent.team.status.${teamLive.status}`)}
                        </span>
                      ) : projectLive ? (
                        <span className={`${pill} text-amber-400 border-amber-400/40 coding-agent-pulse`} data-testid="coding-agent-project-pill">
                          <span className="h-1.5 w-1.5 rounded-full bg-current animate-pulse" aria-hidden="true" />
                          {t("codingAgent.runInProgress")}
                        </span>
                      ) : p.onDesktop ? (
                        <span className={`${pill} text-sky-300 border-sky-400/40`} data-testid="coding-agent-project-pill">{t("codingAgent.onDesktop")}</span>
                      ) : p.kind === "codeProject" ? (
                        <span className={`${pill} text-[var(--text-muted)] border-white/20`} data-testid="coding-agent-project-pill">{t("codingAgent.codeProject")}</span>
                      ) : null}
                      {/* A clawbox.json makes the folder a ClawBox APP, not just
                          a folder with history; said here, not on the home row. */}
                      {p.app && (
                        <span
                          className={`${pill} text-[var(--coral-bright)] border-[var(--coral-bright)]/40`}
                          title={p.app.description ?? undefined}
                          data-testid={`coding-agent-app-chip-${p.folder}`}
                        >
                          {t("codingAgent.clawboxApp")}
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                {(p.onDesktop || p.app?.port) && (
                  <button
                    type="button"
                    // Through the one helper, so this button knows about the
                    // standalone page too — it dispatched the desktop-only
                    // event directly and did nothing on `/app/coding`. A
                    // project whose manifest declares a port but is not on
                    // the desktop yet is put there first.
                    onClick={() => void openOrAddProject(p)}
                    data-testid="coding-agent-project-open"
                    className={BTN_PRIMARY_WIDE}
                  >
                    <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">open_in_new</span>
                    {p.onDesktop ? t("codingAgent.open") : t("launcher.addToDesktop")}
                  </button>
                )}
              </div>
              {/* Where the work is, in THREE facts: the branch, the commits,
                  when the newest was — and on the right whether the folder
                  has reached GitHub. The newest commit's subject went: the
                  Changes tab and the Activity rows say what changed. */}
              <div className={`mt-3 ${INSET_SURFACE} px-3 py-1.5 flex items-center gap-x-2 gap-y-1 flex-wrap text-[11px] text-[var(--text-muted)]`} data-testid="coding-agent-git-info">
                <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">account_tree</span>
                {git?.branch && <span className="font-mono text-[var(--text-primary)]">{git.branch}</span>}
                {git?.branch && <span aria-hidden="true">·</span>}
                {git && <span>{t("codingAgent.gitCommits", { n: git.commits })}</span>}
                {git && <span aria-hidden="true">·</span>}
                <span>{lastDate ? timeAgo(lastDate, t) : t("codingAgent.noCommits")}</span>
                <span className="ml-auto flex items-center gap-2 flex-wrap justify-end">
                  {/* On GitHub: the repository's page, and the way to a pull
                      request for the branch the project is on (or the one
                      already open for it). Not yet: a quiet Back up, the one
                      road there. */}
                  {githubWebUrl(git?.remote) ? (
                    <>
                      <a
                        href={githubWebUrl(git?.remote) ?? undefined}
                        target="_blank"
                        rel="noreferrer"
                        title={t("codingAgent.openOnGithub")}
                        data-testid="coding-agent-project-github"
                        className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--text-secondary)] hover:text-white underline decoration-white/20"
                      >
                        <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">open_in_new</span>
                        {githubRepoName(git?.remote)}
                      </a>
                      {projectPr ? (
                        <a href={projectPr.url} target="_blank" rel="noreferrer" data-testid="coding-agent-project-pr" className={BTN_SECONDARY}>
                          <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">merge</span>
                          {t("codingAgent.viewPr", { n: projectPr.number })}
                        </a>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void createPr({ projectId: p.kind === "codeProject" ? p.folder : null, directory: p.directory }, `project-${p.folder}`)}
                          disabled={busy === `pr-project-${p.folder}`}
                          data-testid="coding-agent-project-create-pr"
                          className={BTN_SECONDARY}
                        >
                          <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">merge</span>
                          {busy === `pr-project-${p.folder}` ? t("codingAgent.createPrBusy") : t("codingAgent.createPr")}
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      {git?.remote
                        ? <span className="font-mono break-all">{git.remote}</span>
                        : <span>{t("codingAgent.gitNoRemote")}</span>}
                      {!git?.remote && github?.connected && (git?.lastCommit || p.lastCommit) && (
                        <button
                          type="button"
                          onClick={() => void backup({ projectId: p.kind === "codeProject" ? p.folder : null, directory: p.directory }, `project-${p.folder}`)}
                          disabled={busy === `backup-project-${p.folder}`}
                          data-testid="coding-agent-project-github-backup"
                          className="text-[11px] text-[var(--text-secondary)] hover:text-white underline decoration-white/20 disabled:opacity-50"
                        >
                          {busy === `backup-project-${p.folder}` ? t("codingAgent.backupBusy") : t("codingAgent.backup")}
                        </button>
                      )}
                    </>
                  )}
                </span>
              </div>
              {/* The hand-offs: the next run, or a team, is asked for in the
                  chat's Create card with this project preselected — the card
                  composes, the assistant carries it. Nothing here composes.
                  Not on /app/coding, where no chat listens. */}
              {!standalone && (
                <div className="mt-3 flex flex-col @md:flex-row gap-2" data-testid="coding-agent-project-start">
                  <button
                    type="button"
                    onClick={() => openNewAppCard({ project: p.directory })}
                    data-testid="coding-agent-project-start-run"
                    className={`${BTN_SECONDARY} @md:flex-1`}
                  >
                    <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">add</span>
                    {t("codingAgent.projectStartRun")}
                  </button>
                  <button
                    type="button"
                    onClick={() => openNewAppCard({ project: p.directory, team: true })}
                    data-testid="coding-agent-project-start-team"
                    className={`${BTN_SECONDARY} @md:flex-1`}
                  >
                    <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">groups</span>
                    {t("codingAgent.projectStartTeam")}
                  </button>
                </div>
              )}
              {/* Activity · Files · Changes. A team is a row in Activity and
                  a page of its own (CodingTeamPage) — no Team tab. It fills
                  what the page leaves, but never less than a usable pane: the
                  folded cards below scroll the page instead of squeezing the
                  Files tree to nothing. */}
              <div className="flex-1 min-h-[22rem] flex flex-col">
                <CodingProjectWorkspace
                  key={`workspace-${projectQuery}`}
                  query={projectQuery}
                  initialTab={workspaceTab?.directory === p.directory ? workspaceTab.tab : undefined}
                  initialRef={workspaceTab?.directory === p.directory ? workspaceTab.ref ?? null : null}
                  live={projectLive}
                  fill
                  directory={p.directory}
                  filesDirectory={!standalone && p.kind === "folder" ? p.directory : undefined}
                  activityLive={projectLive || teamLive !== null}
                  activity={<div className="pt-1" data-testid="coding-agent-project-runs">{activityList}</div>}
                />
              </div>
              {/* What earlier runs here learned (src/lib/coding-run-notes.ts),
                  read-only — every run and team role reads it, runs add to it,
                  and a change is asked for in the chat, where the assistant
                  edits the file with its own tools. Not drawn while empty. */}
              {notes.trim() !== "" && (
                <details className={`mt-4 ${CARD_SURFACE} px-3 py-2`} data-testid="coding-run-notes">
                  <summary className="cursor-pointer select-none flex items-center gap-2 min-h-[32px] text-xs font-semibold text-[var(--text-primary)]">
                    <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 16 }} aria-hidden="true">sticky_note_2</span>
                    {t("codingAgent.runNotes.title")}
                    <span className="font-normal text-[var(--text-muted)]">· {t("codingAgent.runNotes.byRuns")}</span>
                  </summary>
                  <div className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)] break-words" data-testid="coding-run-notes-body">
                    {renderText(notes, t("chat.table"))}
                  </div>
                  {!standalone && (
                    <button
                      type="button"
                      onClick={() => dispatchChatMessage(buildRunNotesPrompt({ name: p.name, directory: p.directory }))}
                      data-testid="coding-run-notes-ask"
                      className={`${BTN_SECONDARY} mt-2`}
                    >
                      <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">chat</span>
                      {t("codingAgent.runNotes.askToChange")}
                    </button>
                  )}
                </details>
              )}
              {/* Which tools (MCP servers) this project's runs may use — the
                  owner's consent, kept as the owner's own checklist
                  (src/lib/project-mcp-servers.ts: the route refuses the
                  agent, so no chat sentence can grant a run a tool the owner
                  never ticked). Folded, and read only when unfolded. */}
              <div className={`mt-2 ${CARD_SURFACE} px-3 py-2`} data-testid="coding-project-tools">
                <div className="flex items-center gap-2 min-h-[32px]">
                  <span className="material-symbols-rounded text-[var(--text-muted)]" style={{ fontSize: 16 }} aria-hidden="true">hub</span>
                  <span className="text-xs font-semibold text-[var(--text-primary)]">{t("codingAgent.mcp.toolsLine")}</span>
                  <button
                    type="button"
                    onClick={() => setToolsOpenFor((cur) => (cur === p.directory ? null : p.directory))}
                    aria-expanded={toolsOpenFor === p.directory}
                    data-testid="coding-project-tools-change"
                    className={`${BTN_QUIET} ml-auto`}
                  >
                    {toolsOpenFor === p.directory ? t("codingAgent.mcp.hide") : t("codingAgent.mcp.change")}
                  </button>
                </div>
                {toolsOpenFor === p.directory && (
                  <CodingProjectMcpServersCard key={`mcp-${p.folder}`} project={p.folder} />
                )}
              </div>
              {/* The checks the box runs itself after a run says it is done
                  (src/lib/coding-finish-steps.ts): detected here, edited and
                  added to by the owner. Folded, and read only when unfolded. */}
              <CodingProjectFinishStepsCard key={`finish-${p.folder}`} project={p.folder} />
              {/* What the box keeps of every finished run here and what a
                  pull request carries of it (src/lib/coding-proof-pack.ts).
                  Folded, and read only when unfolded. */}
              <CodingProjectProofPackCard key={`proof-${p.kind}-${p.folder}`} project={p.folder} kind={p.kind} />
              {/* The repositories this project's runs get a copy of each of
                  (TASK-2757, src/lib/project-folders.ts): its own folder, and
                  any other project folder added here. Folder projects only. */}
              {p.kind === "folder" && (
                <CodingProjectFoldersCard
                  key={`folders-${p.folder}`}
                  project={p.folder}
                  candidates={projects.filter((x) => x.kind === "folder" && x.folder !== p.folder && x.lastCommit).map((x) => x.folder)}
                />
              )}
              {/* The last row of the page: removing the folder. Quiet and
                  last, like an iOS trailing destructive row; everything that
                  makes it safe is in the dialog behind it. */}
              <div className="mt-7 mb-2 flex justify-center">
                <button
                  type="button"
                  onClick={() => setDeleteTarget(p)}
                  data-testid={`coding-agent-delete-${p.folder}`}
                  title={t("codingAgent.delete.action")}
                  aria-label={t("codingAgent.delete.actionFor", { name: p.name })}
                  className={`${BTN_QUIET} text-red-300/80 hover:text-red-300 hover:bg-red-500/10`}
                >
                  <span className="material-symbols-rounded" style={{ fontSize: 16 }} aria-hidden="true">delete</span>
                  {t("codingAgent.delete.row")}
                </button>
              </div>
            </div>
          </>);
        })()}

      </div>

      {/* Mounted at the top level rather than inside the row, so the backdrop
          covers the window and the focus trap has the whole app behind it. */}
      {deleteTarget && (
        <CodingProjectDeleteDialog
          key={deleteTarget.directory}
          folder={deleteTarget.folder}
          kind={deleteTarget.kind}
          name={deleteTarget.name}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(outcome) => {
            setRemovedProject({ folder: outcome.folder, trashPath: outcome.trashPath });
            // Drop the row at once AND re-read: the optimistic removal is what
            // keeps a project the box has already moved from sitting under the
            // dialog that removed it, and the re-read is what makes the list
            // the box's answer rather than ours.
            setProjects((current) => current.filter((p) => p.directory !== deleteTarget.directory));
            if (openProjectDir === deleteTarget.directory) setOpenProjectDir(null);
            void load();
          }}
        />
      )}

    </div>
  );
}
