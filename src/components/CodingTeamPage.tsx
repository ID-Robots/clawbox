"use client";

/**
 * A coding TEAM's own page (the 2026-10-30 redesign's step 5): the
 * multi-agent shape of the coding agent (src/lib/coding-team.ts) as ONE
 * column — how it stands, the goal, how far along, Stop, the real chart of
 * its agents (CodingAgentDiagram: click a worker, see what it is doing right
 * now — the 2026-10-12 ruling, kept), the tasks in outline order with their
 * worker's and reviewer's state, the pull request, the result, and a closed
 * Details fold for the branch, the planner, the log and the advice. It
 * replaced the project page's Team tab and its card (CodingTeamCard.tsx),
 * whose empty state was a drawing of the shape a team takes — the owner's
 * "the old team chart is a fake image".
 *
 * No inputs: a team is asked for in the chat (the Create card with the team
 * switch on), and the assistant reads its inbox and messages through
 * `coding_team_status`. The page reads nothing on a clock of its own — the
 * app's live poll carries the team list — and asks the box for one thing by
 * id: a board the list lacks, or the whole copy of a settled board the list
 * sent slim (its log and its tasks' text), once.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { isLive } from "@/lib/coding-agent-status";
import { renderText } from "@/lib/chat-markdown";
import { MAX_TEAM_CI_ROUNDS } from "@/lib/coding-ci-limits";
import { FIX_CAP_REASON_KEYS, type FixCapStop } from "@/lib/coding-fix-rounds";
import type { AssistantWake, HelpRound } from "@/lib/coding-help-rounds";
import { taskProgress, teamGraph } from "@/lib/coding-agent-graph";
import type { CodingProvider } from "@/lib/coding-provider";
import type { ModelRole } from "@/lib/coding-role-models";
import { Bar, Button, ButtonLink, Buttons, Dialog, Fold, Icon, Loading, Note, Pad, Row, Section, State, Status, Tag, type Tone } from "./kit";
import { ModelName, TeamStatus, teamModelIds, workName } from "./coding/parts";
import { workTitle } from "@/lib/task-title";
import "./coding/coding.css";
import CodingAgentDiagram, { DiagramDetails, type DiagramRun } from "./CodingAgentDiagram";
import CodingTaskDialog from "./CodingTaskDialog";
import { memberModelFields, runModelId } from "@/lib/coding-model-names";
import { isPlacementNote, type PlacementNote } from "@/lib/coding-machines-placement";
import { timeAgo } from "./clawkeep-ui";
import type { RunAcceptance } from "@/lib/coding-acceptance";
import { saidBy } from "@/lib/failure-words";
import { TeamTaskAcceptance } from "./CodingRunAcceptance";

/** A sum of euros in the owner's locale. */
function eur(locale: string, n: number): string {
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency: "EUR" }).format(n);
  } catch {
    return `€${n.toFixed(2)}`;
  }
}

export interface TeamTaskView {
  task_id: string;
  task_description: string;
  assigned_to: string | null;
  status: "pending" | "in_progress" | "complete" | "failed" | "rejected" | "retired";
  result: string | null;
  depends_on: string[];
  review: { verdict: "accepted" | "rejected"; notes: string; at: number } | null;
  attempts: number;
  /** The reviewer run that ruled on the current attempt. */
  reviewRunId?: string | null;
  /** Who put it on the board: the plan, or the lead while the team ran. Absent from an older server. */
  origin?: "plan" | "lead";
  /** Why it is back to pending: a dependency it started on was reopened (coding-team-board.ts holdTask). Absent from an older server. */
  hold?: { dependency: string; reason: string; at: number } | null;
  /** How many of its attempts were held, re-offered for red CI, or re-offered after the team stopped a worker past its budget, rather than judged. Absent from an older server. */
  holds?: number;
  ciReoffers?: number;
  budgetReoffers?: number;
  /** The checks that define done for this task and what its checker found (src/lib/coding-acceptance.ts) — the record a run carries, or null. Absent from an older server. */
  acceptance?: RunAcceptance | null;
}

/** One run's part in the team — the board's cast list (coding-team-board.ts TeamRunRef). */
export interface TeamRunView {
  id: string;
  role: "planner" | "worker" | "reviewer" | "lead";
  taskId: string | null;
  /** Tokens the run spent, once it settled. */
  tokens?: number;
  /** The account it started on, the model there (null where the plan decides)
   *  and the role that choice was made for. Absent from an older server. */
  provider?: CodingProvider | null;
  model?: string | null;
  modelRole?: ModelRole | null;
  /** Where it was placed (TASK-3655, coding-machines-placement.ts): the coding
   *  machine's name, or — on this box although something else was asked
   *  for — why. Both absent for a run on this box by choice, and from an
   *  older server. */
  machine?: string | null;
  placementNote?: string | null;
}

/** The translation key for each placement note: the run is on this box although a machine was asked for. */
const PLACEMENT_NOTE_KEY: Record<PlacementNote, string> = {
  no_free_machine: "codingAgent.team.placement.note.noFreeMachine",
  machine_busy: "codingAgent.team.placement.note.machineBusy",
  machine_unhealthy: "codingAgent.team.placement.note.machineUnhealthy",
  machine_missing: "codingAgent.team.placement.note.machineMissing",
  budget_capped: "codingAgent.team.placement.note.budgetCapped",
  not_remote_capable: "codingAgent.team.placement.note.notRemoteCapable",
  machine_lost: "codingAgent.team.placement.note.machineLost",
};

/** The team's runs that went to a coding machine, or stayed on this box although one was asked for. */
export function placedRuns(team: Pick<TeamView, "runs">): TeamRunView[] {
  return (team.runs ?? []).filter((r) => (typeof r.machine === "string" && r.machine) || isPlacementNote(r.placementNote));
}

/**
 * This month's cloud budget, for the team's "where it ran" card — read only
 * when the team has a placed run (a team that never asked for a machine reads
 * nothing it would not have read before), and drawn only when the box has an
 * EC2 machine: SSH hosts cost nothing. Read again when a run is placed, and
 * on the page's refresh at most once a minute (EC2 spending grows while the
 * placed runs stay the same). Null for anything else, a non-owner's 403 included.
 */
const CLOUD_BUDGET_REFRESH_MS = 60_000;

function useCloudBudget(placedCount: number, refreshKey: unknown): CloudBudgetView | null {
  const [budget, setBudget] = useState<CloudBudgetView | null>(null);
  const mounted = useRef(false);
  const lastRead = useRef({ at: 0, placed: 0 });
  const latest = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (placedCount === 0) return;
    if (lastRead.current.placed === placedCount && Date.now() - lastRead.current.at < CLOUD_BUDGET_REFRESH_MS) return;
    lastRead.current = { at: Date.now(), placed: placedCount };
    const seq = ++latest.current;
    void (async () => {
      try {
        const res = await fetch("/setup-api/coding-agent/machines", { cache: "no-store" });
        const data = await res.json().catch(() => null) as { machines?: { kind?: string }[]; budget?: CloudBudgetView } | null;
        if (!mounted.current || seq !== latest.current) return;
        const ec2 = res.ok && Array.isArray(data?.machines) && data.machines.some((m) => m?.kind === "ec2");
        setBudget(ec2 && data?.budget && typeof data.budget.spentEur === "number" ? data.budget : null);
      } catch {
        if (mounted.current && seq === latest.current) setBudget(null);
      }
    })();
  }, [placedCount, refreshKey]);
  return budget;
}

interface CloudBudgetView {
  spentEur: number;
  leftEur: number;
  forecastEur: number;
  level: "ok" | "warn" | "capped";
}

/**
 * The dependencies a pending task still waits for: every one not yet ACCEPTED
 * (or retired) — the server's own gate (`readyTasks`), said on the page so a
 * task sitting pending behind a finished-but-unreviewed one says why.
 */
export function waitingFor(task: TeamTaskView, tasks: readonly TeamTaskView[]): string[] {
  if (task.status !== "pending") return [];
  return task.depends_on.filter((d) => {
    const dep = tasks.find((x) => x.task_id === d);
    return !dep || (dep.status !== "retired" && !(dep.status === "complete" && dep.review?.verdict === "accepted"));
  });
}

/** The team's figures, as the server works them out from the board. */
export interface TeamMetricsView {
  plannerRuns: number;
  workerRuns: number;
  reviewerRuns: number;
  leadRuns: number;
  tasksPlanned: number;
  tasksAdded: number;
  tasksRetired: number;
  tasksAcceptedFirstTry: number;
  tasksRejected: number;
  tokensUsed: number;
  /** The same tokens by the role that spent them. Absent from an older server. */
  tokensByRole?: { planner: number; worker: number; reviewer: number; lead: number };
  /** The same tokens by the account that paid for them — a team's roles may
   *  run on different ones. Absent from an older server; an account no run
   *  used may be absent too. */
  tokensByProvider?: Partial<Record<CodingProvider, number>>;
  wallMs: number;
}

export interface TeamLogEntryView {
  ts: number;
  actor: { kind: string; id?: string };
  type: string;
  /** The task the entry is about — for a message, the sender's task. */
  task_id?: string;
  message: string;
  /** A `message` entry's payload (coding-team-board.ts TeamMessagePayload), or a `note`'s `undelivered` (UndeliveredNote); other payloads are not read here. */
  payload?: Record<string, unknown>;
}

export interface TeamView {
  id: string;
  goal: string;
  /** What it is called, and one line about it, as a run's. */
  title?: string;
  subtitle?: string;
  projectId: string | null;
  directory: string;
  /** Who asked for it. Absent from an older server. */
  source?: "agent" | "owner";
  /** The project folder, on a team that works in a copy of its own (`directory`). */
  copyOf?: string;
  status: "queued" | "planning" | "working" | "reviewing" | "done" | "failed" | "stopped";
  /** A queued team's place in line (1 is next). Absent from an older server, and on any other team. */
  queuePosition?: number;
  plannerRunId: string | null;
  /** The team's branch in the project and what it forked from; null when the team works in place. */
  branch?: string | null;
  base?: string | null;
  /** Who worked, counted by the server from the board's cast list. `leads` is absent from an older server. */
  agents?: { planner: number; workers: number; reviewers: number; leads?: number; total: number };
  /** The size and review the planner chose for this goal; null when it chose none (the default team). */
  shape?: { parallelism: number; review: "each" | "final" | "none"; rationale: string } | null;
  /** The lead's switch as it stood when the team started. */
  dynamic?: boolean;
  /** Why a single run would have been cheaper (coding-team-board.ts teamAdvice), or null. Absent from an older server. */
  advice?: { reason: "one_task" | "overlap"; overlap: number } | null;
  /** The plan had one task, so it ran as one ordinary run. Absent from an older server. */
  singleRun?: boolean;
  /** The planner's map of what the goal touches, handed to every worker. Absent from an older server, and before the plan. */
  repoMap?: { files: string[]; entryPoints: string[]; testCommands: string[]; gotchas: string[] } | null;
  /** The one review of the merged result, when the shape asked for it. */
  finalReview?: { verdict: "accepted" | "rejected"; notes: string; at: number } | null;
  /** The cap on each task's fix rounds, frozen when the team was made (0 = off), and where it stopped the team for the owner (TASK-3448). Absent from an older server. */
  fixRoundCap?: number;
  fixCap?: FixCapStop | null;
  /** Each time the assistant helped the team, oldest first, and whether it is asked now (TASK-4088). Absent on a team it never helped, and from an older server. */
  helpRounds?: HelpRound[];
  capWake?: AssistantWake | null;
  /** The pull request the goal asked for, once the orchestrator opened it (coding-team-board.ts TeamPr). Absent from an older server. */
  pr?: {
    number: number;
    url: string;
    branch: string;
    base: string;
    phase: "checks" | "failed_checks" | "green" | "merged" | "left_open" | "failed";
    checks: { total: number; passed: number; failed: number; pending: number };
    merge: boolean;
    ciRounds: number;
    failure: { tests: string[]; checks: string[] } | null;
    detail: string | null;
  } | null;
  metrics?: TeamMetricsView;
  /** Every run that worked for the team, in the order they started — what the agent diagram draws. Absent from an older server. */
  runs?: TeamRunView[];
  tasks: TeamTaskView[];
  log: TeamLogEntryView[];
  alerts: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
  /** A settled board the list sent with its log and its tasks' text emptied (`?slim=1`, src/lib/coding-agent-slim.ts). */
  slim?: boolean;
}

export const TEAM_STATUS_TONE: Record<TeamView["status"], string> = {
  queued: "text-indigo-300 border-indigo-300/40",
  planning: "text-sky-300 border-sky-400/40",
  working: "text-amber-400 border-amber-400/40",
  reviewing: "text-violet-300 border-violet-400/40",
  done: "text-emerald-400 border-emerald-400/40",
  failed: "text-red-300 border-red-400/40",
  stopped: "text-[var(--text-muted)] border-white/20",
};

/** At work: planning, working or reviewing — a queued team has not started, a settled one has stopped. */
export function isTeamActive(status: TeamView["status"]): boolean {
  return status === "planning" || status === "working" || status === "reviewing";
}

/** The translation key for a pull request's phase: keys are camelCase. */
const PR_PHASE_KEY: Record<NonNullable<TeamView["pr"]>["phase"], string> = {
  checks: "codingAgent.team.prPhase.checks",
  failed_checks: "codingAgent.team.prPhase.failedChecks",
  green: "codingAgent.team.prPhase.green",
  merged: "codingAgent.team.prPhase.merged",
  left_open: "codingAgent.team.prPhase.leftOpen",
  failed: "codingAgent.team.prPhase.failed",
};

const PR_PHASE_TONE: Record<NonNullable<TeamView["pr"]>["phase"], Tone> = { checks: "busy", failed_checks: "bad", green: "good", merged: "good", left_open: "warn", failed: "bad" };

/** The translation key for a task status: keys are camelCase, statuses are the brief's. */
const TASK_KEY: Record<TeamTaskView["status"], string> = {
  pending: "pending",
  in_progress: "inProgress",
  complete: "complete",
  failed: "failed",
  rejected: "rejected",
  retired: "retired",
};

const TASK_LOOK: Record<TeamTaskView["status"], { icon: string; tone?: Tone }> = {
  pending: { icon: "radio_button_unchecked" },
  in_progress: { icon: "pending", tone: "busy" },
  complete: { icon: "check_circle", tone: "good" },
  failed: { icon: "cancel", tone: "bad" },
  rejected: { icon: "cancel", tone: "bad" },
  retired: { icon: "do_not_disturb_on" },
};

const LOG_SHOWN = 30;
/** The goal's first line on the page; a longer goal opens whole in the dialog. */
const GOAL_SHOWN = 160;

const RUN_ID = /^run-[a-z0-9]{8}$/;

/**
 * A team message that never reached its sibling because the sibling had
 * already finished — a `note` on the board, not an alert — or null for any
 * other entry. Only the sender and the receiver are read, both run ids.
 */
function unreachedOf(entry: TeamLogEntryView): { role: string; from: string; toRunId: string } | null {
  if (entry.type !== "note" || !entry.payload) return null;
  const u = entry.payload.undelivered as Record<string, unknown> | undefined;
  if (!u || typeof u !== "object" || u.to !== "sibling") return null;
  if (typeof u.role !== "string" || typeof u.from !== "string" || !RUN_ID.test(u.from) || typeof u.toRunId !== "string" || !RUN_ID.test(u.toRunId)) return null;
  return { role: u.role, from: u.from, toRunId: u.toRunId };
}

/** A run of the team speaking, as the board recorded it — or null for any other entry, or a payload that is not one. */
interface TeamMessageView {
  role: string;
  from: string;
  to: "sibling" | "lead" | "owner_agent";
  toRunId: string | null;
  text: string;
  delivered: boolean;
}

function teamMessageOf(entry: TeamLogEntryView): TeamMessageView | null {
  if (entry.type !== "message" || !entry.payload) return null;
  const p = entry.payload;
  if (typeof p.from !== "string" || typeof p.text !== "string") return null;
  if (p.to !== "sibling" && p.to !== "lead" && p.to !== "owner_agent") return null;
  return {
    role: entry.actor.kind,
    from: p.from,
    to: p.to,
    toRunId: typeof p.toRunId === "string" ? p.toRunId : null,
    text: p.text,
    delivered: p.delivered !== false,
  };
}

/** Whether the goal says more than its first line on the page does. */
function goalHasMore(goal: string): boolean {
  const lines = goal.split("\n").filter((l) => l.trim());
  return lines.length > 1 || (lines[0]?.length ?? 0) > GOAL_SHOWN;
}

/**
 * The board this page draws: the app's copy when its list has it, read by id
 * when it does not (once, and again whenever `refreshKey` — the app's runs —
 * moves on), and a settled board the list sent slim read WHOLE once by id —
 * its log and its tasks' text never change again. Only while the page is
 * open: the list the app polls stays slim.
 */
export function useTeamBoard(teamId: string | null, known: TeamView | null, refreshKey: unknown): TeamView | null {
  return useTeamRead(teamId, known, refreshKey).team;
}

/** The same, and why there is none to draw: the box answered that it has no such team (`gone`), or the read failed (`unread`) and can be asked `again`. */
export function useTeamRead(teamId: string | null, known: TeamView | null, refreshKey: unknown): { team: TeamView | null; gone: boolean; unread: boolean; again: () => void } {
  const [none, setNone] = useState<{ id: string; why: "gone" | "unread" } | null>(null);
  const [tries, setTries] = useState(0);
  const [fetched, setFetched] = useState<{ id: string; team: TeamView } | null>(null);
  // `asked` holds a slim id for as long as its read is in flight or answered;
  // a read that fails lets it go, so the next render asks again.
  const asked = useRef(new Set<string>());
  const missing = teamId !== null && !known;
  const slimId = known?.slim ? known.id : null;
  useEffect(() => {
    if (!teamId || (!missing && !slimId)) return;
    if (slimId && asked.current.has(slimId)) return;
    if (slimId) asked.current.add(slimId);
    void (async () => {
      try {
        const res = await fetch(`/setup-api/coding-agent/team?id=${encodeURIComponent(teamId)}`, { cache: "no-store" });
        const data = await res.json().catch(() => null) as { team?: TeamView } | null;
        if (!res.ok || !data?.team) {
          if (slimId) asked.current.delete(slimId);
          else setNone({ id: teamId, why: res.status === 404 ? "gone" : "unread" });
          return;
        }
        setNone(null);
        // Keyed by id, no cleanup flag: a late answer can only fill in its
        // own board, and a flag that dropped it left Strict Mode's first
        // read, and the board, slim.
        setFetched({ id: teamId, team: data.team });
      } catch {
        if (slimId) asked.current.delete(slimId);
        else setNone({ id: teamId, why: "unread" });
      }
    })();
  }, [teamId, missing, slimId, refreshKey, tries]);
  const again = () => { setNone(null); setTries((n) => n + 1); };
  const found = { gone: false, unread: false, again };
  if (!teamId) return { team: null, ...found };
  if (known && !known.slim) return { team: known, ...found };
  if (known && fetched?.id === teamId) return { team: { ...known, log: fetched.team.log, tasks: fetched.team.tasks, slim: false }, ...found };
  const team = known ?? (fetched?.id === teamId ? fetched.team : null);
  const why = !team && none?.id === teamId ? none.why : null;
  return { team, gone: why === "gone", unread: why === "unread", again };
}

/** The run a task's row opens: the worker while it works, the reviewer while it is judged, the worker's run once done. */
export function activeRunOf(task: TeamTaskView): string | null {
  if (task.status === "in_progress") return task.assigned_to;
  if (task.status === "complete" && !task.review && task.reviewRunId) return task.reviewRunId;
  return task.assigned_to ?? task.reviewRunId ?? null;
}

interface Props {
  teamId: string;
  /** The app's copy of the team — slim for a settled one — or null when its list lacks it. */
  team: TeamView | null;
  /** The app's own copy of the runs: a node's state and its panel read a team's run from here first. */
  runs?: DiagramRun[];
  /** Open a run's page — the planner's, a worker's, a reviewer's. */
  onOpenRun: (runId: string) => void;
  /** Stop answered: the host re-reads its list, which is what this page draws. */
  onChanged: () => void;
  /** Changes whenever the host's data does. */
  refreshKey?: unknown;
  /** What a run is called, where the host knows it: the log names its speakers. */
  runName?: (id: string) => string | null;
  /** The way to say something to whoever works in it, under its Stop. */
  tell?: ReactNode;
}

export default function CodingTeamPage({ teamId, team: known, runs, onOpenRun, onChanged, refreshKey, runName, tell }: Props) {
  const { t, locale } = useT();
  const { team, gone, unread, again } = useTeamRead(teamId, known, refreshKey);
  const placed = useMemo(() => (team ? placedRuns(team) : []), [team]);
  const cloudBudget = useCloudBudget(placed.length, refreshKey ?? team?.updatedAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [goalOpen, setGoalOpen] = useState(false);
  const [asking, setAsking] = useState(false);

  const runOf = useCallback((id: string) => runs?.find((r) => r.id === id), [runs]);

  /** Stop the team at work, or — for a queued one — take it out of the queue: the same route, the owner's alone. */
  const stop = async () => {
    if (!team) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/team/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: team.id }),
      });
      const data = await res.json().catch(() => null) as { team?: TeamView; error?: string } | null;
      if (!res.ok || !data?.team) throw new Error(data?.error ?? t("codingAgent.team.stopFailed"));
      onChanged();
    } catch (err) {
      setError(saidBy(err, t("codingAgent.team.stopFailed")));
    } finally {
      setBusy(false);
    }
  };

  // The tasks in OUTLINE order — the chart's own order (coding-agent-graph.ts
  // `outline`: a task under the dependency it waits for last), with its depth
  // as an indent — so the list reads the way the chart is drawn.
  const ordered = useMemo(() => {
    if (!team) return [] as { task: TeamTaskView; depth: number }[];
    const lanes = teamGraph(team, runOf).lanes.filter((l) => l.kind === "task" && l.taskId !== null);
    const byId = new Map(team.tasks.map((x) => [x.task_id, x]));
    const out: { task: TeamTaskView; depth: number }[] = [];
    for (const lane of lanes) {
      const task = byId.get(lane.taskId!);
      if (task) { out.push({ task, depth: lane.depth }); byId.delete(lane.taskId!); }
    }
    for (const task of byId.values()) out.push({ task, depth: 0 });
    return out;
  }, [team, runOf]);

  if (!team) {
    return (
      <div className="co-page" data-testid="coding-agent-team-page" data-team-id={teamId} data-loading={gone || unread ? undefined : "true"}>
        {gone
          ? <State icon="history" title={t("codingAgent.app.goneTeam")} testId="coding-team-gone">{t("codingAgent.app.goneAbout")}</State>
          : unread ? <State alert icon="cloud_off" title={t("codingAgent.app.noAnswer")} testId="coding-team-unread" action={<Button kind="main" icon="refresh" onClick={again}>{t("codingAgent.app.again")}</Button>}>{t("codingAgent.app.noAnswerAbout")}</State>
          : <div data-testid="coding-team-loading"><Loading label={t("codingAgent.team.loading")} rows={4} /></div>}
      </div>
    );
  }

  const active = isTeamActive(team.status);
  const queued = team.status === "queued";
  // It can end while the question is up: nothing is left to stop then, and going on later asks nothing by itself.
  if (asking && !active && !queued) setAsking(false);
  const progress = taskProgress(team);
  const done = team.tasks.filter((x) => x.status !== "retired" && x.status === "complete" && (!x.review || x.review.verdict === "accepted")).length;
  const pct = progress.total > 0 ? Math.round((done / progress.total) * 100) : 0;
  const title = workName(t, team, GOAL_SHOWN);
  const more = goalHasMore(team.goal) || title !== team.goal.trim();
  const meta = [
    t("codingAgent.team.startedAgo", { when: timeAgo(team.createdAt, t) }),
    team.agents?.total ? t("codingAgent.chatAgents", { n: team.agents.total }) : null,
  ].filter((x): x is string => Boolean(x));

  /** "worker: Working" — the worker's state, from the task's status. */
  const workerState = (task: TeamTaskView): string => {
    switch (task.status) {
      case "in_progress": return t("codingAgent.diagram.state.working");
      case "complete": return t("codingAgent.diagram.state.done");
      case "failed": return t("codingAgent.diagram.state.failed");
      case "rejected": return t("codingAgent.diagram.state.rejected");
      case "retired": return t("codingAgent.team.task.retired");
      default: return t("codingAgent.diagram.state.queued");
    }
  };
  /** "reviewer: Accepted" — the verdict, or where the review stands; null while the task has nothing to review. */
  const reviewerState = (task: TeamTaskView): string | null => {
    if (task.review) return t(`codingAgent.team.review.${task.review.verdict}`);
    if (task.status !== "complete") return null;
    const reviewer = task.reviewRunId ? runOf(task.reviewRunId) : undefined;
    return reviewer && isLive(reviewer.status) ? t("codingAgent.diagram.state.reviewing") : t("codingAgent.team.reviewWaiting");
  };

  const models = teamModelIds(team, runOf);
  const verdictTone = team.finalReview?.verdict === "accepted" ? "good" : "bad";
  const when = (ts: number) => new Date(ts).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  const speaker = (id: string) => runName?.(id) ?? id;

  return (
    <div className="co-page" data-testid="coding-agent-team-page" data-team-id={team.id} data-status={team.status}>
      <header className="co-run-head" data-testid="coding-team-head">
        <div className="co-tags">
          <TeamStatus team={team} testId="coding-team-status" />
          {team.pr && <a className="k-link" href={team.pr.url} target="_blank" rel="noreferrer" data-testid="coding-team-pr-chip"><Tag>{t("codingAgent.viewPr", { n: team.pr.number })}</Tag></a>}
        </div>
        <h2 className="k-title co-clamp" data-testid="coding-team-goal">{title}</h2>
        {team.subtitle && <p className="co-about" data-testid="coding-team-subtitle">{team.subtitle}</p>}
        <p className="k-small" data-testid="coding-team-meta">{meta.join(" · ")}{models.length > 0 && <> · <ModelName ids={models} testId="coding-team-model" /></>}</p>
        {more && <div className="co-refs"><Button small kind="quiet" icon="open_in_full" onClick={() => setGoalOpen(true)} testId="coding-team-goal-open">{t("codingAgent.team.showWholeGoal")}</Button></div>}
      </header>

      {error && <Note tone="bad" title={error} testId="coding-team-error" />}
      {/* Where the fix-round cap stopped it (TASK-3448): the reason, the count, and the choices. */}
      {team.fixCap && (
        <div data-testid="coding-team-fix-cap" data-source={team.fixCap.source}>
          <Note tone="warn" live={false} title={t("codingAgent.fixCap.title")}>
            <div className="co-fold">
              <p data-testid="coding-team-fix-cap-reason">{t(FIX_CAP_REASON_KEYS[team.fixCap.source], { task: team.fixCap.taskId ?? "" })}</p>
              <p data-testid="coding-team-fix-cap-count">{t("codingAgent.fixCap.count", { count: team.fixCap.rounds, max: team.fixCap.max })}</p>
              <p data-testid="coding-team-fix-cap-choices">{t("codingAgent.fixCap.choices")}</p>
            </div>
          </Note>
        </div>
      )}
      {team.error && <Note tone="bad" live={false} title={t("codingAgent.chatTeam.reason")}><span data-testid="coding-team-reason">{team.error}</span></Note>}

      {/* How far along, in one line and a bar. */}
      <Section>
        <div className="co-now" data-testid="coding-team-phase" data-done={done} data-total={progress.total}>
          <p><strong>{t(`codingAgent.team.phase.${team.status}`, { done, total: progress.total })}</strong></p>
          {progress.total > 0 && <Bar percent={pct} tone={team.status === "done" ? "good" : undefined} label={t("codingAgent.app.parts", { done, total: progress.total })} />}
          {team.tasks.length === 0 && active && <p className="k-small">{t("codingAgent.team.planning")}</p>}
          {team.alerts > 0 && <p className="co-warn" data-testid="coding-team-alerts">{t("codingAgent.team.alerts", { n: team.alerts })}</p>}
        </div>
      </Section>
      {(active || queued) && (
        <div data-testid="coding-team-actions">
          <Buttons><Button icon={queued ? "close" : "stop_circle"} busy={busy} onClick={() => setAsking(true)} testId={queued ? "coding-team-cancel" : "coding-team-stop"}>{t(queued ? "codingAgent.team.cancel" : "codingAgent.team.stop")}</Button></Buttons>
        </div>
      )}
      {active && tell}

      {/* What came of it, once something did: the review of the whole, then the pull request the goal asked for. */}
      {team.finalReview && (
        <div data-testid="coding-team-final-review" data-verdict={team.finalReview.verdict}>
          <Section title={t("codingAgent.team.finalReview")} action={<Status tone={verdictTone}>{t(`codingAgent.team.review.${team.finalReview.verdict}`)}</Status>}>
            {team.finalReview.notes && <div className="co-in co-text" data-testid="coding-team-final-review-notes">{renderText(team.finalReview.notes, t("chat.table"))}</div>}
          </Section>
        </div>
      )}
      {team.pr && (
        <div data-testid="coding-team-pr" data-phase={team.pr.phase}>
          <Section>
            <Row
              icon="merge" wrap label={t("codingAgent.team.pr", { n: team.pr.number })}
              help={<>
                {team.pr.checks.total > 0 && t("codingAgent.team.prChecks", { passed: team.pr.checks.passed, total: team.pr.checks.total })}
                {team.pr.ciRounds > 0 && <span data-testid="coding-team-ci-rounds"> · {t("codingAgent.team.ciRounds", { n: team.pr.ciRounds, max: MAX_TEAM_CI_ROUNDS })}</span>}
                {team.pr.merge && team.pr.phase !== "merged" && <> · {t("codingAgent.team.mergeWhenGreen")}</>}
                {team.pr.failure && team.pr.failure.tests.length > 0 && team.pr.phase !== "merged" && team.pr.phase !== "green" && <span className="co-bad co-line2" data-testid="coding-team-ci-failing">{t("codingAgent.team.ciFailing", { tests: team.pr.failure.tests.slice(0, 5).join(", ") })}</span>}
                {team.pr.detail && <span className="co-line2">{team.pr.detail}</span>}
              </>}
            >
              <Status tone={PR_PHASE_TONE[team.pr.phase] ?? "busy"}>{t(PR_PHASE_KEY[team.pr.phase] ?? PR_PHASE_KEY.checks)}</Status>
              <ButtonLink small icon="open_in_new" href={team.pr.url}>{t("codingAgent.app.openPr")}</ButtonLink>
            </Row>
          </Section>
        </div>
      )}

      {/* Every agent that worked here, in the state it is in; one of them pressed says what it is doing now. */}
      <Section title={t("codingAgent.app.whoDoesWhat")}>
        <div className="co-chart"><CodingAgentDiagram source={{ kind: "team", team }} runOf={runOf} listed={runs} onOpenRun={onOpenRun} onChanged={onChanged} refreshKey={refreshKey ?? team.updatedAt} testId="coding-team-diagram" /></div>
      </Section>

      {/* The tasks in the chart's own order, a dependency's depth as an indent. "Waits for t2" is words, never arrows. */}
      {ordered.length > 0 && (
        <Section title={t("codingAgent.team.tasksTitle")} testId="coding-team-tasks-section">
          <ol className="co-jobs" data-testid="coding-team-tasks">
            {ordered.map(({ task, depth }) => {
              const target = activeRunOf(task);
              const waits = waitingFor(task, team.tasks);
              const reviewer = reviewerState(task);
              const look = TASK_LOOK[task.status] ?? TASK_LOOK.pending;
              // The model its worker runs on: the current attempt's.
              const model = task.assigned_to ? runModelId(memberModelFields(team.runs?.find((r) => r.id === task.assigned_to), runOf(task.assigned_to))) : null, worker = task.assigned_to ? runOf(task.assigned_to) : undefined;
              const second = [
                t("codingAgent.team.taskWorker", { state: workerState(task) }),
                reviewer ? t("codingAgent.team.taskReviewer", { state: reviewer }) : null,
                waits.length > 0 ? t("codingAgent.team.waitingFor", { ids: waits.join(", ") }) : null,
                task.hold ? t("codingAgent.team.held", { task: task.hold.dependency }) : null,
                task.origin === "lead" ? t("codingAgent.team.addedByLead") : null,
              ].filter((x): x is string => Boolean(x)).join(" · ");
              const name = workTitle({ task: task.task_description }, 120) || task.task_id;
              return (
                <li key={task.task_id} className="co-job" data-testid={`coding-team-task-${task.task_id}`} data-status={task.status} data-depth={depth} data-run={target ?? undefined} style={{ paddingLeft: Math.min(depth, 4) * 18 }}>
                  <div className="co-line">
                    <Icon name={look.icon} />
                    <div className="co-says">
                      <span className="co-name">
                        {target ? <button type="button" className="co-open" onClick={() => onOpenRun(target)} data-testid={`coding-team-task-open-${task.task_id}`}>{name}</button> : <span className="co-open">{name}</span>}
                        <span className="k-small k-mono">{task.task_id}</span>
                      </span>
                      <span className="co-about"><span data-testid={`coding-team-task-state-${task.task_id}`}>{second}</span>{(model || worker?.effort) && <> · <ModelName ids={model ? [model] : []} run={worker} testId={`coding-team-task-model-${task.task_id}`} /></>}</span>
                      {task.review?.notes && task.review.verdict === "rejected" && <span className="co-about co-bad">{task.review.notes}</span>}
                      <TeamTaskAcceptance acceptance={task.acceptance} taskId={task.task_id} />
                    </div>
                    <div className="co-side"><Status tone={look.tone}>{t(`codingAgent.team.task.${TASK_KEY[task.status] ?? task.status}`)}</Status>{target && <Icon name="chevron_right" />}</div>
                  </div>
                </li>
              );
            })}
          </ol>
        </Section>
      )}

      {/* Where it ran: a line per run placed on a coding machine or kept on this box although one was asked for, and the cloud's budget with an EC2 machine. Nothing for a team that never asked. */}
      {placed.length > 0 && (
        <Section title={t("codingAgent.team.placement.title")} testId="coding-team-placement">
          <ul className="co-results">
            {placed.map((r) => {
              const note = isPlacementNote(r.placementNote) && !r.machine ? r.placementNote : null;
              return (
                <li key={r.id} data-tone={note ? "warn" : undefined} data-testid="coding-team-placement-run" data-run={r.id} data-machine={note ? undefined : r.machine ?? undefined} data-note={note ?? undefined}>
                  <Icon name={note ? "home" : "dns"} />
                  <div>
                    <span>{t(r.role === "reviewer" ? "codingAgent.team.roleReviewer" : "codingAgent.team.roleWorker", { task: r.taskId ?? "" })}<span aria-hidden="true"> · </span>{note ? t(PLACEMENT_NOTE_KEY[note]) : t("codingAgent.team.placement.onMachine", { machine: r.machine ?? "" })}</span>
                  </div>
                </li>
              );
            })}
          </ul>
          {cloudBudget && (
            <Pad>
              <p className={`k-small${cloudBudget.level === "capped" ? " co-bad" : cloudBudget.level === "warn" ? " co-warn" : ""}`} data-testid="coding-team-cloud-budget" data-level={cloudBudget.level}>
                {t("codingAgent.team.placement.cloudBudget", { spent: eur(locale, cloudBudget.spentEur), left: eur(locale, cloudBudget.leftEur), forecast: eur(locale, cloudBudget.forecastEur) })}
              </p>
            </Pad>
          )}
        </Section>
      )}

      {/* Folded: the branch, the planner's run, whether one run would have done, and the log. The assistant reads the rest through coding_team_status. */}
      <DiagramDetails testId="coding-team-details">
        <div className="co-fold">
          {team.branch && <p data-testid="coding-team-branch">{t("codingAgent.team.branch", { branch: team.branch, base: team.base ?? "" })}</p>}
          <p className="k-small" data-testid="coding-team-created">{t("codingAgent.team.created", { when: timeAgo(team.createdAt, t) })}</p>
          {team.plannerRunId && <Button small icon="account_tree" onClick={() => onOpenRun(team.plannerRunId!)} testId="coding-team-planner">{t("codingAgent.team.plannerRun")}</Button>}
          {/* Whether a single run would have been cheaper: a one-task plan ran as one run, and so did a plan whose tasks' files mostly overlap. */}
          {(team.singleRun || team.advice) && (
            <div data-testid="coding-team-advice" data-reason={team.singleRun ? "single_run" : team.advice?.reason}>
              <Note live={false} icon="lightbulb">
                {team.singleRun
                  ? team.advice?.reason === "overlap" ? t("codingAgent.team.adviceOverlapRun", { n: team.advice.overlap }) : t("codingAgent.team.adviceSingleRun")
                  : team.advice?.reason === "one_task" ? t("codingAgent.team.adviceOneTask") : t("codingAgent.team.adviceOverlap", { n: team.advice?.overlap ?? 0 })}
              </Note>
            </div>
          )}
          <Fold plain title={t("codingAgent.team.log", { n: team.log.length })} buttonTestId="coding-team-log-toggle">
            <ol className="co-log" data-testid="coding-team-log">
              {team.log.slice(-LOG_SHOWN).map((e, i) => {
                const time = <time>{when(e.ts)}</time>;
                const m = teamMessageOf(e);
                if (m) {
                  return (
                    <li key={i} data-testid="coding-team-log-message" data-to={m.to} data-delivered={m.delivered ? "true" : "false"}>
                      {time}
                      <span>
                        <strong title={m.from}>{m.role} {speaker(m.from)}</strong> {m.to === "sibling" ? t("codingAgent.team.messageToRun", { run: m.toRunId ?? "" }) : m.to === "lead" ? t("codingAgent.team.messageToLead") : t("codingAgent.team.messageToAssistant")}
                        {!m.delivered && <span className="co-warn"> · {t("codingAgent.team.messageUndelivered")}</span>}: {m.text}
                      </span>
                    </li>
                  );
                }
                const u = unreachedOf(e);
                if (u) {
                  return (
                    <li key={i} data-testid="coding-team-log-unreached">
                      {time}<span><strong title={u.from}>{u.role} {speaker(u.from)}</strong> {t("codingAgent.team.messageToRun", { run: u.toRunId })} · {t("codingAgent.team.messageUndelivered")}: {t("codingAgent.team.messageReceiverFinished", { run: u.toRunId })}</span>
                    </li>
                  );
                }
                return <li key={i} className={e.type === "alert" ? "co-warn" : undefined}>{time}<span><strong>{e.actor.kind === "worker" ? `worker ${e.actor.id ?? ""}` : e.actor.kind}</strong> {e.message}</span></li>;
              })}
            </ol>
          </Fold>
        </div>
      </DiagramDetails>

      {goalOpen && <CodingTaskDialog title={title} task={team.goal} runId={team.id} onClose={() => setGoalOpen(false)} />}
      <Dialog
        open={asking} alert title={t(queued ? "codingAgent.app.cancelTeamAsk" : "codingAgent.app.stopTeamAsk")} onClose={() => setAsking(false)} testId="coding-team-stop-ask"
        actions={
          <>
            <Button onClick={() => setAsking(false)}>{t("codingAgent.app.keepGoing")}</Button>
            <Button kind="danger" onClick={() => { setAsking(false); void stop(); }} testId="coding-team-stop-yes">{t(queued ? "codingAgent.team.cancel" : "codingAgent.team.stop")}</Button>
          </>
        }
      >{t(queued ? "codingAgent.app.cancelTeamAbout" : "codingAgent.app.stopTeamAbout")}</Dialog>
    </div>
  );
}
