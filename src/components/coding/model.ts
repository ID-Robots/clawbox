import type { CodingPauseReason, CodingRunStatus } from "@/lib/coding-agent-status";
import type { CodingStartView } from "@/lib/coding-start-phase";
import type { PrState } from "@/lib/coding-pr-state";
import type { Deliverable, DeliverableVerdict, RunAttempt } from "@/lib/coding-deliverable";
import type { RunAcceptance } from "@/lib/coding-acceptance";
import type { FinishStepsRecord } from "@/lib/coding-finish-steps";
import type { ProofPackView } from "../CodingRunProofPack";
import type { ReviewLoop } from "@/lib/coding-review-state";
import type { FixRounds } from "@/lib/coding-fix-rounds";
import type { HelpRound } from "@/lib/coding-help-rounds";
import type { RunMessage } from "@/lib/coding-run-messages";
import type { ModelRole } from "@/lib/coding-role-models";
import { runModelId } from "@/lib/coding-model-names";
import { HARNESS_TEST_PROJECT } from "@/lib/coding-agent-harness-test";
import { boxNowMs } from "@/lib/box-clock";
import { workTitle } from "@/lib/task-title";
import type { AgentStatus, CodingProviderId, Effort } from "./settings-types";
import type { RunDenial } from "../CodingRunDenials";
import type { RunCiView } from "../CodingRunCiCard";
import type { RunWorktreeView } from "../CodingRunWorktreeCard";
import type { RunInputs } from "../CodingTaskDialog";
import type { TeamView } from "../CodingTeamPage";

/** What the Coding Agent app reads and how it reads it: the records' shapes and the plain questions asked of them. */

export interface Run {
  id: string;
  task: string;
  /** What it is called, and one line about it (task-title.ts `workTitle`). Absent: the title is read out of `task`. */
  title?: string;
  subtitle?: string;
  directory: string;
  projectId: string | null;
  source: "agent" | "owner";
  status: CodingRunStatus;
  /** A QUEUED run's place: since when, and its 1-based position in line. Absent from an older server. */
  queued?: { at: number; position?: number; round?: boolean } | null;
  /** Its pull request's FAILED CI, read — what the Fix CI card offers from. Absent from an older server. */
  ci?: RunCiView | null;
  startedAt: number;
  completedAt: number | null;
  /** It reads finished, and what follows of itself (its review, its checker) is still on its way. Absent: over, or an older server. */
  chainOpen?: boolean;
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
  /** The run whose failed checks on GitHub this one was started to fix. Absent on an older server. */
  ciFixOf?: { runId: string } | null;
  /** Whether a second look follows it, as the switch stood when it started. Absent on an older server. */
  reviewPass?: boolean;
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
  /** Each time the assistant helped it, oldest first (TASK-4088). Absent on a run it never helped, and from an older server. */
  helpRounds?: HelpRound[];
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
 * assistant's name (absent from an older server) and the task ceiling, which only the New wizard needs — it is the bound the run
 * route will hold the assistant's task to, so the description is held to it
 * here, before the handoff.
 */
export type AppStatus = AgentStatus & { maxTaskChars?: number; assistantName?: string };

/** One project, as GET /setup-api/coding-agent/projects describes it. */
export interface Project {
  folder: string;
  directory: string;
  /** The owner's project folder, or a code project under data/code-projects. */
  kind: "folder" | "codeProject";
  name: string;
  lastCommit: { subject: string; date: number } | null;
  onDesktop: boolean;
  /** The project's own icon, once the box has drawn one; null while it has not. */
  iconUrl?: string | null;
  latestRun: Pick<Run, "id" | "status" | "task" | "title" | "startedAt" | "completedAt"> | null;
  /** The project's clawbox.json, when it is a ClawBox app (src/lib/clawbox-manifest.ts). */
  app?: { name: string; description: string | null; kind: string | null; port: number | null } | null;
}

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
export async function addProjectToDesktop(directory: string): Promise<string | null> {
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

export const POLL_MS = 5_000;
/** With nothing at work, how often "Running now" looks whether something began: a page of its own hears no word of a start. */
export const IDLE_POLL_MS = 10_000;
/**
 * How long a timed status read (a tick of `load`) may stay out before it is
 * given up. While one is out no tick starts another, so one the box never
 * answered stopped every timed status read for good — the one after a failed
 * `claude` repair's backoff included. As in CodingAgentSettingsPanel.tsx.
 */
export const TIMED_READ_DEADLINE_MS = 30_000;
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
export const GITHUB_LIVE_POLL_MS = 60_000;
/** How often the page's clock (`now`) moves while a run is live: the progress bar and the helpers' timers. */
export const NOW_LIVE_TICK_MS = 1_000;
/** …and while nothing is: only the "N minutes ago" labels read it then, and a minute is their grain. */
export const NOW_IDLE_TICK_MS = 60_000;
/** How many lines a list shows before "Show more". */
export const LIST_PAGE = 10;
/** Older runs held in this window at most, and how many one "Show older" brings. */
export const MAX_OLDER_RUNS_HELD = 100;
export const OLDER_PAGE = 20;

/** A run pointed at a code project by id belongs to that project and no
 *  other — its folder is under the checkout, so matching it by directory as
 *  well would also list it under the folder project that holds the checkout.
 *  A run with no id belongs to the project whose folder it worked in. */
export function runBelongsTo(r: Run, pr: Project): boolean {
  if (r.projectId) return pr.kind === "codeProject" && r.projectId === pr.folder;
  // A run with a copy of its own works two folders deeper, so the folder it
  // BELONGS to is the copy's project — matching `directory` alone would file
  // every such run under nothing.
  return (r.worktree?.project ?? r.multiFolder?.project ?? r.directory) === pr.directory;
}

/** The project a team works in: a code project by its id, a folder by its path — a copy of its own files under the project it copies. */
export function teamBelongsTo(team: TeamView, pr: Project): boolean {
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
export function missingProjectOf(r: Run, projects: Project[], projectsDir: string | null): string | null {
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

export interface GitInfo {
  branch: string | null;
  commits: number;
  remote: string | null;
  lastCommit: { subject: string; date: number } | null;
}

/**
 * Which model or models did the work — what actually ANSWERED, falling back to
 * what the run was started with when the record predates `modelsUsed`. The
 * run's own model apart from the rest: `modelsUsed` is sorted by id, so joined
 * as it stands a helper's Haiku reads as the model of an Opus run. Null
 * rather than a dash: a caller that has nothing to say says nothing.
 */
export function runModels(run: Run): { main: string; others: string[] } | null {
  const main = runModelId(run);
  return main ? { main, others: (run.modelsUsed ?? []).filter((m) => m !== main) } : null;
}

/** Compact token counts: 1.3M reads better than 1,317,787 in a list row. */
export function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** What a Continue asks the harness for, in its own language — the session holds the task. */
export const CONTINUE_TASK = "Continue the task you were working on in this session: finish what remains, then report what you did.";

/** How long a run took, or has been going: its two largest units, in the reader's language. */
export function spell(ms: number, locale: string): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const parts: [number, string][] = [[Math.floor(total / 86400), "day"], [Math.floor((total % 86400) / 3600), "hour"], [Math.floor((total % 3600) / 60), "minute"], [total % 60, "second"]];
  const from = Math.max(0, parts.findIndex(([n]) => n > 0));
  const shown = parts[from][0] === 0 ? [parts[3]] : parts.slice(from, from + 2).filter(([n], i) => i === 0 || n > 0);
  return shown.map(([n, unit]) => new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay: "short" }).format(n)).join(" ");
}
/** How long it still takes, as an estimate is said: whole minutes, one at least. */
export const aboutLeft = (ms: number, locale: string) => spell(Math.max(1, Math.round(ms / 60_000)) * 60_000, locale);
export const duration = (run: Pick<Run, "startedAt" | "completedAt">, locale: string) => spell((run.completedAt ?? boxNowMs()) - run.startedAt, locale);

export type { CodingStartView, TeamView };

/** What a run or a team is called: its own title, or one read out of its brief; never nothing. */
export const workName = (t: (key: string) => string, work: Parameters<typeof workTitle>[0], max = 120): string => workTitle(work, max) || t("codingAgent.untitled");
